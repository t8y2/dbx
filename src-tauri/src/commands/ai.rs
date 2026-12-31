use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};

use super::connection::AppState;
pub use dbx_core::ai::*;

#[tauri::command]
pub async fn ai_test_connection(
    state: State<'_, Arc<AppState>>,
    config: AiConfig,
) -> Result<AiTestConnectionResult, String> {
    let mut config = resolve_cli_provider_config(config);
    merge_global_max_retries(
        &mut config,
        state.storage.load_max_retries().await.unwrap_or(dbx_core::ai::DEFAULT_MAX_RETRIES),
    );
    dbx_core::ai::test_connection_core(&config).await
}

#[tauri::command]
pub async fn ai_list_models(state: State<'_, Arc<AppState>>, config: AiConfig) -> Result<Vec<AiModelInfo>, String> {
    let mut config = resolve_cli_provider_config(config);
    merge_global_max_retries(
        &mut config,
        state.storage.load_max_retries().await.unwrap_or(dbx_core::ai::DEFAULT_MAX_RETRIES),
    );
    dbx_core::ai::list_models_core(&config).await
}

#[tauri::command]
pub async fn ai_resolve_model_effort(
    state: State<'_, Arc<AppState>>,
    config: AiConfig,
    model_id: String,
) -> Result<AiEffortCapability, String> {
    let mut config = resolve_cli_provider_config(config);
    merge_global_max_retries(
        &mut config,
        state.storage.load_max_retries().await.unwrap_or(dbx_core::ai::DEFAULT_MAX_RETRIES),
    );
    dbx_core::ai::resolve_model_effort_core(&config, &model_id).await
}

#[tauri::command]
pub async fn save_ai_config(state: State<'_, Arc<AppState>>, config: AiConfig) -> Result<(), String> {
    state.storage.save_ai_config(&config).await
}

#[tauri::command]
pub async fn load_ai_config(state: State<'_, Arc<AppState>>) -> Result<Option<AiConfig>, String> {
    state.storage.load_ai_config().await
}

#[tauri::command]
pub async fn load_web_search_config(
    state: State<'_, Arc<AppState>>,
) -> Result<dbx_core::web_search::WebSearchConfig, String> {
    state.storage.load_web_search_config().await
}

#[tauri::command]
pub async fn load_web_search_status(
    state: State<'_, Arc<AppState>>,
) -> Result<dbx_core::web_search::WebSearchStatus, String> {
    state.storage.load_web_search_status().await
}

#[tauri::command]
pub async fn save_web_search_config(
    state: State<'_, Arc<AppState>>,
    config: dbx_core::web_search::WebSearchConfig,
) -> Result<(), String> {
    state.storage.save_web_search_config(&config).await
}

#[tauri::command]
pub async fn save_ai_provider_config(
    state: State<'_, Arc<AppState>>,
    provider: String,
    config: AiConfig,
) -> Result<(), String> {
    let parsed_provider: AiProvider = serde_json::from_value(serde_json::Value::String(provider.clone()))
        .map_err(|_| format!("Invalid AI provider: {provider}"))?;
    let mut config = config;
    config.provider = parsed_provider;
    state.storage.save_ai_provider_config(&provider, &config).await
}

#[tauri::command]
pub async fn load_ai_provider_configs(
    state: State<'_, Arc<AppState>>,
) -> Result<std::collections::HashMap<String, AiConfig>, String> {
    state.storage.load_ai_provider_configs().await
}

#[tauri::command]
pub async fn save_ai_chat_selection(
    state: State<'_, Arc<AppState>>,
    selection: AiChatSelectionState,
) -> Result<(), String> {
    state.storage.save_ai_chat_selection(&selection).await
}

#[tauri::command]
pub async fn load_ai_chat_selection(state: State<'_, Arc<AppState>>) -> Result<Option<AiChatSelectionState>, String> {
    state.storage.load_ai_chat_selection().await
}

#[tauri::command]
pub async fn ai_complete(state: State<'_, Arc<AppState>>, request: AiCompletionRequest) -> Result<String, String> {
    let mut request = request;
    merge_global_max_retries(
        &mut request.config,
        state.storage.load_max_retries().await.unwrap_or(dbx_core::ai::DEFAULT_MAX_RETRIES),
    );
    dbx_core::ai::complete(&request).await
}

#[tauri::command]
pub async fn ai_stream(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    session_id: String,
    request: AiCompletionRequest,
) -> Result<(), String> {
    let mut request = request;
    merge_global_max_retries(
        &mut request.config,
        state.storage.load_max_retries().await.unwrap_or(dbx_core::ai::DEFAULT_MAX_RETRIES),
    );
    let cancelled = dbx_core::ai::register_stream(&session_id).await;

    let batcher = AiStreamChunkBatcher::new(app.clone(), session_id.clone());
    let result = dbx_core::ai::stream(&session_id, &request, &cancelled, |chunk| batcher.handle(chunk)).await;
    // Emit tail deltas the interval gate was still holding when the stream ended.
    batcher.flush();

    dbx_core::ai::unregister_stream(&session_id).await;
    result
}

use dbx_core::agent_events::AgentEvent;
use dbx_core::agent_loop::{run_agent_loop, AgentLoopContext};
use dbx_core::ai_cli_agent::CliAgentCommandSpec;
use dbx_core::models::connection::DatabaseType;

#[derive(serde::Serialize)]
struct AiAgentEventPayload {
    session_id: String,
    #[serde(flatten)]
    event: AgentEvent,
}

/// Minimum interval between emitted AI delta batches. Providers surface one
/// TextDelta/ReasoningDelta per SSE chunk (30-100+/second) and each emission
/// costs a serde serialization plus a webview IPC dispatch; batching keeps that
/// load off the render path while staying above the ~10Hz rate below which
/// streamed text stops reading as smooth typing.
const AI_DELTA_EMIT_INTERVAL: std::time::Duration = std::time::Duration::from_millis(100);

/// Delta batches are emitted on the first observation after a quiet period and
/// at most once per interval afterwards.
fn ai_delta_emit_due(last_emit: Option<std::time::Instant>) -> bool {
    match last_emit {
        None => true,
        Some(at) => at.elapsed() >= AI_DELTA_EMIT_INTERVAL,
    }
}

#[derive(Default)]
struct AiAgentDeltaBatch {
    text: String,
    reasoning: String,
    last_emit: Option<std::time::Instant>,
}

impl AiAgentDeltaBatch {
    fn due(&self) -> bool {
        ai_delta_emit_due(self.last_emit)
    }
}

/// Coalesces consecutive TextDelta/ReasoningDelta events before they reach the
/// webview. Cloning shares the batch, so provider implementations that clone
/// the `on_event` callback emit through the same buffer. Any non-delta event
/// flushes the pending batch first, preserving event ordering and the
/// exact-replace semantics of WriteSqlConfirmationRequired/ProductionWriteBlocked
/// on the frontend.
struct AiAgentEventBatcher<R: tauri::Runtime> {
    app: AppHandle<R>,
    session_id: String,
    batch: Arc<std::sync::Mutex<AiAgentDeltaBatch>>,
}

// Manual impl: deriving would add an unnecessary `R: Clone` bound.
impl<R: tauri::Runtime> Clone for AiAgentEventBatcher<R> {
    fn clone(&self) -> Self {
        Self { app: self.app.clone(), session_id: self.session_id.clone(), batch: self.batch.clone() }
    }
}

impl<R: tauri::Runtime> AiAgentEventBatcher<R> {
    fn new(app: AppHandle<R>, session_id: String) -> Self {
        Self { app, session_id, batch: Arc::new(std::sync::Mutex::new(AiAgentDeltaBatch::default())) }
    }

    fn handle(&self, event: AgentEvent) {
        let mut batch = self.lock_batch();
        match event {
            AgentEvent::TextDelta { delta } => {
                batch.text.push_str(&delta);
                if batch.due() {
                    self.flush_locked(&mut batch);
                }
            }
            AgentEvent::ReasoningDelta { delta } => {
                batch.reasoning.push_str(&delta);
                if batch.due() {
                    self.flush_locked(&mut batch);
                }
            }
            event => {
                self.flush_locked(&mut batch);
                self.emit_event(event);
            }
        }
    }

    /// Emits whatever deltas the interval gate is still holding.
    fn flush(&self) {
        let mut batch = self.lock_batch();
        self.flush_locked(&mut batch);
    }

    fn lock_batch(&self) -> std::sync::MutexGuard<'_, AiAgentDeltaBatch> {
        self.batch.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn flush_locked(&self, batch: &mut AiAgentDeltaBatch) {
        if !batch.text.is_empty() {
            self.emit_event(AgentEvent::TextDelta { delta: std::mem::take(&mut batch.text) });
        }
        if !batch.reasoning.is_empty() {
            self.emit_event(AgentEvent::ReasoningDelta { delta: std::mem::take(&mut batch.reasoning) });
        }
        batch.last_emit = Some(std::time::Instant::now());
    }

    fn emit_event(&self, event: AgentEvent) {
        let payload = AiAgentEventPayload { session_id: self.session_id.clone(), event };
        let _ = self.app.emit("ai-agent-event", &payload);
    }
}

#[derive(Default)]
struct AiStreamChunkBatch {
    delta: String,
    reasoning: Option<String>,
    finish_reason: Option<String>,
    last_emit: Option<std::time::Instant>,
}

impl AiStreamChunkBatch {
    fn due(&self) -> bool {
        ai_delta_emit_due(self.last_emit)
    }
}

/// Same delta coalescing as [`AiAgentEventBatcher`] for the legacy
/// `ai-stream-chunk` completion stream: concatenate deltas between emissions,
/// forward the terminal `done` chunk immediately after flushing.
struct AiStreamChunkBatcher<R: tauri::Runtime> {
    app: AppHandle<R>,
    session_id: String,
    batch: Arc<std::sync::Mutex<AiStreamChunkBatch>>,
}

impl<R: tauri::Runtime> Clone for AiStreamChunkBatcher<R> {
    fn clone(&self) -> Self {
        Self { app: self.app.clone(), session_id: self.session_id.clone(), batch: self.batch.clone() }
    }
}

impl<R: tauri::Runtime> AiStreamChunkBatcher<R> {
    fn new(app: AppHandle<R>, session_id: String) -> Self {
        Self { app, session_id, batch: Arc::new(std::sync::Mutex::new(AiStreamChunkBatch::default())) }
    }

    fn handle(&self, mut chunk: AiStreamChunk) {
        let mut batch = self.lock_batch();
        if let Some(reason) = chunk.finish_reason.take() {
            batch.finish_reason = Some(reason);
        }
        if chunk.done {
            self.flush_locked(&mut batch);
            chunk.finish_reason = batch.finish_reason.take();
            self.emit_chunk(chunk);
            return;
        }
        if !chunk.delta.is_empty() {
            batch.delta.push_str(&chunk.delta);
        }
        if let Some(reasoning) = chunk.reasoning_delta.take() {
            if !reasoning.is_empty() {
                batch.reasoning.get_or_insert_with(String::new).push_str(&reasoning);
            }
        }
        if batch.due() {
            self.flush_locked(&mut batch);
        }
    }

    /// Emits whatever deltas the interval gate is still holding.
    fn flush(&self) {
        let mut batch = self.lock_batch();
        self.flush_locked(&mut batch);
    }

    fn lock_batch(&self) -> std::sync::MutexGuard<'_, AiStreamChunkBatch> {
        self.batch.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn flush_locked(&self, batch: &mut AiStreamChunkBatch) {
        if !batch.delta.is_empty() || batch.reasoning.is_some() {
            self.emit_chunk(AiStreamChunk {
                session_id: self.session_id.clone(),
                delta: std::mem::take(&mut batch.delta),
                reasoning_delta: batch.reasoning.take(),
                finish_reason: None,
                done: false,
            });
        }
        batch.last_emit = Some(std::time::Instant::now());
    }

    fn emit_chunk(&self, chunk: AiStreamChunk) {
        let _ = self.app.emit("ai-stream-chunk", &chunk);
    }
}

#[tauri::command]
pub async fn ai_cancel_stream(session_id: String) -> Result<bool, String> {
    Ok(dbx_core::ai::cancel_stream(&session_id).await)
}

/// Answers a pending plugin tool approval of the agent run `session_id`.
/// Returns false when nothing was waiting (already answered or expired).
#[tauri::command]
pub async fn ai_resolve_tool_approval(session_id: String, approval_id: String, approved: bool) -> Result<bool, String> {
    Ok(dbx_core::tool_approval::resolve_tool_approval(&session_id, &approval_id, approved))
}

/// Plugin ids whose MCP tools the built-in AI agent may call.
/// Plugin ids whose MCP tools the built-in AI agent may call: every detected
/// tool-capable plugin (a manifest `mcp` contribution with `ai_tools: false`
/// opts out) minus the ids the user explicitly turned off in the Plugin
/// Center.
#[tauri::command]
pub async fn get_ai_plugin_tool_plugins(state: State<'_, Arc<AppState>>) -> Result<Vec<String>, String> {
    let mut ids =
        dbx_core::ai::plugin_tools::effective_ai_tool_plugin_ids(state.inner()).await.into_iter().collect::<Vec<_>>();
    ids.sort();
    Ok(ids)
}

#[tauri::command]
pub async fn set_ai_plugin_tool_plugin_enabled(
    state: State<'_, Arc<AppState>>,
    plugin_id: String,
    enabled: bool,
) -> Result<Vec<String>, String> {
    state.storage.set_ai_plugin_tool_plugin_enabled(&plugin_id, enabled).await
}

/// Lists the tools the built-in AI would get from `plugin_id`.
#[tauri::command]
pub async fn preview_plugin_ai_tools(
    state: State<'_, Arc<AppState>>,
    plugin_id: String,
) -> Result<dbx_core::plugin_tools::PluginToolPreview, String> {
    dbx_core::plugin_tools::preview_plugin_tools(state.inner(), None, &plugin_id).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ai_agent_stream(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    session_id: String,
    request: AiCompletionRequest,
    connection_id: String,
    database: String,
    schema: Option<String>,
    db_type: String,
    mode: Option<String>,
    allow_write_sql: Option<bool>,
    confirmed_write_sql: Option<String>,
    confirmed_connection_id: Option<String>,
    confirmed_database: Option<String>,
    confirmed_schema: Option<String>,
    selected_databases: Option<Vec<String>>,
    // Set by the frontend exactly when this send carries a skill listing; the
    // agent loop appends the skill tools only then (ADR Decision 10).
    allow_skills: Option<bool>,
    // Plugin connections the user attached to this conversation. Absent means
    // "nothing attached": opening a plugin connection is not consent, so the
    // agent gets no plugin tools.
    plugin_connection_ids: Option<Vec<String>>,
    // Per-run web search opt-in from the composer toggle. The backend still
    // requires stored web search config to be enabled and valid.
    web_search_enabled: Option<bool>,
) -> Result<String, String> {
    let mut request = resolve_cli_provider_request(request);
    merge_global_max_retries(
        &mut request.config,
        state.storage.load_max_retries().await.unwrap_or(dbx_core::ai::DEFAULT_MAX_RETRIES),
    );

    let parsed_db_type: DatabaseType =
        serde_json::from_str(&format!("\"{}\"", db_type)).map_err(|_| format!("Unknown database type: {db_type}"))?;

    let cli_mcp_server_command = if is_cli_provider(&request.config.provider) {
        let (program, args) = super::mcp::resolve_mcp_server_command().await?;
        Some(CliAgentCommandSpec { program, args })
    } else {
        None
    };
    let cancelled = dbx_core::ai::register_stream(&session_id).await;
    let production_database = state
        .configs
        .read()
        .await
        .get(&connection_id)
        .is_some_and(|config| dbx_core::production_safety::is_production_database(config, &database));
    let max_agent_turns = state.storage.load_max_agent_turns().await.unwrap_or_else(|err| {
        log::warn!("Failed to load max_agent_turns setting, using default: {err}");
        dbx_core::agent_loop::DEFAULT_MAX_AGENT_TURNS
    });
    // Reject the confirmed-write grant when the connection or database changed
    // between the user's confirmation and this backend request.  The frontend
    // also verifies this synchronously, but this backend check provides
    // defense-in-depth for CLI-provider and API-driven paths.
    let (allow_write_sql, confirmed_write_sql) = dbx_core::agent_tools::verify_confirmed_target(
        allow_write_sql,
        confirmed_write_sql,
        confirmed_connection_id,
        confirmed_database,
        confirmed_schema,
        &connection_id,
        &database,
        schema.as_deref(),
    );
    // Explicit confirmation grants write access only to this agent run, never to
    // production.  Writes are only allowed when a specific SQL statement was
    // confirmed — an empty confirmed_write_sql is treated as "no confirmation"
    // so the agent cannot execute arbitrary write/DDL statements.
    let sql_permissions = dbx_core::agent_tools::confirmed_write_sql_permissions(
        production_database,
        allow_write_sql.unwrap_or(false),
        confirmed_write_sql,
    );
    let web_search = if web_search_enabled == Some(true) {
        match state.storage.load_web_search_config().await {
            Ok(web_config) => match dbx_core::web_search::WebSearchService::new(&web_config) {
                Ok(service) => Some(Arc::new(service)),
                Err(error) => {
                    log::warn!("Web search requested but unavailable: {error}");
                    None
                }
            },
            Err(error) => {
                log::warn!("Failed to load web search settings: {error}");
                None
            }
        }
    } else {
        None
    };
    let agent_ctx = AgentLoopContext {
        state: state.inner().clone(),
        connection_id,
        database,
        selected_databases: selected_databases.unwrap_or_default(),
        plugin_connection_ids: plugin_connection_ids.unwrap_or_default(),
        schema,
        db_type: parsed_db_type,
        cli_mcp_server_command,
        sql_permissions,
        max_agent_turns,
        prompt_cache_key: request.prompt_cache_key.clone(),
        session_id: Some(session_id.clone()),
        host_runtime: Some(tokio::runtime::Handle::current()),
        allow_skills: allow_skills.unwrap_or(false),
        web_search,
    };
    let is_agent_mode = mode.as_deref() == Some("agent");

    let emitter = AiAgentEventBatcher::new(app.clone(), session_id.clone());
    let result = run_agent_loop(
        &request.config,
        &request.system_prompt,
        &request.messages,
        &agent_ctx,
        {
            let emitter = emitter.clone();
            move |event: AgentEvent| emitter.handle(event)
        },
        &cancelled,
        request.max_tokens,
        request.task_contract.as_ref(),
        is_agent_mode,
    )
    .await;
    // Emit tail deltas the interval gate was still holding when the loop ended
    // (e.g. an error return that produced no terminal AgentEvent).
    emitter.flush();

    dbx_core::ai::unregister_stream(&session_id).await;
    result
}

fn resolve_cli_provider_request(mut request: AiCompletionRequest) -> AiCompletionRequest {
    request.config = resolve_cli_provider_config(request.config);
    request
}

fn resolve_cli_provider_config(mut config: AiConfig) -> AiConfig {
    let (path_slot, default_command) = match config.provider {
        AiProvider::CodexCli => (&mut config.codex_cli_path, "codex"),
        AiProvider::ClaudeCodeCli => (&mut config.claude_code_cli_path, "claude"),
        AiProvider::PiAgentCli => (&mut config.pi_agent_cli_path, "pi"),
        AiProvider::OpenCodeCli => {
            let default_cmd = if matches!(config.opencode_cli_version.as_deref(), Some("v2" | "2")) {
                if super::mcp::locate_command("opencode2").is_some() {
                    "opencode2"
                } else {
                    "opencode"
                }
            } else if super::mcp::locate_command("opencode").is_none()
                && super::mcp::locate_command("opencode2").is_some()
            {
                "opencode2"
            } else {
                "opencode"
            };
            (&mut config.opencode_cli_path, default_cmd)
        }
        AiProvider::CursorCli => (&mut config.cursor_cli_path, "agent"),
        AiProvider::GrokCli => (&mut config.grok_cli_path, "grok"),
        AiProvider::CodeBuddyCli => (&mut config.codebuddy_cli_path, "codebuddy"),
        AiProvider::QoderCli => (&mut config.qoder_cli_path, "qodercli"),
        _ => return config,
    };
    let command = path_slot.as_deref().map(str::trim).filter(|path| !path.is_empty()).unwrap_or(default_command);
    if is_explicit_cli_path(command) {
        return config;
    }

    if let Some(path) = super::mcp::locate_command(command) {
        *path_slot = Some(path);
    }
    config
}

fn is_explicit_cli_path(command: &str) -> bool {
    let path = Path::new(command);
    path.is_absolute() || command.contains('/') || command.contains('\\')
}

#[tauri::command]
pub async fn save_ai_conversation(state: State<'_, Arc<AppState>>, conversation: AiConversation) -> Result<(), String> {
    state.storage.save_ai_conversation(&conversation).await
}

/// Patches only the plugin attachment list; used by attachment toggles and the
/// stale-snapshot repair so an older transcript is never re-written.
#[tauri::command]
pub async fn update_ai_conversation_plugin_connections(
    state: State<'_, Arc<AppState>>,
    conversation_id: String,
    plugin_connection_ids: Vec<String>,
) -> Result<(), String> {
    state.storage.update_ai_conversation_plugin_connection_ids(&conversation_id, &plugin_connection_ids).await
}

/// Column-only pin write (#14226). Deliberately separate from
/// `save_ai_conversation`: a pin toggle must never rewrite the transcript.
/// Returns `false` when the conversation no longer exists, so the UI can drop
/// its stale row instead of confirming a pin that never reached disk.
#[tauri::command]
pub async fn save_ai_conversation_pin(
    state: State<'_, Arc<AppState>>,
    id: String,
    pinned: bool,
    pinned_at: Option<String>,
) -> Result<bool, String> {
    state.storage.save_ai_conversation_pin(&id, pinned, pinned_at).await
}

#[tauri::command]
pub async fn load_ai_conversations(state: State<'_, Arc<AppState>>) -> Result<Vec<AiConversation>, String> {
    state.storage.load_ai_conversations().await
}

#[tauri::command]
pub async fn delete_ai_conversation(state: State<'_, Arc<AppState>>, id: String) -> Result<(), String> {
    state.storage.delete_ai_conversation(&id).await
}

#[tauri::command]
pub async fn save_ai_run(state: State<'_, Arc<AppState>>, run: AiRun) -> Result<(), String> {
    state.storage.save_ai_run(&run).await
}

#[tauri::command]
pub async fn save_ai_run_state(
    state: State<'_, Arc<AppState>>,
    conversation: AiConversation,
    run: AiRun,
) -> Result<(), String> {
    state.storage.save_ai_run_state(&conversation, &run).await
}

#[tauri::command]
pub async fn load_ai_runs(state: State<'_, Arc<AppState>>) -> Result<Vec<AiRun>, String> {
    state.storage.load_ai_runs().await
}

const AI_EXCEL_ATTACHMENT_HEADER: &str = "x-dbx-excel-attachment";
const AI_EXCEL_ATTACHMENT_HEADER_MAX_BYTES: usize = 4_096;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExcelAttachmentHeaderMetadata {
    name: String,
    max_chars: usize,
}

#[derive(serde::Deserialize)]
struct ExcelAttachmentJsonEnvelope {
    request: dbx_core::excel_attachment::AiExcelAttachmentParseRequest,
}

fn decode_excel_attachment_header(header: &[u8]) -> Result<ExcelAttachmentHeaderMetadata, String> {
    use base64::Engine as _;
    if header.len() > AI_EXCEL_ATTACHMENT_HEADER_MAX_BYTES {
        return Err("Excel attachment metadata header is too large".to_string());
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(header)
        .map_err(|_| "Invalid Excel attachment metadata header".to_string())?;
    serde_json::from_slice(&decoded).map_err(|_| "Invalid Excel attachment metadata".to_string())
}

#[tauri::command]
pub async fn parse_ai_excel_attachment(
    request: tauri::ipc::Request<'_>,
) -> Result<dbx_core::excel_attachment::AiExcelAttachmentParse, String> {
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => {
            let header = request
                .headers()
                .get(AI_EXCEL_ATTACHMENT_HEADER)
                .ok_or_else(|| "Missing Excel attachment metadata header".to_string())?;
            let metadata = decode_excel_attachment_header(header.as_bytes())?;
            if bytes.len() as u64 > dbx_core::excel_attachment::AI_EXCEL_ATTACHMENT_MAX_BYTES {
                return Err(dbx_core::excel_attachment::AiExcelAttachmentError::TooLarge {
                    size_bytes: bytes.len() as u64,
                }
                .to_string());
            }
            let payload = bytes.clone();
            tauri::async_runtime::spawn_blocking(move || {
                dbx_core::excel_attachment::parse_ai_excel_attachment_bytes(
                    &metadata.name,
                    &payload,
                    metadata.max_chars,
                )
            })
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
        }
        tauri::ipc::InvokeBody::Json(value) => {
            let parsed_request = serde_json::from_value::<ExcelAttachmentJsonEnvelope>(value.clone())
                .map(|envelope| envelope.request)
                .or_else(|_| {
                    serde_json::from_value::<dbx_core::excel_attachment::AiExcelAttachmentParseRequest>(value.clone())
                })
                .map_err(|_| "Invalid Excel attachment request".to_string())?;
            if let Some(bytes) = parsed_request.bytes.as_deref() {
                if bytes.len() as u64 > dbx_core::excel_attachment::AI_EXCEL_ATTACHMENT_MAX_BYTES {
                    return Err(dbx_core::excel_attachment::AiExcelAttachmentError::TooLarge {
                        size_bytes: bytes.len() as u64,
                    }
                    .to_string());
                }
            }
            tauri::async_runtime::spawn_blocking(move || {
                dbx_core::excel_attachment::parse_ai_excel_attachment(&parsed_request)
            })
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Arc;

    use tauri::{Listener, Manager};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::super::connection::AppState;
    use dbx_core::ai::{AiApiStyle, AiAuthMethod, AiConfig, AiProvider, AiReasoningLevel};

    /// Captures the JSON payload of every `event_name` emission on a mock app.
    fn captured_events(
        event_name: &'static str,
    ) -> (tauri::AppHandle<tauri::test::MockRuntime>, Arc<std::sync::Mutex<Vec<serde_json::Value>>>) {
        let app = tauri::test::mock_app();
        let handle = app.handle().clone();
        let received: Arc<std::sync::Mutex<Vec<serde_json::Value>>> = Arc::default();
        let sink = received.clone();
        handle.listen(event_name, move |event| {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(event.payload()) {
                sink.lock().unwrap().push(value);
            }
        });
        (handle, received)
    }

    #[test]
    fn ai_agent_event_batcher_coalesces_deltas_between_intervals() {
        use super::AiAgentEventBatcher;
        use dbx_core::agent_events::AgentEvent;

        let (handle, received) = captured_events("ai-agent-event");
        let batcher = AiAgentEventBatcher::new(handle, "session-1".to_string());
        // Leading delta flushes immediately.
        batcher.handle(AgentEvent::TextDelta { delta: "a".to_string() });
        // Follow-up deltas within the interval are held …
        batcher.handle(AgentEvent::TextDelta { delta: "b".to_string() });
        batcher.handle(AgentEvent::ReasoningDelta { delta: "r1".to_string() });
        // … and released as one batch each before a non-delta event, so event
        // ordering (and the exact-replace semantics of confirmation events on
        // the frontend) is preserved.
        batcher.handle(AgentEvent::TurnStart { turn: 1 });

        let observed: Vec<(String, String)> = received
            .lock()
            .unwrap()
            .iter()
            .map(|value| {
                let kind = value.get("type").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                let delta = value.get("delta").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                (kind, delta)
            })
            .collect();
        assert_eq!(
            observed,
            vec![
                ("text_delta".to_string(), "a".to_string()),
                ("text_delta".to_string(), "b".to_string()),
                ("reasoning_delta".to_string(), "r1".to_string()),
                ("turn_start".to_string(), String::new()),
            ]
        );

        // Tail deltas the interval gate is still holding flush at stream end.
        received.lock().unwrap().clear();
        batcher.handle(AgentEvent::TextDelta { delta: "c".to_string() });
        batcher.flush();
        let observed: Vec<(String, String)> = received
            .lock()
            .unwrap()
            .iter()
            .map(|value| {
                let kind = value.get("type").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                let delta = value.get("delta").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                (kind, delta)
            })
            .collect();
        assert_eq!(observed, vec![("text_delta".to_string(), "c".to_string())]);
    }

    #[test]
    fn ai_agent_event_batcher_merges_held_deltas_after_interval() {
        use super::AiAgentEventBatcher;
        use dbx_core::agent_events::AgentEvent;

        let (handle, received) = captured_events("ai-agent-event");
        let batcher = AiAgentEventBatcher::new(handle, "session-1".to_string());
        batcher.handle(AgentEvent::TextDelta { delta: "a".to_string() });
        batcher.handle(AgentEvent::TextDelta { delta: "b".to_string() });
        std::thread::sleep(super::AI_DELTA_EMIT_INTERVAL + std::time::Duration::from_millis(20));
        batcher.handle(AgentEvent::TextDelta { delta: "c".to_string() });

        let deltas: Vec<String> = received
            .lock()
            .unwrap()
            .iter()
            .filter(|value| value.get("type").and_then(|v| v.as_str()) == Some("text_delta"))
            .filter_map(|value| value.get("delta").and_then(|v| v.as_str()).map(ToString::to_string))
            .collect();
        assert_eq!(deltas, vec!["a".to_string(), "bc".to_string()]);
    }

    #[test]
    fn ai_stream_chunk_batcher_merges_deltas_and_forwards_done() {
        use super::AiStreamChunkBatcher;

        let (handle, received) = captured_events("ai-stream-chunk");
        let batcher = AiStreamChunkBatcher::new(handle, "session-2".to_string());
        batcher.handle(super::AiStreamChunk {
            session_id: "session-2".to_string(),
            delta: "a".to_string(),
            reasoning_delta: None,
            finish_reason: None,
            done: false,
        });
        // Held within the interval …
        batcher.handle(super::AiStreamChunk {
            session_id: "session-2".to_string(),
            delta: "b".to_string(),
            reasoning_delta: Some("r".to_string()),
            finish_reason: None,
            done: false,
        });
        // … and flushed in order before the terminal chunk is forwarded.
        batcher.handle(super::AiStreamChunk {
            session_id: "session-2".to_string(),
            delta: String::new(),
            reasoning_delta: None,
            finish_reason: None,
            done: true,
        });

        let observed: Vec<(String, Option<String>, bool)> = received
            .lock()
            .unwrap()
            .iter()
            .map(|value| {
                let delta = value.get("delta").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                let reasoning = value.get("reasoning_delta").and_then(|v| v.as_str()).map(ToString::to_string);
                let done = value.get("done").and_then(|v| v.as_bool()).unwrap_or(false);
                (delta, reasoning, done)
            })
            .collect();
        assert_eq!(
            observed,
            vec![
                ("a".to_string(), None, false),
                ("b".to_string(), Some("r".to_string()), false),
                (String::new(), None, true),
            ]
        );
    }

    /// Spawn a TCP server that returns 429 and counts connections.
    async fn counting_429_server() -> (String, Arc<AtomicU32>, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let url = format!("http://{addr}");
        let count = Arc::new(AtomicU32::new(0));
        let count2 = count.clone();
        let srv = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                count2.fetch_add(1, Ordering::SeqCst);
                let mut buf = vec![0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let resp = b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = socket.write_all(resp).await;
            }
        });
        (url, count, srv)
    }

    fn test_ai_config(endpoint: &str, model: &str) -> AiConfig {
        AiConfig {
            provider: AiProvider::Claude,
            api_key: "sk-test".to_string(),
            auth_method: AiAuthMethod::ApiKey,
            endpoint: endpoint.to_string(),
            model: model.to_string(),
            models: vec![],
            api_style: AiApiStyle::AnthropicMessages,
            custom_headers: Default::default(),
            proxy_enabled: false,
            proxy_url: String::new(),
            skip_tls_verify: false,
            enable_thinking: false,
            reasoning_level: AiReasoningLevel::Default,
            max_output_tokens: None,
            runtime_effort: None,
            context_window: None,
            max_retries: None,
            codex_cli_path: None,
            codex_cli_env: Default::default(),
            claude_code_cli_path: None,
            claude_code_cli_env: Default::default(),
            pi_agent_cli_path: None,
            pi_agent_cli_env: Default::default(),
            opencode_cli_path: None,
            opencode_cli_env: Default::default(),
            opencode_cli_version: None,
            cursor_cli_path: None,
            cursor_cli_env: Default::default(),
            grok_cli_path: None,
            grok_cli_env: Default::default(),
            codebuddy_cli_path: None,
            codebuddy_cli_env: Default::default(),
            qoder_cli_path: None,
            qoder_cli_env: Default::default(),
        }
    }

    #[test]
    fn verify_confirmed_target_allows_matching_connection_and_database() {
        let (allow, confirmed) = dbx_core::agent_tools::verify_confirmed_target(
            Some(true),
            Some("DELETE FROM users WHERE id = 1".to_string()),
            Some("conn-1".to_string()),
            Some("app".to_string()),
            None,
            "conn-1",
            "app",
            None,
        );
        assert_eq!(allow, Some(true));
        assert_eq!(confirmed, Some("DELETE FROM users WHERE id = 1".to_string()));
    }

    #[test]
    fn verify_confirmed_target_rejects_mismatched_connection() {
        let (allow, confirmed) = dbx_core::agent_tools::verify_confirmed_target(
            Some(true),
            Some("DELETE FROM users WHERE id = 1".to_string()),
            Some("conn-staging".to_string()),
            Some("app".to_string()),
            None,
            "conn-production",
            "app",
            None,
        );
        assert_eq!(allow, Some(false));
        assert_eq!(confirmed, None);
    }

    #[test]
    fn verify_confirmed_target_rejects_mismatched_database() {
        let (allow, confirmed) = dbx_core::agent_tools::verify_confirmed_target(
            Some(true),
            Some("DELETE FROM users WHERE id = 1".to_string()),
            Some("conn-1".to_string()),
            Some("staging".to_string()),
            None,
            "conn-1",
            "production",
            None,
        );
        assert_eq!(allow, Some(false));
        assert_eq!(confirmed, None);
    }

    #[test]
    fn verify_confirmed_target_passes_through_when_no_sql_confirmed() {
        // Without a confirmed SQL, no target verification is needed — the
        // grant has no write permission to protect.
        let (allow, confirmed) = dbx_core::agent_tools::verify_confirmed_target(
            Some(false),
            None,
            Some("conn-staging".to_string()),
            Some("staging".to_string()),
            None,
            "conn-production",
            "production",
            None,
        );
        assert_eq!(allow, Some(false));
        assert_eq!(confirmed, None);
    }

    #[test]
    fn verify_confirmed_target_rejects_when_no_snapshot_provided() {
        // When confirmed_connection_id is None (e.g. older frontend that
        // doesn't send snapshots), the target cannot be verified, so the
        // grant must be rejected — fail-closed.
        let (allow, confirmed) = dbx_core::agent_tools::verify_confirmed_target(
            Some(true),
            Some("DELETE FROM users WHERE id = 1".to_string()),
            None,
            None,
            None,
            "conn-1",
            "app",
            None,
        );
        assert_eq!(allow, Some(false));
        assert_eq!(confirmed, None);
    }

    #[test]
    fn verify_confirmed_target_rejects_mismatched_schema() {
        let (allow, confirmed) = dbx_core::agent_tools::verify_confirmed_target(
            Some(true),
            Some("DELETE FROM users WHERE id = 1".to_string()),
            Some("conn-1".to_string()),
            Some("APPDB".to_string()),
            Some("APP_USER".to_string()),
            "conn-1",
            "APPDB",
            Some("REPORTING"),
        );
        assert_eq!(allow, Some(false));
        assert_eq!(confirmed, None);
    }

    #[tokio::test]
    async fn tauri_entry_respects_global_max_retries_zero() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-mr-{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&dir);
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        storage.save_max_retries(0).await.unwrap();
        assert_eq!(storage.load_max_retries().await.unwrap(), 0);

        let (url, count, srv) = counting_429_server().await;

        let app_state = Arc::new(AppState::new_with_plugin_dir(storage, dir.join("plugins")));
        let app = tauri::test::mock_app();
        app.manage(app_state);

        let state: tauri::State<'_, Arc<AppState>> = app.state();
        let config = test_ai_config(&url, "claude-sonnet-4");
        let result = super::ai_test_connection(state, config).await;

        assert!(result.is_err(), "429 with max_retries=0 must fail, got: {result:?}");
        srv.abort();
        assert_eq!(count.load(Ordering::SeqCst), 1, "max_retries=0 must mean exactly 1 request");

        drop(app);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn excel_attachment_header_decodes_unicode_and_rejects_oversized() {
        use base64::Engine as _;
        let encoded = base64::engine::general_purpose::STANDARD.encode(r#"{"name":"销售报表.xlsx","maxChars":12000}"#);
        let meta = super::decode_excel_attachment_header(encoded.as_bytes()).unwrap();
        assert_eq!(meta.name, "销售报表.xlsx");
        assert_eq!(meta.max_chars, 12_000);

        let too_big = vec![b'A'; super::AI_EXCEL_ATTACHMENT_HEADER_MAX_BYTES + 1];
        assert!(super::decode_excel_attachment_header(&too_big).is_err());
        assert!(super::decode_excel_attachment_header(b"!!!").is_err());
    }

    #[test]
    fn tauri_parse_ai_excel_attachment_handles_raw_binary_oversized_and_json_path() {
        use base64::Engine as _;
        let xlsx = dbx_core::xlsx_export::build_xlsx_workbook(&dbx_core::xlsx_export::XlsxWorksheetData {
            sheet_name: Some("Sales".to_string()),
            columns: vec!["id".to_string(), "name".to_string()],
            column_types: vec![],
            column_comments: vec![],
            rows: vec![vec![serde_json::json!(1), serde_json::json!("alpha")]],
            numeric_column_right_align: false,
            auto_filter: None,
            header_comment_rows: false,
        })
        .unwrap();

        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![super::parse_ai_excel_attachment])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        let origin_url = if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" };

        // 1. Raw binary IPC with non-ASCII filename encoded in base64 UTF-8 JSON header.
        let mut headers = tauri::http::HeaderMap::new();
        let encoded_meta =
            base64::engine::general_purpose::STANDARD.encode(r#"{"name":"销售报表.xlsx","maxChars":12000}"#);
        headers.insert(super::AI_EXCEL_ATTACHMENT_HEADER, tauri::http::HeaderValue::from_str(&encoded_meta).unwrap());
        let raw_response = tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: "parse_ai_excel_attachment".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: origin_url.parse().unwrap(),
                body: tauri::ipc::InvokeBody::Raw(xlsx.clone()),
                headers: headers.clone(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        let parsed: dbx_core::excel_attachment::AiExcelAttachmentParse = raw_response.unwrap().deserialize().unwrap();
        assert_eq!(parsed.name, "销售报表.xlsx");
        assert!(parsed.content.contains("alpha"));

        // 2. Oversized raw payload rejected cleanly.
        let oversized = vec![0u8; (dbx_core::excel_attachment::AI_EXCEL_ATTACHMENT_MAX_BYTES as usize) + 1];
        let oversized_response = tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: "parse_ai_excel_attachment".into(),
                callback: tauri::ipc::CallbackFn(2),
                error: tauri::ipc::CallbackFn(3),
                url: origin_url.parse().unwrap(),
                body: tauri::ipc::InvokeBody::Raw(oversized),
                headers,
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(oversized_response.is_err());

        // 3. JSON path mode.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("from-disk.xlsx");
        std::fs::write(&path, &xlsx).unwrap();
        let json_response = tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: "parse_ai_excel_attachment".into(),
                callback: tauri::ipc::CallbackFn(4),
                error: tauri::ipc::CallbackFn(5),
                url: origin_url.parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "request": {
                        "name": "from-disk.xlsx",
                        "path": path.to_string_lossy(),
                        "maxChars": 12000,
                    }
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        let disk_parsed: dbx_core::excel_attachment::AiExcelAttachmentParse =
            json_response.unwrap().deserialize().unwrap();
        assert_eq!(disk_parsed.name, "from-disk.xlsx");
        assert!(disk_parsed.content.contains("alpha"));
    }
}
