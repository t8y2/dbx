use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::multipart::{Field, MultipartError, MultipartRejection};
use axum::extract::{Multipart, Path, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::Json;
use futures::stream::Stream;
use serde::Deserialize;

use dbx_core::agent_events::AgentEvent;
use dbx_core::agent_loop::{run_agent_loop, AgentLoopContext};
use dbx_core::ai::{
    AiChatSelectionState, AiCompletionRequest, AiConfig, AiConfigItem, AiConversation, AiEffortCapability, AiModelInfo,
    AiProvider, AiStreamChunk, AiTestConnectionResult,
};
use dbx_core::models::connection::DatabaseType;

use crate::error::AppError;
use crate::state::WebState;

// ---------------------------------------------------------------------------
// Request types
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAiProviderConfigRequest {
    pub provider: String,
    pub config: AiConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAiConfigRequest {
    pub config: AiConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAiConversationRequest {
    pub conversation: AiConversation,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConversationPluginConnectionsRequest {
    pub conversation_id: String,
    pub plugin_connection_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAiConversationPinRequest {
    pub id: String,
    pub pinned: bool,
    pub pinned_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiCompleteRequest {
    pub request: AiCompletionRequest,
}

#[derive(Deserialize)]
pub struct AiStreamRequest {
    #[serde(alias = "sessionId")]
    pub session_id: String,
    pub request: AiCompletionRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTestConnectionRequest {
    pub config: AiConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiListModelsRequest {
    pub config: AiConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiResolveModelEffortRequest {
    pub config: AiConfig,
    pub model_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAiChatSelectionRequest {
    pub selection: AiChatSelectionState,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiCancelStreamRequest {
    pub session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiAgentStreamRequest {
    pub session_id: String,
    pub request: AiCompletionRequest,
    pub connection_id: String,
    pub database: String,
    #[serde(default)]
    pub selected_databases: Vec<String>,
    /// Plugin connections the user attached to this conversation. Absent means
    /// "nothing attached": opening a connection is not consent for the agent.
    #[serde(default)]
    pub plugin_connection_ids: Vec<String>,
    #[serde(default)]
    pub schema: Option<String>,
    pub db_type: String,
    /// Agent mode: "ask" (read-only tools) or "agent" (all tools including execute_query).
    /// Defaults to "ask" if not provided.
    #[serde(default = "default_agent_mode")]
    pub mode: String,
    #[serde(default)]
    pub allow_write_sql: bool,
    /// When allow_write_sql is true, the specific SQL the user confirmed.
    #[serde(default)]
    pub confirmed_write_sql: Option<String>,
    /// Connection/database snapshot at confirmation time; verified at this boundary.
    #[serde(default)]
    pub confirmed_connection_id: Option<String>,
    #[serde(default)]
    pub confirmed_database: Option<String>,
    #[serde(default)]
    pub confirmed_schema: Option<String>,
    /// Per-run web search opt-in from the composer toggle. The backend still
    /// requires stored web search config to be enabled and valid.
    #[serde(default)]
    pub web_search_enabled: bool,
}

fn default_agent_mode() -> String {
    "ask".to_string()
}

fn reject_web_unsupported_ai_provider(config: &AiConfig) -> Result<(), AppError> {
    if dbx_core::ai::is_cli_provider(&config.provider) {
        return Err(AppError::bad_request("CLI providers are only supported in DBX Desktop."));
    }
    Ok(())
}

fn ai_provider_from_key(provider: &str) -> Result<AiProvider, AppError> {
    serde_json::from_value(serde_json::Value::String(provider.to_string()))
        .map_err(|_| AppError::bad_request(format!("Invalid AI provider: {provider}")))
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

pub async fn save_ai_config(
    State(state): State<Arc<WebState>>,
    Json(body): Json<SaveAiConfigRequest>,
) -> Result<Json<()>, AppError> {
    reject_web_unsupported_ai_provider(&body.config)?;
    state.app.storage.save_ai_config(&body.config).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn load_ai_config(State(state): State<Arc<WebState>>) -> Result<Json<Option<AiConfig>>, AppError> {
    let config = state.app.storage.load_ai_config().await.map_err(AppError::from)?;
    Ok(Json(config))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWebSearchConfigRequest {
    pub config: dbx_core::web_search::WebSearchConfig,
}

pub async fn load_web_search_config(
    State(state): State<Arc<WebState>>,
) -> Result<Json<dbx_core::web_search::WebSearchConfig>, AppError> {
    state.app.storage.load_web_search_config().await.map(Json).map_err(AppError::from)
}

pub async fn load_web_search_status(
    State(state): State<Arc<WebState>>,
) -> Result<Json<dbx_core::web_search::WebSearchStatus>, AppError> {
    state.app.storage.load_web_search_status().await.map(Json).map_err(AppError::from)
}

pub async fn save_web_search_config(
    State(state): State<Arc<WebState>>,
    Json(body): Json<SaveWebSearchConfigRequest>,
) -> Result<Json<()>, AppError> {
    state.app.storage.save_web_search_config(&body.config).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn save_ai_provider_config(
    State(state): State<Arc<WebState>>,
    Json(body): Json<SaveAiProviderConfigRequest>,
) -> Result<Json<()>, AppError> {
    let parsed_provider = ai_provider_from_key(&body.provider)?;
    let mut config = body.config;
    config.provider = parsed_provider;
    reject_web_unsupported_ai_provider(&config)?;
    state.app.storage.save_ai_provider_config(&body.provider, &config).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn load_ai_provider_configs(
    State(state): State<Arc<WebState>>,
) -> Result<Json<HashMap<String, AiConfig>>, AppError> {
    let configs = state.app.storage.load_ai_provider_configs().await.map_err(AppError::from)?;
    Ok(Json(configs))
}

pub async fn save_ai_chat_selection(
    State(state): State<Arc<WebState>>,
    Json(body): Json<SaveAiChatSelectionRequest>,
) -> Result<Json<()>, AppError> {
    state.app.storage.save_ai_chat_selection(&body.selection).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn load_ai_chat_selection(
    State(state): State<Arc<WebState>>,
) -> Result<Json<Option<AiChatSelectionState>>, AppError> {
    let selection = state.app.storage.load_ai_chat_selection().await.map_err(AppError::from)?;
    Ok(Json(selection))
}

// ---------------------------------------------------------------------------
// Multi-config
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAiConfigsRequest {
    pub configs: Vec<AiConfigItem>,
}

pub async fn save_ai_configs(
    State(state): State<Arc<WebState>>,
    Json(body): Json<SaveAiConfigsRequest>,
) -> Result<Json<()>, AppError> {
    for item in &body.configs {
        reject_web_unsupported_ai_provider(&item.config)?;
    }
    state.app.storage.save_ai_configs(&body.configs).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn load_ai_configs(State(state): State<Arc<WebState>>) -> Result<Json<Vec<AiConfigItem>>, AppError> {
    let configs = state.app.storage.load_ai_configs().await.map_err(AppError::from)?;
    Ok(Json(configs))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetDefaultAiConfigRequest {
    pub config_id: String,
}

pub async fn set_default_ai_config(
    State(state): State<Arc<WebState>>,
    Json(body): Json<SetDefaultAiConfigRequest>,
) -> Result<Json<()>, AppError> {
    state.app.storage.set_default_ai_config(&body.config_id).await.map_err(AppError::from)?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAiConfigItemRequest {
    pub config: AiConfigItem,
}

pub async fn save_ai_config_item(
    State(state): State<Arc<WebState>>,
    Json(body): Json<SaveAiConfigItemRequest>,
) -> Result<Json<()>, AppError> {
    reject_web_unsupported_ai_provider(&body.config.config)?;
    state.app.storage.save_ai_config_item(&body.config).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn delete_ai_config(
    State(state): State<Arc<WebState>>,
    Path(config_id): Path<String>,
) -> Result<Json<()>, AppError> {
    state.app.storage.delete_ai_config(&config_id).await.map_err(AppError::from)?;
    Ok(Json(()))
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

pub async fn save_ai_conversation(
    State(state): State<Arc<WebState>>,
    Json(body): Json<SaveAiConversationRequest>,
) -> Result<Json<()>, AppError> {
    state.app.storage.save_ai_conversation(&body.conversation).await.map_err(AppError::from)?;
    Ok(Json(()))
}

/// Patches only the plugin attachment list; used by attachment toggles and the
/// stale-snapshot repair so an older transcript is never re-written.
pub async fn update_ai_conversation_plugin_connections(
    State(state): State<Arc<WebState>>,
    Json(body): Json<UpdateConversationPluginConnectionsRequest>,
) -> Result<Json<()>, AppError> {
    state
        .app
        .storage
        .update_ai_conversation_plugin_connection_ids(&body.conversation_id, &body.plugin_connection_ids)
        .await
        .map_err(AppError::from)?;
    Ok(Json(()))
}

/// Column-only pin write (#14226): the pin toggle must not rewrite the transcript.
/// `false` means the conversation no longer exists; the client drops its row.
pub async fn save_ai_conversation_pin(
    State(state): State<Arc<WebState>>,
    Json(body): Json<SaveAiConversationPinRequest>,
) -> Result<Json<bool>, AppError> {
    let updated = state
        .app
        .storage
        .save_ai_conversation_pin(&body.id, body.pinned, body.pinned_at)
        .await
        .map_err(AppError::from)?;
    Ok(Json(updated))
}

pub async fn load_ai_conversations(State(state): State<Arc<WebState>>) -> Result<Json<Vec<AiConversation>>, AppError> {
    let conversations = state.app.storage.load_ai_conversations().await.map_err(AppError::from)?;
    Ok(Json(conversations))
}

pub async fn delete_ai_conversation(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
) -> Result<Json<()>, AppError> {
    state.app.storage.delete_ai_conversation(&id).await.map_err(AppError::from)?;
    Ok(Json(()))
}

// ---------------------------------------------------------------------------
// AI complete (non-streaming)
// ---------------------------------------------------------------------------

pub async fn ai_complete(
    State(state): State<Arc<WebState>>,
    Json(body): Json<AiCompleteRequest>,
) -> Result<Json<String>, AppError> {
    reject_web_unsupported_ai_provider(&body.request.config)?;
    let mut request = body.request;
    dbx_core::ai::merge_global_max_retries(
        &mut request.config,
        state.app.storage.load_max_retries().await.unwrap_or(dbx_core::ai::DEFAULT_MAX_RETRIES),
    );
    let result = dbx_core::ai::complete(&request).await.map_err(AppError::from)?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// AI test connection
// ---------------------------------------------------------------------------

pub async fn ai_test_connection(
    State(state): State<Arc<WebState>>,
    Json(body): Json<AiTestConnectionRequest>,
) -> Result<Json<AiTestConnectionResult>, AppError> {
    let mut config = body.config;
    reject_web_unsupported_ai_provider(&config)?;
    dbx_core::ai::merge_global_max_retries(
        &mut config,
        state.app.storage.load_max_retries().await.unwrap_or(dbx_core::ai::DEFAULT_MAX_RETRIES),
    );
    let result = dbx_core::ai::test_connection_core(&config).await.map_err(AppError::from)?;
    Ok(Json(result))
}

pub async fn ai_list_models(
    State(state): State<Arc<WebState>>,
    Json(body): Json<AiListModelsRequest>,
) -> Result<Json<Vec<AiModelInfo>>, AppError> {
    let mut config = body.config;
    reject_web_unsupported_ai_provider(&config)?;
    dbx_core::ai::merge_global_max_retries(
        &mut config,
        state.app.storage.load_max_retries().await.unwrap_or(dbx_core::ai::DEFAULT_MAX_RETRIES),
    );
    let result = dbx_core::ai::list_models_core(&config).await.map_err(AppError::from)?;
    Ok(Json(result))
}

pub async fn ai_resolve_model_effort(
    State(state): State<Arc<WebState>>,
    Json(body): Json<AiResolveModelEffortRequest>,
) -> Result<Json<AiEffortCapability>, AppError> {
    let mut config = body.config;
    reject_web_unsupported_ai_provider(&config)?;
    dbx_core::ai::merge_global_max_retries(
        &mut config,
        state.app.storage.load_max_retries().await.unwrap_or(dbx_core::ai::DEFAULT_MAX_RETRIES),
    );
    let result = dbx_core::ai::resolve_model_effort_core(&config, &body.model_id).await.map_err(AppError::from)?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// AI cancel stream
// ---------------------------------------------------------------------------

pub async fn ai_cancel_stream(Json(body): Json<AiCancelStreamRequest>) -> Result<Json<bool>, AppError> {
    let result = dbx_core::ai::cancel_stream(&body.session_id).await;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// Plugin tools for the built-in agent
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiResolveToolApprovalRequest {
    pub session_id: String,
    pub approval_id: String,
    pub approved: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiPluginToolPluginRequest {
    pub plugin_id: String,
    #[serde(default)]
    pub enabled: bool,
}

/// Answers a pending plugin tool approval of the agent run `session_id`.
pub async fn ai_resolve_tool_approval(Json(body): Json<AiResolveToolApprovalRequest>) -> Result<Json<bool>, AppError> {
    Ok(Json(dbx_core::tool_approval::resolve_tool_approval(&body.session_id, &body.approval_id, body.approved)))
}

pub async fn get_ai_plugin_tool_plugins(State(state): State<Arc<WebState>>) -> Result<Json<Vec<String>>, AppError> {
    let mut ids =
        dbx_core::ai::plugin_tools::effective_ai_tool_plugin_ids(&state.app).await.into_iter().collect::<Vec<_>>();
    ids.sort();
    Ok(Json(ids))
}

pub async fn set_ai_plugin_tool_plugin_enabled(
    State(state): State<Arc<WebState>>,
    Json(body): Json<AiPluginToolPluginRequest>,
) -> Result<Json<Vec<String>>, AppError> {
    let plugin_ids = state
        .app
        .storage
        .set_ai_plugin_tool_plugin_enabled(&body.plugin_id, body.enabled)
        .await
        .map_err(AppError::bad_request)?;
    Ok(Json(plugin_ids))
}

pub async fn preview_plugin_ai_tools(
    State(state): State<Arc<WebState>>,
    Json(body): Json<AiPluginToolPluginRequest>,
) -> Result<Json<dbx_core::plugin_tools::PluginToolPreview>, AppError> {
    let preview = dbx_core::plugin_tools::preview_plugin_tools(&state.app, None, &body.plugin_id)
        .await
        .map_err(AppError::bad_request)?;
    Ok(Json(preview))
}

// ---------------------------------------------------------------------------
// AI stream (POST returns SSE directly)
// ---------------------------------------------------------------------------

pub async fn ai_stream(
    State(state): State<Arc<WebState>>,
    Json(body): Json<AiStreamRequest>,
) -> Result<Sse<impl Stream<Item = Result<Event, std::convert::Infallible>>>, AppError> {
    let session_id = body.session_id;
    let mut request = body.request;
    reject_web_unsupported_ai_provider(&request.config)?;
    dbx_core::ai::merge_global_max_retries(
        &mut request.config,
        state.app.storage.load_max_retries().await.unwrap_or(dbx_core::ai::DEFAULT_MAX_RETRIES),
    );

    let cancelled = dbx_core::ai::register_stream(&session_id).await;
    let (tx, rx) = tokio::sync::broadcast::channel::<String>(256);

    let sid = session_id.clone();
    tokio::spawn(async move {
        let result = dbx_core::ai::stream(&sid, &request, &cancelled, |chunk: AiStreamChunk| {
            let json = serde_json::to_string(&chunk).unwrap_or_default();
            let _ = tx.send(json);
        })
        .await;

        if let Err(error) = result {
            // Preserve the existing POST/SSE lifecycle, but make failure an
            // explicit terminal payload so Web cannot mistake it for a
            // successful empty response.
            let error_chunk = serde_json::json!({
                "session_id": sid.clone(),
                "delta": "",
                "done": true,
                "error": error,
            });
            let _ = tx.send(error_chunk.to_string());
        }

        dbx_core::ai::unregister_stream(&sid).await;
    });

    let stream = async_stream::stream! {
        let mut rx = rx;
        while let Ok(data) = rx.recv().await {
            yield Ok(Event::default().data(data));
        }
    };

    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

// ---------------------------------------------------------------------------
// AI agent stream (POST returns SSE with AgentEvent)
// ---------------------------------------------------------------------------

pub async fn ai_agent_stream(
    State(state): State<Arc<WebState>>,
    Json(body): Json<AiAgentStreamRequest>,
) -> Result<Sse<impl Stream<Item = Result<Event, std::convert::Infallible>>>, AppError> {
    let session_id = body.session_id;
    let request = body.request;
    reject_web_unsupported_ai_provider(&request.config)?;

    let cancelled = dbx_core::ai::register_stream(&session_id).await;
    let (tx, rx) = tokio::sync::broadcast::channel::<String>(256);

    let parsed_db_type: DatabaseType = serde_json::from_str(&format!("\"{}\"", body.db_type))
        .map_err(|_| AppError::from(format!("Unknown database type: {}", body.db_type)))?;
    let production_database = state
        .app
        .configs
        .read()
        .await
        .get(&body.connection_id)
        .is_some_and(|config| dbx_core::production_safety::is_production_database(config, &body.database));

    let max_agent_turns = state.app.storage.load_max_agent_turns().await.unwrap_or_else(|err| {
        log::warn!("Failed to load max_agent_turns setting, using default: {err}");
        dbx_core::agent_loop::DEFAULT_MAX_AGENT_TURNS
    });
    let max_retries = state.app.storage.load_max_retries().await.unwrap_or_else(|err| {
        log::warn!("Failed to load max_retries setting, using default: {err}");
        dbx_core::ai::DEFAULT_MAX_RETRIES
    });
    // Reject the confirmed-write grant when the connection or database changed
    // between the user's confirmation and this backend request (defense-in-depth).
    let (allow_write_sql, confirmed_write_sql) = dbx_core::agent_tools::verify_confirmed_target(
        Some(body.allow_write_sql),
        body.confirmed_write_sql,
        body.confirmed_connection_id,
        body.confirmed_database,
        body.confirmed_schema,
        &body.connection_id,
        &body.database,
        body.schema.as_deref(),
    );
    // Writes are only allowed when a specific SQL statement was confirmed —
    // an empty confirmed_write_sql is treated as "no confirmation" so the
    // agent cannot execute arbitrary write/DDL statements.
    let sql_permissions = dbx_core::agent_tools::confirmed_write_sql_permissions(
        production_database,
        allow_write_sql.unwrap_or(false),
        confirmed_write_sql,
    );
    let web_search = if body.web_search_enabled {
        match state.app.storage.load_web_search_config().await {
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
        state: state.app.clone(),
        connection_id: body.connection_id,
        database: body.database,
        selected_databases: body.selected_databases,
        plugin_connection_ids: body.plugin_connection_ids,
        schema: body.schema,
        db_type: parsed_db_type,
        cli_mcp_server_command: None,
        sql_permissions,
        max_agent_turns,
        prompt_cache_key: request.prompt_cache_key.clone(),
        session_id: Some(session_id.clone()),
        // The loop below runs on its own current-thread runtime; plugin
        // sidecar calls must stay on the server runtime that owns the sessions.
        host_runtime: Some(tokio::runtime::Handle::current()),
        // Always false, and deliberately not a request field: the on-demand
        // skill tools read the user's local skill files, which the web server
        // never exposes (prd 09-30-skill-listing-use-skill, Requirement 16).
        // A future caller cannot opt in by adding a JSON key.
        allow_skills: false,
        web_search,
    };

    let sid = session_id.clone();
    let mut req_config = request.config;
    dbx_core::ai::merge_global_max_retries(&mut req_config, max_retries);
    let req_system_prompt = request.system_prompt;
    let req_messages = request.messages;
    let req_task_contract = request.task_contract;
    let req_max_tokens = request.max_tokens;
    let is_agent_mode = body.mode == "agent";
    let tx2 = tx.clone();
    tokio::task::spawn_blocking(move || {
        let rt =
            tokio::runtime::Builder::new_current_thread().enable_all().build().expect("failed to create agent runtime");
        rt.block_on(async move {
            let result = run_agent_loop(
                &req_config,
                &req_system_prompt,
                &req_messages,
                &agent_ctx,
                move |event: AgentEvent| {
                    let json = serde_json::to_string(&event).unwrap_or_default();
                    let _ = tx2.send(json);
                },
                &cancelled,
                req_max_tokens,
                req_task_contract.as_ref(),
                is_agent_mode,
            )
            .await;

            if let Err(e) = result {
                let error_event = AgentEvent::Error { message: e };
                let _ = tx.send(serde_json::to_string(&error_event).unwrap_or_default());
            }

            dbx_core::ai::unregister_stream(&sid).await;
        });
    });

    let stream = async_stream::stream! {
        let mut rx = rx;
        while let Ok(data) = rx.recv().await {
            yield Ok(Event::default().data(data));
        }
    };

    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

pub(crate) const AI_EXCEL_ATTACHMENT_BODY_LIMIT_BYTES: usize =
    (dbx_core::excel_attachment::AI_EXCEL_ATTACHMENT_MAX_BYTES as usize) + 1024 * 1024;

const AI_EXCEL_ATTACHMENT_NAME_MAX_BYTES: usize = 1024;
const AI_EXCEL_ATTACHMENT_MAX_CHARS_FIELD_MAX_BYTES: usize = 64;

fn multipart_error_to_app_error(error: MultipartError) -> AppError {
    match error.status() {
        StatusCode::PAYLOAD_TOO_LARGE => AppError::payload_too_large(error.body_text()),
        StatusCode::BAD_REQUEST => AppError::bad_request(error.body_text()),
        _ => AppError::internal(error.to_string()),
    }
}

fn excel_attachment_error_to_app_error(error: dbx_core::excel_attachment::AiExcelAttachmentError) -> AppError {
    use dbx_core::excel_attachment::AiExcelAttachmentError;
    match error {
        AiExcelAttachmentError::TooLarge { .. } => AppError::payload_too_large(error.to_string()),
        AiExcelAttachmentError::MissingData
        | AiExcelAttachmentError::NotAFile
        | AiExcelAttachmentError::UnsupportedType
        | AiExcelAttachmentError::UnreadableOrPasswordProtected
        | AiExcelAttachmentError::EmptyWorkbook
        | AiExcelAttachmentError::ParseFailed(_) => AppError::bad_request(error.to_string()),
        AiExcelAttachmentError::Io(_) => AppError::internal(error.to_string()),
    }
}

async fn read_bounded_multipart_text(
    mut field: Field<'_>,
    max_bytes: usize,
    field_label: &str,
) -> Result<String, AppError> {
    let mut data = Vec::new();
    while let Some(chunk) = field.chunk().await.map_err(multipart_error_to_app_error)? {
        if data.len().saturating_add(chunk.len()) > max_bytes {
            return Err(AppError::bad_request(format!("Field '{field_label}' exceeds {max_bytes} bytes")));
        }
        data.extend_from_slice(&chunk);
    }
    String::from_utf8(data).map_err(|_| AppError::bad_request(format!("Field '{field_label}' must be valid UTF-8")))
}

async fn read_bounded_excel_file(mut field: Field<'_>) -> Result<Vec<u8>, AppError> {
    let max_bytes = dbx_core::excel_attachment::AI_EXCEL_ATTACHMENT_MAX_BYTES as usize;
    let mut data = Vec::new();
    while let Some(chunk) = field.chunk().await.map_err(multipart_error_to_app_error)? {
        if data.len().saturating_add(chunk.len()) > max_bytes {
            return Err(AppError::payload_too_large("Excel attachments must be 20 MB or smaller"));
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

pub async fn parse_ai_excel_attachment(
    multipart: Result<Multipart, MultipartRejection>,
) -> Result<Json<dbx_core::excel_attachment::AiExcelAttachmentParse>, AppError> {
    let mut multipart = multipart.map_err(|rejection| AppError::bad_request(rejection.body_text()))?;
    let mut explicit_name: Option<String> = None;
    let mut file_field_name: Option<String> = None;
    let mut bytes: Option<Vec<u8>> = None;
    let mut max_chars = 12_000usize;

    while let Some(field) = multipart.next_field().await.map_err(multipart_error_to_app_error)? {
        let field_name = field.name().unwrap_or_default().to_string();
        match field_name.as_str() {
            "file" => {
                if bytes.is_some() {
                    return Err(AppError::bad_request("Only one Excel attachment file may be uploaded per request"));
                }
                if let Some(file_name) = field.file_name().filter(|value| !value.trim().is_empty()) {
                    file_field_name = Some(file_name.to_string());
                }
                bytes = Some(read_bounded_excel_file(field).await?);
            }
            "name" => {
                let value = read_bounded_multipart_text(field, AI_EXCEL_ATTACHMENT_NAME_MAX_BYTES, "name").await?;
                if !value.trim().is_empty() {
                    explicit_name = Some(value);
                }
            }
            "maxChars" => {
                let value =
                    read_bounded_multipart_text(field, AI_EXCEL_ATTACHMENT_MAX_CHARS_FIELD_MAX_BYTES, "maxChars")
                        .await?;
                max_chars = value
                    .trim()
                    .parse::<usize>()
                    .unwrap_or(12_000)
                    .clamp(1, dbx_core::excel_attachment::AI_EXCEL_ATTACHMENT_MAX_CHARS);
            }
            _ => {}
        }
    }

    let bytes = bytes.ok_or_else(|| AppError::bad_request("Excel attachment is missing file data"))?;
    let name = explicit_name.or(file_field_name).unwrap_or_else(|| String::from("attachment.xlsx"));
    let parsed = tokio::task::spawn_blocking(move || {
        dbx_core::excel_attachment::parse_ai_excel_attachment_bytes(&name, &bytes, max_chars)
    })
    .await
    .map_err(|error| AppError::internal(error.to_string()))?
    .map_err(excel_attachment_error_to_app_error)?;
    Ok(Json(parsed))
}

#[cfg(test)]
mod tests {
    use super::reject_web_unsupported_ai_provider;
    use dbx_core::ai::{AiApiStyle, AiAuthMethod, AiConfig, AiProvider, AiReasoningLevel};

    fn make_config(provider: AiProvider) -> AiConfig {
        AiConfig {
            provider,
            api_key: String::new(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://example.com".to_string(),
            model: "test".to_string(),
            models: vec![],
            api_style: AiApiStyle::Completions,
            custom_headers: Default::default(),
            proxy_enabled: false,
            proxy_url: String::new(),
            skip_tls_verify: false,
            enable_thinking: true,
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
    fn rejects_local_cli_providers_single() {
        for provider in [
            AiProvider::CodexCli,
            AiProvider::ClaudeCodeCli,
            AiProvider::PiAgentCli,
            AiProvider::OpenCodeCli,
            AiProvider::CursorCli,
            AiProvider::GrokCli,
            AiProvider::CodeBuddyCli,
            AiProvider::QoderCli,
        ] {
            let config = make_config(provider);
            assert!(reject_web_unsupported_ai_provider(&config).is_err());
        }
    }

    #[test]
    fn allows_other_providers_single() {
        for provider in &[
            AiProvider::Claude,
            AiProvider::AnthropicCompatible,
            AiProvider::Openai,
            AiProvider::OpenaiCompatible,
            AiProvider::Custom,
            AiProvider::Gemini,
            AiProvider::Deepseek,
            AiProvider::Qwen,
            AiProvider::MiniMax,
            AiProvider::Ollama,
        ] {
            let config = make_config(provider.clone());
            assert!(reject_web_unsupported_ai_provider(&config).is_ok(), "provider {:?} should be allowed", provider);
        }
    }

    /// Integration test: the `ai_test_connection` web handler applies global
    /// max_retries=0 so that a 429 is not retried.
    #[tokio::test]
    async fn web_test_connection_respects_global_max_retries_zero() {
        use std::sync::atomic::{AtomicU32, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        use axum::extract::State;
        use dbx_core::connection::AppState;

        let dir = std::env::temp_dir().join(format!("dbx-web-intg-max-retries-{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&dir);
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        storage.save_max_retries(0).await.unwrap();
        assert_eq!(storage.load_max_retries().await.unwrap(), 0);

        let app = Arc::new(AppState::new_with_plugin_dir(storage, dir.join("plugins")));
        let web_state = Arc::new(crate::state::WebState::for_tests(app, dir.clone()));

        // Counting 429 server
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

        let config = AiConfig {
            provider: AiProvider::Claude,
            api_key: "sk-test".to_string(),
            auth_method: AiAuthMethod::ApiKey,
            endpoint: url.clone(),
            model: "claude-sonnet-4".to_string(),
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
        };

        let body = super::AiTestConnectionRequest { config };
        let result = super::ai_test_connection(State(web_state), axum::Json(body)).await;

        // 429 → should NOT succeed (no retry).
        if let Ok(axum::Json(resp)) = result {
            assert!(!resp.success, "429 with max_retries=0 must fail, got success");
        }

        srv.abort();
        assert_eq!(count.load(Ordering::SeqCst), 1, "max_retries=0 must mean exactly 1 request");

        let _ = std::fs::remove_dir_all(&dir);
    }

    async fn spawn_excel_attachment_server(route_body_limit: usize) -> (String, tokio::task::JoinHandle<()>) {
        use axum::extract::DefaultBodyLimit;
        use axum::routing::post;
        use axum::Router;

        let api = Router::new().route(
            "/ai/excel-attachment",
            post(super::parse_ai_excel_attachment).layer(DefaultBodyLimit::max(route_body_limit)),
        );
        // Mirror production nesting: outer 1 GiB limit overridden by route-level inner limit.
        let app = Router::new().nest("/api", api).layer(DefaultBodyLimit::max(1024 * 1024 * 1024));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{addr}/api/ai/excel-attachment"), server)
    }

    async fn assert_backend_error_json(response: reqwest::Response, expected_status: reqwest::StatusCode) -> String {
        assert_eq!(response.status(), expected_status);
        let content_type =
            response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or_default();
        assert!(content_type.starts_with("application/json"), "expected JSON error, got {content_type}");
        let payload: serde_json::Value = response.json().await.unwrap();
        assert_eq!(payload["version"], 1);
        assert_eq!(payload["code"], "DBX-LEGACY-0001");
        assert_eq!(payload["messageKey"], "backendErrors.legacy");
        let detail = payload["detail"].as_str().unwrap_or_default().to_string();
        assert!(!detail.is_empty(), "expected non-empty BackendError detail");
        detail
    }

    fn sample_xlsx_bytes(sheet_name: &str, cols: &[&str], rows: Vec<Vec<serde_json::Value>>) -> Vec<u8> {
        use dbx_core::xlsx_export::{build_xlsx_workbook, XlsxWorksheetData};

        build_xlsx_workbook(&XlsxWorksheetData {
            sheet_name: Some(sheet_name.to_string()),
            columns: cols.iter().map(|c| c.to_string()).collect(),
            column_types: vec![],
            column_comments: vec![],
            rows,
            numeric_column_right_align: false,
            auto_filter: None,
            header_comment_rows: false,
        })
        .unwrap()
    }

    #[tokio::test]
    async fn excel_attachment_route_parses_valid_xlsx_and_respects_name_field_order() {
        let (url, server) = spawn_excel_attachment_server(super::AI_EXCEL_ATTACHMENT_BODY_LIMIT_BYTES).await;
        let client = reqwest::Client::new();
        let bytes =
            sample_xlsx_bytes("Orders", &["id", "total"], vec![vec![serde_json::json!(1), serde_json::json!(42)]]);

        // Case 1: explicit `name` sent BEFORE `file` (must not be overwritten by file's filename).
        let form_name_first = reqwest::multipart::Form::new()
            .text("name", r"C:\secret\explicit-first.xlsx")
            .text("maxChars", "12000")
            .part("file", reqwest::multipart::Part::bytes(bytes.clone()).file_name("ignored.xlsx"));
        let res = client.post(&url).multipart(form_name_first).send().await.unwrap();
        assert_eq!(res.status(), reqwest::StatusCode::OK);
        let parsed: dbx_core::excel_attachment::AiExcelAttachmentParse = res.json().await.unwrap();
        assert_eq!(parsed.name, "explicit-first.xlsx");
        assert_eq!(parsed.sheet_names, vec!["Orders"]);
        assert!(parsed.content.contains("1\t42"));
        assert!(!parsed.truncated);

        // Case 2: explicit `name` sent AFTER `file`.
        let form_file_first = reqwest::multipart::Form::new()
            .part("file", reqwest::multipart::Part::bytes(bytes.clone()).file_name("ignored.xlsx"))
            .text("name", "/tmp/explicit-after.xlsx")
            .text("maxChars", "12000");
        let res = client.post(&url).multipart(form_file_first).send().await.unwrap();
        assert_eq!(res.status(), reqwest::StatusCode::OK);
        let parsed: dbx_core::excel_attachment::AiExcelAttachmentParse = res.json().await.unwrap();
        assert_eq!(parsed.name, "explicit-after.xlsx");

        // Case 3: `file` only with filename, no `name` field.
        let form_file_only = reqwest::multipart::Form::new()
            .part("file", reqwest::multipart::Part::bytes(bytes).file_name("from-file.xlsx"));
        let res = client.post(&url).multipart(form_file_only).send().await.unwrap();
        assert_eq!(res.status(), reqwest::StatusCode::OK);
        let parsed: dbx_core::excel_attachment::AiExcelAttachmentParse = res.json().await.unwrap();
        assert_eq!(parsed.name, "from-file.xlsx");

        // Case 4: valid `.xls` (BIFF8 OLE2) upload parses cleanly.
        let xls_bytes = sample_xls_bytes("Legacy", "hello_xls");
        let form_xls = reqwest::multipart::Form::new()
            .text("maxChars", "12000")
            .part("file", reqwest::multipart::Part::bytes(xls_bytes).file_name("legacy.xls"));
        let res = client.post(&url).multipart(form_xls).send().await.unwrap();
        assert_eq!(res.status(), reqwest::StatusCode::OK);
        let parsed: dbx_core::excel_attachment::AiExcelAttachmentParse = res.json().await.unwrap();
        assert_eq!(parsed.name, "legacy.xls");
        assert_eq!(parsed.sheet_names, vec!["Legacy"]);
        assert!(parsed.content.contains("hello_xls"));

        server.abort();
    }

    fn sample_xls_bytes(sheet_name: &str, cell_text: &str) -> Vec<u8> {
        const SECTOR: usize = 512;
        const FREESECT: u32 = 0xFFFF_FFFF;
        const ENDOFCHAIN: u32 = 0xFFFF_FFFE;
        const FATSECT: u32 = 0xFFFF_FFFD;

        fn push_rec(buf: &mut Vec<u8>, typ: u16, payload: &[u8]) {
            buf.extend_from_slice(&typ.to_le_bytes());
            buf.extend_from_slice(&(payload.len() as u16).to_le_bytes());
            buf.extend_from_slice(payload);
        }

        let mut bof_wb = [0u8; 16];
        bof_wb[0..2].copy_from_slice(&0x0600u16.to_le_bytes());
        bof_wb[2..4].copy_from_slice(&0x0005u16.to_le_bytes());

        let mut bof_ws = [0u8; 16];
        bof_ws[0..2].copy_from_slice(&0x0600u16.to_le_bytes());
        bof_ws[2..4].copy_from_slice(&0x0010u16.to_le_bytes());

        let mut ws = Vec::new();
        push_rec(&mut ws, 0x0809, &bof_ws);
        let mut lbl = vec![0, 0, 0, 0, 0, 0];
        lbl.extend_from_slice(&(cell_text.len() as u16).to_le_bytes());
        lbl.push(0);
        lbl.extend_from_slice(cell_text.as_bytes());
        push_rec(&mut ws, 0x0204, &lbl);
        push_rec(&mut ws, 0x000A, &[]);

        let mut biff = Vec::new();
        push_rec(&mut biff, 0x0809, &bof_wb);
        let bs_pos = biff.len() + 4;
        let mut bs = vec![0, 0, 0, 0, 0, 0, sheet_name.len() as u8, 0];
        bs.extend_from_slice(sheet_name.as_bytes());
        push_rec(&mut biff, 0x0085, &bs);
        push_rec(&mut biff, 0x000A, &[]);
        let ws_off = biff.len() as u32;
        biff[bs_pos..bs_pos + 4].copy_from_slice(&ws_off.to_le_bytes());
        biff.extend_from_slice(&ws);

        let stream_len = biff.len().max(4096);
        let data_sectors = stream_len.div_ceil(SECTOR);
        let mut header = vec![0u8; SECTOR];
        header[0..8].copy_from_slice(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]);
        header[24..26].copy_from_slice(&0x003Eu16.to_le_bytes());
        header[26..28].copy_from_slice(&0x0003u16.to_le_bytes());
        header[28..30].copy_from_slice(&0xFFFEu16.to_le_bytes());
        header[30..32].copy_from_slice(&9u16.to_le_bytes());
        header[32..34].copy_from_slice(&6u16.to_le_bytes());
        header[44..48].copy_from_slice(&1u32.to_le_bytes());
        header[48..52].copy_from_slice(&1u32.to_le_bytes());
        header[56..60].copy_from_slice(&4096u32.to_le_bytes());
        header[60..64].copy_from_slice(&ENDOFCHAIN.to_le_bytes());
        header[68..72].copy_from_slice(&ENDOFCHAIN.to_le_bytes());
        for i in 0..109 {
            let sid = if i == 0 { 0u32 } else { FREESECT };
            header[76 + i * 4..76 + (i + 1) * 4].copy_from_slice(&sid.to_le_bytes());
        }

        let mut fat = [FREESECT; 128];
        fat[0] = FATSECT;
        fat[1] = ENDOFCHAIN;
        for s in 0..data_sectors {
            let sid = 2 + s;
            fat[sid] = if s + 1 < data_sectors { (sid + 1) as u32 } else { ENDOFCHAIN };
        }
        let mut fat_sec = [0u8; SECTOR];
        for (i, val) in fat.iter().enumerate() {
            fat_sec[i * 4..(i + 1) * 4].copy_from_slice(&val.to_le_bytes());
        }

        let mut dir = [0u8; SECTOR];
        let write_dir = |dir: &mut [u8], slot: usize, name: &str, obj_type: u8, start: u32, size: u32| {
            let e = &mut dir[slot * 128..(slot + 1) * 128];
            let u16s: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
            for (i, u) in u16s.iter().enumerate() {
                e[i * 2..i * 2 + 2].copy_from_slice(&u.to_le_bytes());
            }
            e[64..66].copy_from_slice(&((u16s.len() * 2) as u16).to_le_bytes());
            e[66] = obj_type;
            e[67] = 1;
            e[68..72].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
            e[72..76].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
            e[76..80].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
            e[116..120].copy_from_slice(&start.to_le_bytes());
            e[120..124].copy_from_slice(&size.to_le_bytes());
        };
        write_dir(&mut dir, 0, "Root Entry", 5, ENDOFCHAIN, 0);
        dir[76..80].copy_from_slice(&1u32.to_le_bytes());
        write_dir(&mut dir, 1, "Workbook", 2, 2, stream_len as u32);

        let mut out = header;
        out.extend_from_slice(&fat_sec);
        out.extend_from_slice(&dir);
        for s in 0..data_sectors {
            let mut sec = [0u8; SECTOR];
            let off = s * SECTOR;
            if off < biff.len() {
                let take = (biff.len() - off).min(SECTOR);
                sec[..take].copy_from_slice(&biff[off..off + take]);
            }
            out.extend_from_slice(&sec);
        }
        out
    }

    #[tokio::test]
    async fn excel_attachment_route_returns_400_json_for_invalid_uploads_and_workbooks() {
        let (url, server) = spawn_excel_attachment_server(super::AI_EXCEL_ATTACHMENT_BODY_LIMIT_BYTES).await;
        let client = reqwest::Client::new();

        // Non-multipart Content-Type
        let res = client.post(&url).body("hello").send().await.unwrap();
        assert_backend_error_json(res, reqwest::StatusCode::BAD_REQUEST).await;

        // Malformed multipart stream
        let res = client
            .post(&url)
            .header(reqwest::header::CONTENT_TYPE, "multipart/form-data; boundary=broken-boundary")
            .body("--broken-boundary\r\nContent-Disposition: form-data; name=\"file\"\r\n\r\nunterminated")
            .send()
            .await
            .unwrap();
        assert_backend_error_json(res, reqwest::StatusCode::BAD_REQUEST).await;

        // Missing `file` field
        let form = reqwest::multipart::Form::new().text("name", "missing.xlsx");
        let res = client.post(&url).multipart(form).send().await.unwrap();
        let detail = assert_backend_error_json(res, reqwest::StatusCode::BAD_REQUEST).await;
        assert!(detail.contains("missing file data"));

        // Duplicate `file` field
        let valid_bytes = sample_xlsx_bytes("S1", &["a"], vec![vec![serde_json::json!(1)]]);
        let form = reqwest::multipart::Form::new()
            .part("file", reqwest::multipart::Part::bytes(valid_bytes.clone()).file_name("a.xlsx"))
            .part("file", reqwest::multipart::Part::bytes(valid_bytes).file_name("b.xlsx"));
        let res = client.post(&url).multipart(form).send().await.unwrap();
        assert_backend_error_json(res, reqwest::StatusCode::BAD_REQUEST).await;

        // Unsupported file extension
        let form = reqwest::multipart::Form::new()
            .part("file", reqwest::multipart::Part::bytes(b"a,b\n1,2".to_vec()).file_name("notes.csv"));
        let res = client.post(&url).multipart(form).send().await.unwrap();
        assert_backend_error_json(res, reqwest::StatusCode::BAD_REQUEST).await;

        // Empty workbook (detail must preserve lowercase "empty" for AiAssistant.vue)
        let empty_bytes = sample_xlsx_bytes("Empty", &[], vec![]);
        let form = reqwest::multipart::Form::new()
            .part("file", reqwest::multipart::Part::bytes(empty_bytes).file_name("empty.xlsx"));
        let res = client.post(&url).multipart(form).send().await.unwrap();
        let detail = assert_backend_error_json(res, reqwest::StatusCode::BAD_REQUEST).await;
        assert!(detail.contains("empty"), "expected 'empty' in detail, got: {detail}");

        // Corrupt `.xlsx`
        let form = reqwest::multipart::Form::new()
            .part("file", reqwest::multipart::Part::bytes(b"not-a-workbook".to_vec()).file_name("bad.xlsx"));
        let res = client.post(&url).multipart(form).send().await.unwrap();
        let detail = assert_backend_error_json(res, reqwest::StatusCode::BAD_REQUEST).await;
        assert!(detail.contains("unreadable") || detail.contains("password"));

        // OLE / password-protected `.xlsx`
        let ole = vec![0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, 0, 1, 2, 3];
        let form =
            reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(ole).file_name("locked.xlsx"));
        let res = client.post(&url).multipart(form).send().await.unwrap();
        let detail = assert_backend_error_json(res, reqwest::StatusCode::BAD_REQUEST).await;
        assert!(detail.contains("unreadable") || detail.contains("password"));

        server.abort();
    }

    #[tokio::test]
    async fn excel_attachment_route_returns_413_json_for_body_and_file_size_limits() {
        let client = reqwest::Client::new();

        // 1. Route-level DefaultBodyLimit overrides outer 1 GiB limit -> 413 JSON BackendError.
        let (tight_url, tight_server) = spawn_excel_attachment_server(1024).await;
        let form = reqwest::multipart::Form::new().part(
            "file",
            reqwest::multipart::Part::bytes(vec![b'P', b'K', 0, 0].into_iter().cycle().take(2048).collect::<Vec<u8>>())
                .file_name("too-big.xlsx"),
        );
        let res = client.post(&tight_url).multipart(form).send().await.unwrap();
        assert_backend_error_json(res, reqwest::StatusCode::PAYLOAD_TOO_LARGE).await;
        tight_server.abort();

        // 2. Handler-level >20 MiB guard under the 21 MiB route limit -> 413 JSON BackendError mentioning "20 MB".
        let (prod_url, prod_server) = spawn_excel_attachment_server(super::AI_EXCEL_ATTACHMENT_BODY_LIMIT_BYTES).await;
        let oversized = vec![0u8; (dbx_core::excel_attachment::AI_EXCEL_ATTACHMENT_MAX_BYTES as usize) + 1];
        let form = reqwest::multipart::Form::new()
            .part("file", reqwest::multipart::Part::bytes(oversized).file_name("oversized.xlsx"));
        let res = client.post(&prod_url).multipart(form).send().await.unwrap();
        let detail = assert_backend_error_json(res, reqwest::StatusCode::PAYLOAD_TOO_LARGE).await;
        assert!(detail.contains("20 MB"), "expected '20 MB' in detail, got: {detail}");
        prod_server.abort();
    }
}
