use crate::token_usage::TokenUsage;
use futures::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::IpAddr;
use std::path::Path;
use std::sync::{Arc, LazyLock};
use tokio::sync::{Notify, RwLock};
use uuid::Uuid;

/// Default number of automatic retries on transient API errors
/// (rate limits, timeouts, network blips). Users can adjust the limit in
/// Settings → AI. Set to 0 to disable automatic retries entirely.
pub const DEFAULT_MAX_RETRIES: u32 = 2;
pub const MAX_MAX_RETRIES: u32 = 10;

/// How many links of a transport failure's source chain are kept when building
/// an error message. Deep enough to reach the DNS/TCP/TLS cause, short enough
/// to keep the message readable.
const MAX_TRANSPORT_ERROR_CAUSES: usize = 4;

/// Upper bound for the rendered transport-failure cause chain.
const MAX_TRANSPORT_ERROR_CHARS: usize = 400;

/// Upper bound for the detail portion of a provider error string. Without it a
/// proxy that answers with a full HTML error page would flood the UI message and
/// the on-disk log.
const MAX_ERROR_DETAIL_CHARS: usize = 500;

/// Shortest value still treated as a credential. Anything shorter would match
/// ordinary words inside an upstream error message and mangle the diagnostic,
/// so it is left alone — real API keys and gateway tokens are far longer.
const MIN_SECRET_CHARS: usize = 8;

/// Clamp a user-provided max-retries value into the supported range.
pub fn clamp_max_retries(value: u32) -> u32 {
    value.clamp(0, MAX_MAX_RETRIES)
}

// ---------------------------------------------------------------------------
// Stream cancel registry
// ---------------------------------------------------------------------------

// Inline completion sessions are single-use UUIDs. An abort can arrive before
// the stream command finishes loading settings, or even before the request.
// Remember only these cancellations, never arbitrary chat/agent session IDs.
fn inline_stream_id(session_id: &str) -> Option<Uuid> {
    session_id.strip_prefix("inline-sql:")?.parse().ok()
}

#[derive(Default)]
struct StreamRegistry {
    active: HashMap<String, Arc<Notify>>,
    early_cancels: std::collections::VecDeque<Uuid>,
}

static AI_STREAMS: LazyLock<RwLock<StreamRegistry>> = LazyLock::new(|| RwLock::new(StreamRegistry::default()));

pub async fn register_stream(session_id: &str) -> Arc<Notify> {
    let notify = Arc::new(Notify::new());
    let mut streams = AI_STREAMS.write().await;
    if let Some(id) = inline_stream_id(session_id) {
        if let Some(index) = streams.early_cancels.iter().position(|other| *other == id) {
            streams.early_cancels.remove(index);
            notify.notify_one();
        }
    }
    streams.active.insert(session_id.to_string(), notify.clone());
    notify
}

pub async fn cancel_stream(session_id: &str) -> bool {
    let mut streams = AI_STREAMS.write().await;
    if let Some(notify) = streams.active.get(session_id) {
        notify.notify_one();
        return true;
    }
    if let Some(id) = inline_stream_id(session_id) {
        // Some aborted HTTP requests never reach registration at all.
        if !streams.early_cancels.contains(&id) {
            if streams.early_cancels.len() >= 512 {
                streams.early_cancels.pop_front();
            }
            streams.early_cancels.push_back(id);
        }
        return true;
    }
    false
}

pub async fn unregister_stream(session_id: &str) {
    AI_STREAMS.write().await.active.remove(session_id);
}

/// Error returned by streaming functions when the user cancels mid-stream.
///
/// `run_agent_loop` matches on this exact string to distinguish a cancellation
/// from a normal completion and stop the loop cleanly. Streaming functions MUST
/// return this (not `Ok`) when `cancelled` fires, otherwise the agent loop
/// treats the truncated turn as a normal completion and keeps going.
pub const AGENT_CANCELLED_ERROR: &str = "Agent loop cancelled";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AiProvider {
    #[serde(alias = "anthropic")]
    Claude,
    #[serde(rename = "anthropic-compatible")]
    AnthropicCompatible,
    Openai,
    Gemini,
    Deepseek,
    Kimi,
    Qwen,
    Zhipu,
    MiniMax,
    Ollama,
    #[serde(rename = "openai-compatible")]
    OpenaiCompatible,
    #[serde(rename = "codex-cli")]
    CodexCli,
    #[serde(rename = "claude-code-cli")]
    ClaudeCodeCli,
    #[serde(rename = "pi-agent-cli")]
    PiAgentCli,
    #[serde(rename = "opencode-cli", alias = "opencode2-cli")]
    OpenCodeCli,
    #[serde(rename = "cursor-cli")]
    CursorCli,
    #[serde(rename = "grok-cli")]
    GrokCli,
    #[serde(rename = "codebuddy-cli")]
    CodeBuddyCli,
    #[serde(rename = "qoder-cli")]
    QoderCli,
    Custom,
}

impl AiProvider {
    pub fn as_str(&self) -> &'static str {
        match self {
            AiProvider::Claude => "claude",
            AiProvider::AnthropicCompatible => "anthropic-compatible",
            AiProvider::Openai => "openai",
            AiProvider::Gemini => "gemini",
            AiProvider::Deepseek => "deepseek",
            AiProvider::Kimi => "kimi",
            AiProvider::Qwen => "qwen",
            AiProvider::Zhipu => "zhipu",
            AiProvider::MiniMax => "minimax",
            AiProvider::Ollama => "ollama",
            AiProvider::OpenaiCompatible => "openai-compatible",
            AiProvider::ClaudeCodeCli => "claude-code-cli",
            AiProvider::PiAgentCli => "pi-agent-cli",
            AiProvider::OpenCodeCli => "opencode-cli",
            AiProvider::CursorCli => "cursor-cli",
            AiProvider::GrokCli => "grok-cli",
            AiProvider::CodeBuddyCli => "codebuddy-cli",
            AiProvider::QoderCli => "qoder-cli",
            AiProvider::CodexCli => "codex-cli",
            AiProvider::Custom => "custom",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum AiApiStyle {
    #[default]
    Completions,
    Responses,
    #[serde(rename = "anthropic-messages")]
    AnthropicMessages,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum AiAuthMethod {
    #[default]
    ApiKey,
    Bearer,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum AiReasoningLevel {
    #[default]
    Default,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

impl AiReasoningLevel {
    pub fn as_codex_effort(&self) -> Option<&'static str> {
        match self {
            AiReasoningLevel::Default => None,
            AiReasoningLevel::Minimal => Some("minimal"),
            AiReasoningLevel::Low => Some("low"),
            AiReasoningLevel::Medium => Some("medium"),
            AiReasoningLevel::High => Some("high"),
            AiReasoningLevel::Xhigh | AiReasoningLevel::Max => None,
        }
    }

    pub fn as_claude_code_effort(&self) -> Option<&'static str> {
        match self {
            AiReasoningLevel::Default | AiReasoningLevel::Minimal => None,
            AiReasoningLevel::Low => Some("low"),
            AiReasoningLevel::Medium => Some("medium"),
            AiReasoningLevel::High => Some("high"),
            AiReasoningLevel::Xhigh => Some("xhigh"),
            AiReasoningLevel::Max => Some("max"),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum AiEffortLevel {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

impl std::str::FromStr for AiEffortLevel {
    type Err = ();

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "low" => Ok(Self::Low),
            "medium" => Ok(Self::Medium),
            "high" => Ok(Self::High),
            "xhigh" => Ok(Self::Xhigh),
            "max" => Ok(Self::Max),
            _ => Err(()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AiCapabilitySource {
    ProviderApi,
    LocalCli,
    OfficialRegistry,
    Custom,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum AiEffortSelection {
    ProviderDefault,
    Disabled,
    Enum(String),
    Integer(i64),
    Boolean(bool),
    Text(String),
}

impl AiEffortSelection {
    pub fn explicit_string(&self) -> Option<&str> {
        match self {
            Self::Enum(value) | Self::Text(value) => Some(value),
            Self::ProviderDefault | Self::Disabled | Self::Integer(_) | Self::Boolean(_) => None,
        }
    }

    pub fn cli_value(&self) -> Option<String> {
        match self {
            Self::ProviderDefault => None,
            Self::Disabled => Some("none".to_string()),
            Self::Enum(value) | Self::Text(value) => {
                let value = value.trim();
                (!value.is_empty()).then(|| value.to_string())
            }
            Self::Integer(value) => Some(value.to_string()),
            Self::Boolean(value) => Some(if *value { "high" } else { "none" }.to_string()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiEffortOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub selection: AiEffortSelection,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AiEffortCapability {
    Enum {
        options: Vec<AiEffortOption>,
        default: AiEffortSelection,
        source: AiCapabilitySource,
    },
    Integer {
        min: i64,
        max: i64,
        step: i64,
        default: AiEffortSelection,
        #[serde(default, rename = "specialValues", skip_serializing_if = "Vec::is_empty")]
        special_values: Vec<AiEffortOption>,
        source: AiCapabilitySource,
    },
    Boolean {
        default: AiEffortSelection,
        source: AiCapabilitySource,
    },
    FreeText {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        placeholder: Option<String>,
        source: AiCapabilitySource,
    },
    Unsupported,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiActiveModelSelection {
    pub config_id: String,
    pub model_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiModelEffortPreference {
    pub config_id: String,
    pub model_id: String,
    pub selection: AiEffortSelection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AiAssistantMode {
    Ask,
    Agent,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiChatSelectionState {
    #[serde(default = "default_ai_chat_selection_version")]
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<AiActiveModelSelection>,
    #[serde(default)]
    pub effort_preferences: Vec<AiModelEffortPreference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_mode: Option<AiAssistantMode>,
    /// Whether new AI conversations start with the action picker on `auto`
    /// (intent routing). Defaults to false: a concrete action stays the norm.
    #[serde(default)]
    pub default_auto_routing: bool,
    /// Whether opening the AI panel should restore the most recently updated conversation.
    #[serde(default)]
    pub restore_last_conversation: bool,
    /// Whether to include query result data previews in AI context (#12757).
    /// Defaults to false to avoid sending sensitive row data to AI.
    #[serde(default)]
    pub include_query_result: bool,
    /// Inverted alias for include_query_result (#12757).
    #[serde(default)]
    pub exclude_query_result: bool,
    /// Prompt template ids auto-applied when the AI panel opens, keyed by
    /// connection db_type. BTreeMap keeps serialized key order stable.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub default_templates_by_db_type: BTreeMap<String, Vec<String>>,
    /// Prompt template ids from the most recent send, keyed by connection
    /// db_type; used as fallback when no defaults are configured.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub last_used_templates_by_db_type: BTreeMap<String, Vec<String>>,
}

impl Default for AiChatSelectionState {
    fn default() -> Self {
        Self {
            version: default_ai_chat_selection_version(),
            active: None,
            effort_preferences: Vec::new(),
            default_mode: None,
            default_auto_routing: false,
            restore_last_conversation: false,
            include_query_result: false,
            exclude_query_result: false,
            default_templates_by_db_type: BTreeMap::new(),
            last_used_templates_by_db_type: BTreeMap::new(),
        }
    }
}

fn default_ai_chat_selection_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigItem {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub is_default: bool,
    #[serde(flatten)]
    pub config: AiConfig,
}

impl AiConfigItem {
    pub fn new_id() -> String {
        Uuid::new_v4().to_string()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiModelListItem {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_effort_levels: Vec<AiEffortLevel>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfig {
    pub provider: AiProvider,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub auth_method: AiAuthMethod,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub models: Vec<AiModelListItem>,
    #[serde(default)]
    pub api_style: AiApiStyle,
    /// Additional headers attached to every API-backed AI request. Values can
    /// contain gateway credentials, so callers must never log this map.
    #[serde(default)]
    pub custom_headers: HashMap<String, String>,
    #[serde(default)]
    pub proxy_enabled: bool,
    #[serde(default)]
    pub proxy_url: String,
    /// Disable TLS certificate verification for the AI endpoint. Intended for
    /// trusted self-signed / private-CA gateways only.
    #[serde(default)]
    pub skip_tls_verify: bool,
    #[serde(default = "default_enable_thinking")]
    pub enable_thinking: bool,
    #[serde(default)]
    pub reasoning_level: AiReasoningLevel,
    /// Per-request effort selected in the assistant. Provider settings do not
    /// persist this field; it is attached to a runtime config clone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_effort: Option<AiEffortSelection>,
    /// Optional output token budget configured for this provider.
    #[serde(default)]
    pub max_output_tokens: Option<u32>,
    #[serde(default)]
    pub context_window: Option<u32>,
    /// Maximum number of automatic retries on transient API errors
    /// (rate limits, timeouts, network blips). `None` uses the default (2).
    /// Set to `Some(0)` to disable automatic retries entirely.
    #[serde(default)]
    pub max_retries: Option<u32>,
    #[serde(default)]
    pub codex_cli_path: Option<String>,
    #[serde(default)]
    pub codex_cli_env: HashMap<String, String>,
    #[serde(default)]
    pub claude_code_cli_path: Option<String>,
    #[serde(default)]
    pub claude_code_cli_env: HashMap<String, String>,
    #[serde(default)]
    pub pi_agent_cli_path: Option<String>,
    #[serde(default)]
    pub pi_agent_cli_env: HashMap<String, String>,
    #[serde(default)]
    pub opencode_cli_path: Option<String>,
    #[serde(default)]
    pub opencode_cli_env: HashMap<String, String>,
    #[serde(default)]
    pub opencode_cli_version: Option<String>,
    #[serde(default)]
    pub cursor_cli_path: Option<String>,
    #[serde(default)]
    pub cursor_cli_env: HashMap<String, String>,
    #[serde(default)]
    pub grok_cli_path: Option<String>,
    #[serde(default)]
    pub grok_cli_env: HashMap<String, String>,
    #[serde(default)]
    pub codebuddy_cli_path: Option<String>,
    #[serde(default)]
    pub codebuddy_cli_env: HashMap<String, String>,
    #[serde(default)]
    pub qoder_cli_path: Option<String>,
    #[serde(default)]
    pub qoder_cli_env: HashMap<String, String>,
}

fn default_enable_thinking() -> bool {
    true
}

/// Whether the provider is a CLI-based provider that goes through its own
/// executable (claude-code, codex, cursor, opencode, pi) rather than through `with_retry` /
/// `with_stream_retry`.
pub fn is_cli_provider(provider: &AiProvider) -> bool {
    matches!(
        provider,
        AiProvider::CodexCli
            | AiProvider::ClaudeCodeCli
            | AiProvider::PiAgentCli
            | AiProvider::OpenCodeCli
            | AiProvider::CursorCli
            | AiProvider::GrokCli
            | AiProvider::CodeBuddyCli
            | AiProvider::QoderCli
    )
}

/// Merge the global `max_retries` setting into an `AiConfig`.
///
/// Applied by all API-backed entry points at request time.  CLI providers are
/// skipped because they use their own retry logic and never reach the
/// `with_retry` / `with_stream_retry` paths.
///
/// Some API-backed entry points (model listing, effort resolution) do not
/// currently call `with_retry` and so the merged value is a no-op for them.
/// The merge is still applied uniformly so that every API-backed command
/// follows the same entry-point pattern — if retry logic is added to those
/// functions later, the global setting takes effect automatically.
pub fn merge_global_max_retries(config: &mut AiConfig, max_retries: u32) {
    if !is_cli_provider(&config.provider) {
        config.max_retries = Some(max_retries);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiMessage {
    pub role: String,
    pub content: String,
    /// Transient multimodal input. Conversation persistence intentionally
    /// omits this field so image payloads are not replayed on later turns.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<AiInlineImage>,
    /// Tool call ID for tool results (role="tool"). Used to associate
    /// a tool result with its originating tool call in multi-turn loops.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// Tool calls made by the assistant (role="assistant"). Used to
    /// reconstruct tool_use content blocks for providers like Anthropic
    /// that require them in the conversation history.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<ToolCallRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiInlineImage {
    pub media_type: String,
    pub data: String,
}

/// A lightweight reference to a tool call within an assistant message.
/// Stores the id, name, and arguments needed to reconstruct provider-specific
/// tool_use content blocks (e.g. Anthropic's `{"type":"tool_use", ...}`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallRef {
    pub id: String,
    pub name: String,
    pub arguments: serde_json::Value,
    /// Opaque provider response data that must be replayed unchanged in
    /// follow-up requests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AiTaskContract {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_request: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiCompletionRequest {
    pub config: AiConfig,
    pub system_prompt: String,
    pub messages: Vec<AiMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_contract: Option<AiTaskContract>,
    pub max_tokens: Option<u32>,
    /// Stable key for reusing the provider's prompt cache within one conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_key: Option<String>,
}

fn apply_prompt_cache_key(body: &mut serde_json::Value, request: &AiCompletionRequest) {
    // Only OpenAI's Responses API documents this field. Other providers may
    // expose a Responses-compatible route with a strict request schema.
    if request.config.api_style == AiApiStyle::Responses && is_openai_api_config(&request.config) {
        if let Some(key) = request.prompt_cache_key.as_deref().filter(|key| !key.is_empty()) {
            body["prompt_cache_key"] = json!(key);
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiStreamChunk {
    pub session_id: String,
    pub delta: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_delta: Option<String>,
    /// Provider termination reason observed on the final stream event.
    /// `length` means output was cut by the provider limit, not that the model
    /// completed a final answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<String>,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatSourceBinding {
    pub connection_id: String,
    pub database: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatMessage {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mentions: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Set on the assistant message whose generation failed; persisted so the
    /// export failure marker survives reloads and locale switches (#6467 PR3).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub covered_messages: Option<usize>,
    /// Frozen target of the assistant turn. A Web confirmation card can remain
    /// actionable after the conversation itself is rebound (#9902).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_binding: Option<AiChatSourceBinding>,
    /// Footprint of a turn that carried a context selection (#10058): the
    /// selection text is session-only (up to 12 000 chars, and conversation
    /// records are synced), so only the fact that one existed is persisted, and
    /// a reloaded transcript can still tell the model the content is gone
    /// instead of showing an empty turn. Absent on records written before the
    /// field existed.
    ///
    /// NOTE (2026-10-01): the sync surface carries no conversations member today
    /// — `cloud_sync::SyncSnapshot` has no such field, and there is no projection
    /// to exclude one from — so the reason this field holds today is write
    /// amplification rather than sync exposure. If conversations ever do join the
    /// snapshot, the original reason applies again as written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selections_omitted: Option<bool>,
    /// Which skills this conversation has had loaded (prd 09-30 Req 13), written
    /// onto the newest assistant message of every snapshot.
    ///
    /// Only the FACT is persisted, never the body: a body can reach 1 MiB per
    /// skill, `ai_conversations.messages_json` is an unbounded TEXT column with no
    /// per-message or per-record cap, and the whole message array is re-serialised
    /// on every save (send, streamed snapshot, chip click). A body here would be
    /// written in full each time, and would ride along with anything that ships a
    /// conversation record. Same shape as `selections_omitted` above, which keeps a
    /// footprint instead of its payload; the panel holds the body in memory for the
    /// current session and re-reads it from disk when a request needs it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loaded_skill_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConversation {
    /// Immutable plugin data retained independently of sent and pending messages.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_context: Option<serde_json::Value>,
    pub id: String,
    pub title: String,
    pub connection_name: String,
    pub database: String,
    /// Connection this conversation is bound to (#9902). The binding belongs to
    /// the conversation — not to whatever editor tab happens to be active — so
    /// several conversations can run against different connections at once.
    ///
    /// Empty for conversations persisted before session-scoped binding existed,
    /// and for legacy records whose `connection_name` matched zero or several
    /// saved connections (a name is not unique). Callers must treat empty as
    /// "unbound" and ask the user, never fall back to the active tab.
    #[serde(default)]
    pub connection_id: String,
    /// Schema for schema-scoped engines (Postgres, Dameng). `None` when the
    /// engine has no schema layer or the user has not picked one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub messages: Vec<AiChatMessage>,
    /// One editable "send later" input saved while an active run occupies the
    /// conversation (parent PRD §5). Persisted with the conversation so it
    /// survives a restart and is restored when the conversation reopens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_input: Option<String>,
    /// Ask/Agent mode the user picked for THIS conversation (#12075), written
    /// only when the user operates the picker.
    ///
    /// Plain string, not an enum, and deliberately so: a future mode must not
    /// need a schema migration, and the frontend validates unknown values back
    /// down to `settings.defaultAiMode` (R9's fail-open, mirroring DBeaver's
    /// unknown-`promptGeneratorId` fallback). `None` means "the user never
    /// picked", which the frontend resolves through `pluginContext.mode` and then
    /// the settings default — the capability limits (vector DB, plugin without a
    /// connection) never write back here, so the user's own choice survives.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_mode: Option<String>,
    /// Picker action for this conversation, including the UI-only `auto` entry
    /// (#9118 / R8): the record stores the ENTRY the user chose, not the action a
    /// send happened to route to. Same string/`None` semantics as
    /// [`AiConversation::assistant_mode`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_action: Option<String>,
    /// Plugin connections the user attached to this conversation's AI runs.
    ///
    /// Plugin tools are scoped to these connections (plus the target when it is
    /// itself a plugin connection); a running connection that is not listed
    /// contributes nothing. Absent/empty for legacy records means "nothing
    /// attached", which is the safe default.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plugin_connection_ids: Vec<String>,
    /// Whether the user pinned this conversation to the top of the history list
    /// (#14226).
    ///
    /// `pinned_at` is deliberately separate from `updated_at`: pinning must not
    /// change which conversation counts as "most recently used" (the
    /// `restoreLastConversation` target), and it leaves room for a future
    /// pin-order sort. Both fields default, so legacy rows load as unpinned.
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AiRunStatus {
    Preparing,
    Queued,
    Running,
    AwaitingWriteConfirmation,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
    /// A normal-send FIFO item recovered after a process restart. The user's
    /// input was never actually submitted, so the run is surfaced as an
    /// editable, unsent pending draft — never as a failure/interruption.
    /// (Parent PRD §7: "恢复为其会话中可编辑、未发送的待发输入".)
    PendingRecoverable,
}

impl AiRunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Preparing => "preparing",
            Self::Queued => "queued",
            Self::Running => "running",
            Self::AwaitingWriteConfirmation => "awaiting_write_confirmation",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Interrupted => "interrupted",
            Self::PendingRecoverable => "pending_recoverable",
        }
    }

    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "preparing" => Ok(Self::Preparing),
            "queued" => Ok(Self::Queued),
            "running" => Ok(Self::Running),
            "awaiting_write_confirmation" => Ok(Self::AwaitingWriteConfirmation),
            "completed" => Ok(Self::Completed),
            "failed" => Ok(Self::Failed),
            "cancelled" => Ok(Self::Cancelled),
            "interrupted" => Ok(Self::Interrupted),
            "pending_recoverable" => Ok(Self::PendingRecoverable),
            other => Err(format!("Unknown AI run status: {other}")),
        }
    }

    pub fn protects_conversation(self) -> bool {
        matches!(
            self,
            Self::Preparing | Self::Queued | Self::Running | Self::AwaitingWriteConfirmation | Self::PendingRecoverable
        )
    }
}

/// Why a run occupies the global FIFO queue. Normal sends and accepted
/// write-confirmation resumes recover differently after a restart (parent
/// PRD §3 line 58), so the category must be persisted.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AiRunFifoCategory {
    /// A user-sent message waiting for a global concurrency slot.
    NormalSend,
    /// An accepted write confirmation whose resume segment is queued.
    WriteConfirmationResume,
}

impl AiRunFifoCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NormalSend => "normal_send",
            Self::WriteConfirmationResume => "write_confirmation_resume",
        }
    }

    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "normal_send" => Ok(Self::NormalSend),
            "write_confirmation_resume" => Ok(Self::WriteConfirmationResume),
            other => Err(format!("Unknown AI run FIFO category: {other}")),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiRun {
    pub run_id: String,
    pub conversation_id: String,
    #[serde(default)]
    pub session_ids: Vec<String>,
    pub status: AiRunStatus,
    #[serde(default)]
    pub connection_id: String,
    #[serde(default)]
    pub database: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_confirmation: Option<serde_json::Value>,
    /// Which queue category this run occupied. Persisted so restart recovery
    /// can distinguish a normal send (→ editable pending input) from an
    /// accepted write-confirmation resume (→ back to awaiting confirmation).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fifo_category: Option<AiRunFifoCategory>,
    /// The user's input text for a normal-send FIFO item, recovered after
    /// restart as an editable, unsent pending draft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_input: Option<String>,
    /// Highest event `seq` ever assigned to this run, across all its sessions
    /// (parent PRD §8). Strictly increasing from 1; the run manager persists it
    /// to drive event dedup, the unread baseline, and the "updates while you
    /// were away" separator anchor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_seq: Option<u64>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiModelInfo {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_effort_levels: Vec<AiEffortLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_capability: Option<AiEffortCapability>,
}

impl AiModelInfo {
    pub fn new(id: impl Into<String>, display_name: Option<String>) -> Self {
        Self { id: id.into(), display_name, supported_effort_levels: Vec::new(), effort_capability: None }
    }
}

/// Result of an AI connection test (mirrors CC-Switch's StreamCheckResult).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTestConnectionResult {
    pub success: bool,
    pub message: String,
    /// First-chunk latency in milliseconds, if successful.
    pub latency_ms: Option<u64>,
    pub model_used: String,
    /// Error category for the frontend to render specific guidance.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_category: Option<String>,
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/// Ensure the endpoint has an OpenAI API version prefix (`/v1`) when the user
/// entered a bare origin without any path.  This handles the common mistake of
/// entering a host like `https://api.example.com` without the `/v1` path that
/// most OpenAI-compatible providers require.
///
/// Strategy (mirrors CC-Switch):
/// 1. Already ends with `/v1` → return as-is.
/// 2. Pure origin (no path after host) → append `/v1`.
/// 3. Has a custom path → leave it alone (user probably knows what they're doing).
fn ensure_openai_version_prefix(endpoint: &str) -> String {
    let ep = endpoint.trim().trim_end_matches('/');
    if ep.ends_with("/v1") {
        return ep.to_string();
    }
    // Check whether the URL is a bare origin with no path segment.
    let origin_only = match ep.split_once("://") {
        Some((_scheme, rest)) => !rest.contains('/'),
        None => !ep.contains('/'),
    };
    if origin_only {
        format!("{ep}/v1")
    } else {
        ep.to_string()
    }
}

fn ensure_anthropic_version_prefix(endpoint: &str) -> String {
    let ep = endpoint.trim().trim_end_matches('/');
    if ep.ends_with("/v1") {
        ep.to_string()
    } else {
        format!("{ep}/v1")
    }
}

/// Temporary Agens compatibility workaround. Agens' OpenAI-compatible gateway
/// currently uses a strict Responses input deserializer for agent follow-up
/// requests. Keep these tweaks scoped to that endpoint so other providers
/// retain the standard request shape.
///
/// TODO(Agens, tracked by #8144 and #8658): Remove `is_agens_endpoint` and all
/// Agens-specific branches below once the Agens gateway no longer needs this
/// workaround — either because its Responses input deserializer accepts a
/// replayed `function_call` without `id`/`status`, or because the hosts below
/// are discontinued.
fn is_agens_endpoint(config: &AiConfig) -> bool {
    // Match on the parsed host instead of a substring of the raw endpoint:
    // Agens publishes more than one host (`.cn` and `.com`, including
    // `apihub.*`), and the old `contains("agnes-ai.cn")` check silently skipped
    // every `apihub.agnes-ai.com` user (#8658). Suffix matching keeps the patch
    // scoped to Agens hosts and rejects look-alikes such as
    // `agnes-ai.com.evil.example`.
    const AGENS_HOST_SUFFIXES: [&str; 2] = ["agnes-ai.cn", "agnes-ai.com"];
    let Ok(url) = reqwest::Url::parse(config.endpoint.trim()) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    AGENS_HOST_SUFFIXES
        .iter()
        .any(|suffix| host == *suffix || host.strip_suffix(suffix).is_some_and(|prefix| prefix.ends_with('.')))
}

pub fn resolve_endpoint(config: &AiConfig) -> String {
    let ep = config.endpoint.trim().trim_end_matches('/');
    if matches!(config.provider, AiProvider::Gemini) {
        if ep.ends_with(":generateContent") || ep.ends_with(":streamGenerateContent") {
            return ep.to_string();
        }
        let base = ep.trim_end_matches("/v1beta");
        return format!("{base}/v1beta/models/{}:generateContent", config.model);
    }
    if matches!(config.provider, AiProvider::Openai) {
        let base = ep
            .strip_suffix("/chat/completions")
            .or_else(|| ep.strip_suffix("/responses"))
            .unwrap_or(ep)
            .trim_end_matches('/');
        let base = ensure_openai_version_prefix(base);
        return if config.api_style == AiApiStyle::Responses {
            format!("{base}/responses")
        } else {
            format!("{base}/chat/completions")
        };
    }
    // An OpenAI-style path typed in full is normally respected, but for the
    // providers whose route is derived from `api_style` it must track the
    // selected style: keeping a stale `/chat/completions` is what sent a
    // Responses payload to the chat route. `/messages` is the Anthropic endpoint
    // and has no OpenAI-style sibling, so it is always kept verbatim.
    if let Some(base) = ep.strip_suffix("/chat/completions").or_else(|| ep.strip_suffix("/responses")) {
        if uses_openai_style_api(config) {
            let base = base.trim_end_matches('/');
            return if config.api_style == AiApiStyle::Responses {
                format!("{base}/responses")
            } else {
                format!("{base}/chat/completions")
            };
        }
        return ep.to_string();
    }
    if ep.ends_with("/messages") {
        return ep.to_string();
    }
    if uses_anthropic_messages_api(config) {
        let base = ensure_anthropic_version_prefix(ep);
        return format!("{base}/messages");
    }
    match config.provider {
        AiProvider::Openai
        | AiProvider::Deepseek
        | AiProvider::Kimi
        | AiProvider::Qwen
        | AiProvider::Zhipu
        | AiProvider::MiniMax
        | AiProvider::Ollama
        | AiProvider::OpenaiCompatible
        | AiProvider::Custom => {
            let base = ensure_openai_version_prefix(ep);
            if config.api_style == AiApiStyle::Responses {
                format!("{base}/responses")
            } else {
                format!("{base}/chat/completions")
            }
        }
        AiProvider::Claude
        | AiProvider::AnthropicCompatible
        | AiProvider::CodexCli
        | AiProvider::ClaudeCodeCli
        | AiProvider::PiAgentCli
        | AiProvider::OpenCodeCli
        | AiProvider::CursorCli
        | AiProvider::GrokCli
        | AiProvider::CodeBuddyCli
        | AiProvider::QoderCli
        | AiProvider::Gemini => unreachable!(),
    }
}

pub fn uses_anthropic_messages_api(config: &AiConfig) -> bool {
    matches!(config.provider, AiProvider::Claude | AiProvider::AnthropicCompatible)
        || matches!(config.provider, AiProvider::Custom) && config.api_style == AiApiStyle::AnthropicMessages
}

pub(crate) fn supports_openai_compatible_effort_levels(config: &AiConfig) -> bool {
    matches!(config.provider, AiProvider::Custom | AiProvider::OpenaiCompatible) && !uses_anthropic_messages_api(config)
}

/// Whether the request route is derived from `api_style` (`/chat/completions`
/// vs `/responses`) instead of an Anthropic-style `/messages` endpoint.
///
/// `Custom` counts only while it is not itself set to `anthropic-messages`, so an
/// explicitly Anthropic-configured endpoint keeps its path untouched.
fn uses_openai_style_api(config: &AiConfig) -> bool {
    !uses_anthropic_messages_api(config)
        && matches!(
            config.provider,
            AiProvider::Openai
                | AiProvider::Deepseek
                | AiProvider::Kimi
                | AiProvider::Qwen
                | AiProvider::MiniMax
                | AiProvider::Ollama
                | AiProvider::OpenaiCompatible
                | AiProvider::Custom
        )
}

fn resolve_gemini_stream_endpoint(config: &AiConfig) -> String {
    let endpoint = resolve_endpoint(config);
    if endpoint.ends_with(":streamGenerateContent") {
        endpoint
    } else {
        endpoint.replace(":generateContent", ":streamGenerateContent")
    }
}

pub fn resolve_model_list_endpoint(config: &AiConfig) -> Result<String, String> {
    if matches!(config.provider, AiProvider::Gemini) {
        let ep = config.endpoint.trim().trim_end_matches('/');
        if ep.is_empty() {
            return Err("Endpoint is required".to_string());
        }
        let base = ep.split("/v1beta/models/").next().unwrap_or(ep).trim_end_matches("/v1beta").trim_end_matches('/');
        return Ok(format!("{base}/v1beta/models"));
    }

    let ep = config.endpoint.trim().trim_end_matches('/');
    if ep.is_empty() {
        return Err("Endpoint is required".to_string());
    }
    if ep.ends_with("/models") {
        return Ok(ep.to_string());
    }

    let base = ep
        .strip_suffix("/chat/completions")
        .or_else(|| ep.strip_suffix("/responses"))
        .or_else(|| ep.strip_suffix("/messages"))
        .unwrap_or(ep)
        .trim_end_matches('/');

    if uses_anthropic_messages_api(config) {
        let base = ensure_anthropic_version_prefix(base);
        return Ok(format!("{base}/models"));
    }

    let base = ensure_openai_version_prefix(base);

    Ok(format!("{base}/models"))
}

pub fn stream_data_payload(line: &str) -> Option<&str> {
    let line = line.trim();
    if line.is_empty() || line.starts_with(':') || line.starts_with("event:") || line.starts_with("id:") {
        return None;
    }
    if let Some(data) = line.strip_prefix("data:") {
        return Some(data.trim_start());
    }
    if line.starts_with('{') {
        return Some(line);
    }
    None
}

fn stream_event_name(line: &str) -> Option<&str> {
    line.trim().strip_prefix("event:").map(str::trim).filter(|event| !event.is_empty())
}

fn anthropic_stream_error(event_name: Option<&str>, event: &serde_json::Value, secrets: &[String]) -> Option<String> {
    if event_name != Some("error") && event["type"].as_str() != Some("error") {
        return None;
    }

    let error = event.get("error").unwrap_or(event);
    let error_type = error["type"].as_str().filter(|value| !value.trim().is_empty());
    let message =
        error["message"].as_str().or_else(|| event["message"].as_str()).filter(|value| !value.trim().is_empty());
    let detail = match (error_type, message) {
        (Some(error_type), Some(message)) => format!("{error_type}: {message}"),
        (Some(error_type), None) => error_type.to_string(),
        (None, Some(message)) => message.to_string(),
        (None, None) => truncate_diagnostic(&event.to_string(), MAX_ERROR_DETAIL_CHARS),
    };
    // An SSE `error` frame is provider-authored text; scrub it the same way as
    // an HTTP body so it cannot smuggle a credential into the retry log.
    let detail = truncate_diagnostic(&redact_secrets(&detail, secrets), MAX_ERROR_DETAIL_CHARS);
    let category = classify_error(&detail);
    Some(format!("[{category}] Anthropic stream error ({detail})"))
}

fn drain_next_stream_line(buffer: &mut Vec<u8>) -> Result<Option<String>, String> {
    let Some(pos) = buffer.iter().position(|byte| *byte == b'\n') else {
        return Ok(None);
    };
    let mut line = buffer.drain(..=pos).collect::<Vec<u8>>();
    if line.last() == Some(&b'\n') {
        line.pop();
    }
    String::from_utf8(line).map(Some).map_err(|e| format!("AI stream returned invalid UTF-8: {e}"))
}

pub fn claude_stream_text(event: &serde_json::Value) -> Option<&str> {
    if event["type"] == "content_block_delta" {
        return event["delta"]["text"].as_str();
    }
    None
}

fn text_from_content_value(value: &serde_json::Value) -> Option<String> {
    if let Some(text) = value.as_str().filter(|text| !text.is_empty()) {
        return Some(text.to_string());
    }

    value.as_array().and_then(|parts| {
        let text = parts
            .iter()
            .filter_map(|part| {
                part["text"]
                    .as_str()
                    .or_else(|| part["content"].as_str())
                    .or_else(|| part["input_text"].as_str())
                    .or_else(|| part["output_text"].as_str())
            })
            .collect::<Vec<_>>()
            .join("");
        (!text.is_empty()).then_some(text)
    })
}

pub fn openai_response_text(data: &serde_json::Value) -> String {
    data["choices"]
        .get(0)
        .and_then(|choice| {
            text_from_content_value(&choice["message"]["content"])
                .or_else(|| text_from_content_value(&choice["text"]))
                .or_else(|| text_from_content_value(&choice["delta"]["content"]))
        })
        .or_else(|| text_from_content_value(&data["content"]))
        .or_else(|| {
            let text = responses_text(data);
            (!text.is_empty()).then_some(text)
        })
        .unwrap_or_default()
}

pub fn openai_stream_text(event: &serde_json::Value) -> Option<String> {
    event["choices"]
        .get(0)
        .and_then(|choice| {
            text_from_content_value(&choice["delta"]["content"])
                .or_else(|| text_from_content_value(&choice["message"]["content"]))
                .or_else(|| text_from_content_value(&choice["text"]))
        })
        .or_else(|| text_from_content_value(&event["content"]))
        .or_else(|| event["delta"].as_str().filter(|text| !text.is_empty()).map(ToString::to_string))
}

pub fn openai_stream_reasoning(event: &serde_json::Value) -> Option<&str> {
    event["choices"]
        .get(0)
        .and_then(|choice| {
            choice["delta"]["reasoning_content"]
                .as_str()
                .or_else(|| choice["delta"]["reasoning"].as_str())
                .or_else(|| choice["delta"]["thinking"].as_str())
        })
        .filter(|text| !text.is_empty())
}

const MINIMAX_REASONING_DETAILS_PAYLOAD_KEY: &str = "minimax_reasoning_details";
const MINIMAX_REASONING_CONTENT_PAYLOAD_KEY: &str = "minimax_reasoning_content";

#[derive(Debug, Clone, Copy, Default)]
enum MiniMaxStreamSemantics {
    #[default]
    Auto,
    Incremental,
}

fn minimax_stream_semantics(config: &AiConfig) -> MiniMaxStreamSemantics {
    // The China platform currently emits ordinary fragments, while the global
    // SDK example documents cumulative snapshots. A fixed regional mode avoids
    // the inherently ambiguous case where two incremental fragments happen to
    // share a prefix; custom gateways retain the tolerant auto mode.
    let china_endpoint = reqwest::Url::parse(&config.endpoint)
        .ok()
        .and_then(|url| url.host_str().map(ToString::to_string))
        .is_some_and(|host| host.eq_ignore_ascii_case("api.minimaxi.com"));
    if china_endpoint {
        MiniMaxStreamSemantics::Incremental
    } else {
        MiniMaxStreamSemantics::Auto
    }
}

fn minimax_stream_reasoning_details(event: &serde_json::Value) -> Option<&Vec<serde_json::Value>> {
    event["choices"]
        .get(0)
        .and_then(|choice| choice["delta"]["reasoning_details"].as_array())
        .filter(|details| !details.is_empty())
}

/// Converts cumulative text snapshots or ordinary incremental chunks into
/// incremental deltas while retaining the complete assembled text.
///
/// MiniMax deployments do not all use the same streaming semantics: the global
/// API examples use cumulative snapshots, while the China API currently emits
/// incremental fragments. Accepting both forms keeps rendering and tool-call
/// replay consistent across the official endpoints and compatible gateways.
#[derive(Debug, Default)]
struct MiniMaxTextAccumulator {
    semantics: MiniMaxStreamSemantics,
    latest: String,
    complete: String,
}

impl MiniMaxTextAccumulator {
    fn new(semantics: MiniMaxStreamSemantics) -> Self {
        Self { semantics, latest: String::new(), complete: String::new() }
    }

    fn push(&mut self, value: &str) -> Option<String> {
        if value.is_empty() {
            return None;
        }

        if matches!(self.semantics, MiniMaxStreamSemantics::Incremental) {
            self.latest = value.to_string();
            self.complete.push_str(value);
            return Some(value.to_string());
        }

        if value == self.latest {
            return None;
        }

        if let Some(suffix) = value.strip_prefix(&self.latest) {
            let delta = suffix.to_string();
            self.latest = value.to_string();
            self.complete.push_str(&delta);
            return (!delta.is_empty()).then_some(delta);
        }

        if self.latest.starts_with(value) {
            // Ignore an older/shorter cumulative snapshot that arrived late.
            return None;
        }

        self.latest = value.to_string();
        self.complete.push_str(value);
        Some(value.to_string())
    }

    fn replay_text(&self) -> &str {
        &self.complete
    }
}

#[derive(Debug)]
struct MiniMaxReasoningDetailState {
    position: usize,
    latest: serde_json::Value,
    text: MiniMaxTextAccumulator,
}

impl MiniMaxReasoningDetailState {
    fn matches(&self, detail: &serde_json::Value, position: usize) -> bool {
        let id = detail["id"].as_str().filter(|id| !id.is_empty());
        if let (Some(id), Some(latest_id)) = (id, self.latest["id"].as_str().filter(|id| !id.is_empty())) {
            return id == latest_id;
        }

        let index = detail["index"].as_u64();
        if let (Some(index), Some(latest_index)) = (index, self.latest["index"].as_u64()) {
            return index == latest_index;
        }

        self.position == position
    }

    fn process(&mut self, detail: &serde_json::Value) -> Option<String> {
        let delta = detail["text"].as_str().and_then(|text| self.text.push(text));
        self.latest = detail.clone();
        delta
    }

    fn replay_value(&self) -> serde_json::Value {
        let mut detail = self.latest.clone();
        if detail.get("text").is_some() {
            detail["text"] = serde_json::Value::String(self.text.replay_text().to_string());
        }
        detail
    }
}

#[derive(Debug)]
struct MiniMaxStreamState {
    semantics: MiniMaxStreamSemantics,
    content: MiniMaxTextAccumulator,
    reasoning_fallback: MiniMaxTextAccumulator,
    reasoning_content: MiniMaxTextAccumulator,
    reasoning_details: Vec<MiniMaxReasoningDetailState>,
}

#[derive(Debug, Default, PartialEq)]
struct MiniMaxStreamDelta {
    text: Option<String>,
    reasoning: Option<String>,
}

impl MiniMaxStreamState {
    fn new(semantics: MiniMaxStreamSemantics) -> Self {
        Self {
            semantics,
            content: MiniMaxTextAccumulator::new(semantics),
            reasoning_fallback: MiniMaxTextAccumulator::new(semantics),
            reasoning_content: MiniMaxTextAccumulator::new(semantics),
            reasoning_details: Vec::new(),
        }
    }

    fn process_tool_event(&mut self, event: &serde_json::Value) -> MiniMaxStreamDelta {
        // Track Chat Completions delta.reasoning_content with the same regional
        // stream semantics as display/details so Incremental endpoints preserve
        // repeated tokens verbatim while Auto endpoints deduplicate cumulative snapshots.
        if let Some(content) = event["choices"][0]["delta"]["reasoning_content"].as_str() {
            self.reasoning_content.push(content);
        }
        self.process(event)
    }

    fn process(&mut self, event: &serde_json::Value) -> MiniMaxStreamDelta {
        let text = openai_stream_text(event).and_then(|text| self.content.push(&text));
        let reasoning = if let Some(details) = minimax_stream_reasoning_details(event) {
            let fallback_delta =
                openai_stream_reasoning(event).and_then(|reasoning| self.reasoning_fallback.push(reasoning));
            let has_detail_text =
                details.iter().any(|detail| detail["text"].as_str().is_some_and(|text| !text.is_empty()));
            let mut delta = String::new();
            for (position, detail) in details.iter().enumerate() {
                let state_index =
                    self.reasoning_details.iter().position(|state| state.matches(detail, position)).unwrap_or_else(
                        || {
                            self.reasoning_details.push(MiniMaxReasoningDetailState {
                                position,
                                latest: detail.clone(),
                                text: MiniMaxTextAccumulator::new(self.semantics),
                            });
                            self.reasoning_details.len() - 1
                        },
                    );
                if let Some(fragment) = self.reasoning_details[state_index].process(detail) {
                    delta.push_str(&fragment);
                }
            }
            if has_detail_text {
                (!delta.is_empty()).then_some(delta)
            } else {
                fallback_delta
            }
        } else {
            openai_stream_reasoning(event).and_then(|reasoning| self.reasoning_fallback.push(reasoning))
        };
        MiniMaxStreamDelta { text, reasoning }
    }

    fn provider_payload(&self) -> Option<serde_json::Value> {
        if self.reasoning_details.is_empty() {
            let content = self.reasoning_content.replay_text();
            return (!content.is_empty()).then(|| json!({ MINIMAX_REASONING_CONTENT_PAYLOAD_KEY: content }));
        }
        let details = self.reasoning_details.iter().map(MiniMaxReasoningDetailState::replay_value).collect::<Vec<_>>();
        Some(json!({ MINIMAX_REASONING_DETAILS_PAYLOAD_KEY: details }))
    }
}

impl Default for MiniMaxStreamState {
    fn default() -> Self {
        Self::new(MiniMaxStreamSemantics::Auto)
    }
}

fn openai_stream_has_finish_reason(event: &serde_json::Value) -> bool {
    event["choices"].as_array().is_some_and(|choices| {
        choices.iter().any(|choice| choice["finish_reason"].as_str().is_some_and(|reason| !reason.is_empty()))
    })
}

/// Normalizes provider-specific output-limit labels into the two values the
/// agent event contract exposes. Other stop reasons (for example tool calls or
/// a normal stop) are intentionally not surfaced as truncation.
fn output_limit_finish_reason(reason: &str) -> Option<&'static str> {
    match reason.to_ascii_lowercase().as_str() {
        "length" => Some("length"),
        "max_tokens" | "max_output_tokens" => Some("max_tokens"),
        _ => None,
    }
}

pub fn responses_stream_text(event: &serde_json::Value) -> Option<&str> {
    let event_type = event["type"].as_str().unwrap_or_default();
    if !event_type.is_empty() && event_type != "response.output_text.delta" {
        return None;
    }

    event["delta"].as_str().filter(|s| !s.is_empty())
}

fn output_token_limit(max_tokens: Option<u32>, config: &AiConfig, default: u32) -> u32 {
    max_tokens.or(config.max_output_tokens).unwrap_or(default)
}

fn responses_max_output_tokens(max_tokens: Option<u32>, config: &AiConfig) -> u32 {
    output_token_limit(max_tokens, config, 2048).max(16)
}

fn responses_token_usage(event: &serde_json::Value) -> Option<TokenUsage> {
    let usage = event.get("usage").or_else(|| event.get("response").and_then(|response| response.get("usage")))?;
    let input = usage.get("input_tokens").and_then(|v| v.as_u64())?;
    let output = usage.get("output_tokens").and_then(|v| v.as_u64())?;
    Some(TokenUsage { input_tokens: input as u32, output_tokens: output as u32 })
}

fn is_openai_api_endpoint(endpoint: &str) -> bool {
    reqwest::Url::parse(endpoint)
        .ok()
        .and_then(|url| url.host_str().map(|host| host.eq_ignore_ascii_case("api.openai.com")))
        .unwrap_or(false)
}

fn is_openai_api_config(config: &AiConfig) -> bool {
    // OpenAI provider can be routed through a custom proxy while still requiring OpenAI request semantics.
    matches!(config.provider, AiProvider::Openai) || is_openai_api_endpoint(&config.endpoint)
}

fn is_openai_reasoning_model(model: &str) -> bool {
    let model = model.trim().to_ascii_lowercase();
    model.starts_with("gpt-5") || model.starts_with("o1") || model.starts_with("o3") || model.starts_with("o4")
}

fn uses_chat_completion_max_completion_tokens(config: &AiConfig) -> bool {
    matches!(config.provider, AiProvider::MiniMax)
        || is_openai_api_config(config) && is_openai_reasoning_model(&config.model)
}

fn set_chat_completion_token_limit(body: &mut serde_json::Value, config: &AiConfig, max_tokens: Option<u32>) {
    let max_tokens = output_token_limit(max_tokens, config, 4096);
    if uses_chat_completion_max_completion_tokens(config) {
        body["max_completion_tokens"] = json!(max_tokens);
    } else {
        body["max_tokens"] = json!(max_tokens);
    }
}

fn apply_minimax_chat_completion_fields(body: &mut serde_json::Value, config: &AiConfig) {
    if matches!(config.provider, AiProvider::MiniMax) {
        body["reasoning_split"] = json!(true);
    }
}

fn decorate_chat_completion_body(body: &mut serde_json::Value, config: &AiConfig, max_tokens: Option<u32>) {
    set_chat_completion_token_limit(body, config, max_tokens);
    apply_minimax_chat_completion_fields(body, config);
    apply_chat_completion_thinking_toggle(body, config);
    crate::ai_effort::apply_runtime_effort(body, config);
}

/// Only lower an output budget when the provider explicitly reports its bound.
/// Do not infer model capabilities from model names or unrelated context errors.
fn reduce_chat_output_limit(body: &mut serde_json::Value, error: &str) -> bool {
    for field in ["max_completion_tokens", "max_tokens"] {
        let Some(requested) = body[field].as_u64() else { continue };
        let Some((_, detail)) = error.split_once(field) else { continue };
        let detail: String = detail.chars().take(200).collect();
        let range = detail.split_once('[').and_then(|(_, range)| range.split_once(']')).and_then(|(range, _)| {
            let (min, max) = range.split_once(',')?;
            let min = min.trim().parse::<u32>().ok()?;
            let max = max.trim().parse::<u32>().ok()?;
            (min > 0 && min <= max).then_some(max)
        });
        let maximum = range.or_else(|| {
            let (_, tail) = detail.split_once("at most ")?;
            tail.split(|c: char| !c.is_ascii_digit()).next()?.parse::<u32>().ok().filter(|max| *max > 0)
        });
        if let Some(max) = maximum.filter(|max| u64::from(*max) < requested) {
            body[field] = json!(max);
            return true;
        }
    }
    false
}

/// A 400 rejection has produced no output, so one retry with the reported
/// output limit is safe for both normal completions and streaming/tool calls.
/// Other errors keep their normal classification, redaction and retry policy.
async fn send_chat_completion(
    client: &reqwest::Client,
    endpoint: &str,
    headers: &reqwest::header::HeaderMap,
    mut body: serde_json::Value,
    secrets: &[String],
) -> Result<reqwest::Response, String> {
    for attempt in 0..2 {
        let response = client
            .post(endpoint)
            .headers(headers.clone())
            .json(&body)
            .send()
            .await
            .map_err(|e| format_request_error("AI", e))?;
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        let error = stream_error(response, "API error", secrets).await;
        if attempt == 0 && status == reqwest::StatusCode::BAD_REQUEST && reduce_chat_output_limit(&mut body, &error) {
            continue;
        }
        return Err(error);
    }
    unreachable!()
}

/// Kimi K2.5+ models (including K2.7-Code) handle thinking flags differently
/// and reject the OpenAI-compatible `extra_body.chat_template_kwargs` toggle.
///
/// Matches current Kimi IDs and legacy catalog aliases while excluding older K2
/// variants (`kimi-k2`, `kimi-k2-thinking`, etc.).
fn is_kimi_model(model: &str) -> bool {
    let model = model.trim().to_ascii_lowercase();
    if matches!(model.as_str(), "k3" | "kimi-for-coding" | "kimi-for-coding-highspeed") {
        return true;
    }
    if let Some(rest) = model.strip_prefix("kimi-k") {
        if rest.starts_with("2.") && rest.len() > 2 {
            // K2.x — the digit after "2." must be >= 5 (so K2.5+)
            rest[2..].chars().next().is_some_and(|c| c.is_ascii_digit() && c >= '5')
        } else {
            // K3+ — first char must be digit >= 3
            rest.chars().next().is_some_and(|c| c.is_ascii_digit() && c >= '3')
        }
    } else {
        false
    }
}

fn apply_chat_completion_thinking_toggle(body: &mut serde_json::Value, config: &AiConfig) {
    if config.runtime_effort.is_some() {
        return;
    }
    if config.enable_thinking {
        return;
    }

    if is_openai_api_config(config) {
        // `extra_body.chat_template_kwargs` is a third-party compatibility extension,
        // not an OpenAI API parameter. OpenAI models use their native defaults here.
        return;
    }

    if matches!(config.provider, AiProvider::MiniMax) {
        // Adaptive-only models cannot honor a saved legacy off toggle.
        if !crate::ai_effort::minimax_uses_adaptive_effort(&config.model) {
            body["thinking"] = json!({ "type": "disabled" });
        }
    } else if matches!(config.provider, AiProvider::Ollama) {
        // Ollama's OpenAI-compatible API uses reasoning_effort instead of
        // forwarding provider-specific chat template arguments.
        body["reasoning_effort"] = json!("none");
    } else if !is_kimi_model(&config.model) {
        body["extra_body"] = json!({
            "chat_template_kwargs": { "enable_thinking": false }
        });
    }
}

fn runtime_thinking_enabled(config: &AiConfig) -> bool {
    match config.runtime_effort.as_ref() {
        Some(AiEffortSelection::Disabled | AiEffortSelection::Boolean(false)) => false,
        Some(_) => true,
        None => config.enable_thinking,
    }
}

fn responses_text(data: &serde_json::Value) -> String {
    if let Some(text) = data["output_text"].as_str().filter(|text| !text.is_empty()) {
        return text.to_string();
    }

    data["output"]
        .as_array()
        .and_then(|items| {
            items.iter().find_map(|item| {
                item["content"].as_array().and_then(|parts| parts.iter().find_map(|p| p["text"].as_str()))
            })
        })
        .unwrap_or_default()
        .to_string()
}

pub fn gemini_text(data: &serde_json::Value) -> String {
    data["candidates"]
        .get(0)
        .and_then(|candidate| candidate["content"]["parts"].as_array())
        .map(|parts| parts.iter().filter_map(|part| part["text"].as_str()).collect::<Vec<_>>().join(""))
        .unwrap_or_default()
}

const MAX_INLINE_IMAGE_BASE64_CHARS: usize = 7 * 1024 * 1024;

fn valid_inline_images(message: &AiMessage) -> Vec<&AiInlineImage> {
    message
        .images
        .iter()
        .filter(|image| {
            matches!(image.media_type.as_str(), "image/png" | "image/jpeg" | "image/gif" | "image/webp")
                && !image.data.is_empty()
                && image.data.len() <= MAX_INLINE_IMAGE_BASE64_CHARS
                && image.data.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
        })
        .collect()
}

fn openai_message_content(message: &AiMessage) -> serde_json::Value {
    let images = valid_inline_images(message);
    if images.is_empty() {
        return json!(message.content);
    }
    let mut parts = Vec::new();
    if !message.content.is_empty() {
        parts.push(json!({ "type": "text", "text": message.content }));
    }
    parts.extend(images.into_iter().map(|image| {
        json!({ "type": "image_url", "image_url": { "url": format!("data:{};base64,{}", image.media_type, image.data) } })
    }));
    json!(parts)
}

fn responses_message_content(message: &AiMessage) -> serde_json::Value {
    let images = valid_inline_images(message);
    if images.is_empty() {
        return json!(message.content);
    }
    let mut parts = Vec::new();
    if !message.content.is_empty() {
        parts.push(json!({ "type": "input_text", "text": message.content }));
    }
    parts.extend(images.into_iter().map(|image| {
        json!({ "type": "input_image", "image_url": format!("data:{};base64,{}", image.media_type, image.data) })
    }));
    json!(parts)
}

fn claude_message_content(message: &AiMessage) -> serde_json::Value {
    let images = valid_inline_images(message);
    if images.is_empty() {
        return json!(message.content);
    }
    let mut blocks = Vec::new();
    if !message.content.is_empty() {
        blocks.push(json!({ "type": "text", "text": message.content }));
    }
    blocks.extend(images.into_iter().map(|image| {
        json!({ "type": "image", "source": { "type": "base64", "media_type": image.media_type, "data": image.data } })
    }));
    json!(blocks)
}

fn gemini_message_parts(message: &AiMessage) -> Vec<serde_json::Value> {
    let images = valid_inline_images(message);
    let mut parts = Vec::new();
    if !message.content.is_empty() {
        parts.push(json!({ "text": message.content }));
    }
    parts.extend(
        images.into_iter().map(|image| json!({ "inlineData": { "mimeType": image.media_type, "data": image.data } })),
    );
    parts
}

fn claude_messages(messages: &[AiMessage]) -> Vec<serde_json::Value> {
    messages.iter().map(|message| json!({ "role": message.role, "content": claude_message_content(message) })).collect()
}

pub fn extract_error(data: &serde_json::Value) -> Option<String> {
    data["error"]["message"].as_str().or_else(|| data["error"].as_str()).map(ToString::to_string)
}

pub fn build_responses_input(system_prompt: &str, messages: &[AiMessage]) -> serde_json::Value {
    let mut input = Vec::new();
    if !system_prompt.is_empty() {
        input.push(json!({
            "role": "developer",
            "content": system_prompt,
        }));
    }
    for m in messages {
        input.push(json!({
            "role": m.role,
            "content": responses_message_content(m),
        }));
    }
    json!(input)
}

#[cfg(test)]
fn build_responses_input_with_tools(system_prompt: &str, messages: &[AiMessage]) -> serde_json::Value {
    build_responses_input_with_tools_variant(system_prompt, messages, false)
}

fn build_responses_input_with_tools_variant(
    system_prompt: &str,
    messages: &[AiMessage],
    include_function_call_metadata: bool,
) -> serde_json::Value {
    let mut input = Vec::new();
    if !system_prompt.is_empty() {
        input.push(json!({
            "role": "developer",
            "content": system_prompt,
        }));
    }

    for message in messages {
        if message.role == "tool" {
            input.push(json!({
                "type": "function_call_output",
                "call_id": message.tool_call_id.as_deref().unwrap_or_default(),
                "output": message.content,
            }));
            continue;
        }

        if message.role == "assistant" && !message.tool_calls.is_empty() {
            if !message.content.is_empty() {
                input.push(json!({
                    "role": "assistant",
                    "content": responses_message_content(message),
                }));
            }
            for tool_call in &message.tool_calls {
                let mut item = json!({
                    "type": "function_call",
                    "call_id": tool_call.id,
                    "name": tool_call.name,
                    "arguments": tool_call.arguments.to_string(),
                });
                if include_function_call_metadata {
                    // OpenAI commonly returns these fields on output items;
                    // Agens' strict input enum requires them when replaying a
                    // function call in the next turn.
                    item["id"] = json!(format!("fc_{}", tool_call.id));
                    item["status"] = json!("completed");
                }
                input.push(item);
            }
            continue;
        }

        input.push(json!({
            "role": message.role,
            "content": responses_message_content(message),
        }));
    }

    json!(input)
}

fn responses_function_tool(tool: &crate::agent_events::ToolDefinition) -> serde_json::Value {
    json!({
        "type": "function",
        "name": tool.name,
        "description": tool.description,
        "parameters": tool.parameters,
    })
}

fn responses_tool_index(
    event: &serde_json::Value,
    item_indices: &mut HashMap<String, u32>,
    next_index: &mut u32,
) -> (String, u32) {
    let item = &event["item"];
    let item_id = item["id"]
        .as_str()
        .or_else(|| event["item_id"].as_str())
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("responses-tool-{next_index}"));
    let index = item_indices.get(&item_id).copied().unwrap_or_else(|| {
        let index = event["output_index"].as_u64().map(|i| i as u32).unwrap_or(*next_index);
        *next_index = (*next_index).max(index + 1);
        item_indices.insert(item_id.clone(), index);
        index
    });
    (item_id, index)
}

fn emit_responses_function_call_item(
    event: &serde_json::Value,
    item_indices: &mut HashMap<String, u32>,
    started_indices: &mut HashSet<u32>,
    argument_indices: &mut HashSet<u32>,
    next_index: &mut u32,
    on_event: &impl Fn(StreamToolEvent),
) -> Option<u32> {
    let item = &event["item"];
    if item["type"].as_str() != Some("function_call") {
        return None;
    }

    let (_item_id, index) = responses_tool_index(event, item_indices, next_index);
    if started_indices.insert(index) {
        let id = item["call_id"].as_str().or_else(|| item["id"].as_str()).unwrap_or_default().to_string();
        let name = item["name"].as_str().unwrap_or_default().to_string();
        on_event(StreamToolEvent::ToolCallStart { index, id, name });
    }

    if !argument_indices.contains(&index) {
        if let Some(arguments) = item["arguments"].as_str().filter(|s| !s.is_empty()) {
            argument_indices.insert(index);
            on_event(StreamToolEvent::ToolCallDelta { index, fragment: arguments.to_string() });
        }
    }

    Some(index)
}

// ---------------------------------------------------------------------------
// Validation helper
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiApiKeyPolicy {
    default_unknown_provider_requires_api_key: bool,
    cli_providers: Vec<String>,
    custom_endpoint_providers: Vec<String>,
    official_provider_hosts: HashMap<String, Vec<String>>,
    partner_preset_hosts: Vec<String>,
}

static AI_API_KEY_POLICY: LazyLock<AiApiKeyPolicy> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../assets/ai-api-key-policy.json"))
        .expect("crates/dbx-ai-provider/assets/ai-api-key-policy.json must be valid JSON")
});

fn normalize_policy_host(raw: &str) -> Option<String> {
    let normalized = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

fn extract_http_endpoint_host(endpoint: &str) -> Option<String> {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return None;
    }
    let url = reqwest::Url::parse(trimmed).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    normalize_policy_host(url.host_str()?)
}

impl AiApiKeyPolicy {
    fn contains_host(hosts: &[String], candidate: &str) -> bool {
        hosts.iter().any(|entry| normalize_policy_host(entry).is_some_and(|host| host == candidate))
    }

    fn requires_api_key(&self, provider: &str, endpoint: &str) -> bool {
        let normalized = provider.trim().to_ascii_lowercase();
        if self.cli_providers.iter().any(|entry| entry.eq_ignore_ascii_case(&normalized)) {
            return false;
        }
        let host = extract_http_endpoint_host(endpoint);
        if self.custom_endpoint_providers.iter().any(|entry| entry.eq_ignore_ascii_case(&normalized)) {
            return host.as_deref().is_some_and(|candidate| Self::contains_host(&self.partner_preset_hosts, candidate));
        }
        if let Some((_, official_hosts)) =
            self.official_provider_hosts.iter().find(|(key, _)| key.eq_ignore_ascii_case(&normalized))
        {
            let has_valid_official_host = official_hosts.iter().any(|entry| normalize_policy_host(entry).is_some());
            if !has_valid_official_host {
                return self.default_unknown_provider_requires_api_key;
            }
            let Some(host) = host.as_deref() else {
                return true;
            };
            return Self::contains_host(official_hosts, host) || Self::contains_host(&self.partner_preset_hosts, host);
        }
        self.default_unknown_provider_requires_api_key
    }
}

fn provider_endpoint_requires_api_key(provider: &str, endpoint: &str) -> bool {
    AI_API_KEY_POLICY.requires_api_key(provider, endpoint)
}

/// Evaluates whether an AI configuration requires a non-empty API key using
/// the shared policy in `crates/dbx-ai-provider/assets/ai-api-key-policy.json`
/// (consumed identically by the frontend `aiApiKeyPolicy.ts`) (#17136).
fn config_requires_api_key(config: &AiConfig) -> bool {
    provider_endpoint_requires_api_key(config.provider.as_str(), &config.endpoint)
}

fn normalized_api_key(config: &AiConfig) -> &str {
    config.api_key.trim()
}

fn validate_config(config: &AiConfig) -> Result<(), String> {
    crate::ai_effort::validate_runtime_effort(config)?;
    if is_cli_provider(&config.provider) {
        return Ok(());
    }
    if matches!(config.provider, AiProvider::MiniMax) && config.api_style != AiApiStyle::Completions {
        return Err("MiniMax currently supports the Chat Completions API style in DBX; select Completions and retry"
            .to_string());
    }
    if config_requires_api_key(config) && config.api_key.trim().is_empty() {
        return Err("API key is required".to_string());
    }
    if config.endpoint.trim().is_empty() {
        return Err("Endpoint is required".to_string());
    }
    if config.model.trim().is_empty() {
        return Err("Model is required".to_string());
    }
    Ok(())
}

fn validate_model_list_config(config: &AiConfig) -> Result<(), String> {
    if is_cli_provider(&config.provider) {
        return Ok(());
    }
    if config_requires_api_key(config) && config.api_key.trim().is_empty() {
        return Err("API key is required".to_string());
    }
    resolve_model_list_endpoint(config).map(|_| ())
}

pub fn maybe_bearer_headers(config: &AiConfig) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    let api_key = normalized_api_key(config);
    if !api_key.is_empty() {
        headers.insert(AUTHORIZATION, HeaderValue::from_str(&format!("Bearer {api_key}")).map_err(|e| e.to_string())?);
    }
    append_custom_headers(&mut headers, config)?;
    Ok(headers)
}

pub fn claude_headers(config: &AiConfig) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    let api_key = normalized_api_key(config);
    if !api_key.is_empty() {
        match config.auth_method {
            AiAuthMethod::Bearer => {
                headers.insert(
                    AUTHORIZATION,
                    HeaderValue::from_str(&format!("Bearer {api_key}")).map_err(|e| e.to_string())?,
                );
            }
            AiAuthMethod::ApiKey => {
                headers.insert("x-api-key", HeaderValue::from_str(api_key).map_err(|e| e.to_string())?);
            }
        }
    }
    headers.insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
    append_custom_headers(&mut headers, config)?;
    Ok(headers)
}

/// Adds user-supplied gateway headers after DBX's provider headers. This
/// intentionally lets an explicit `Authorization` value replace the provider
/// default, while protecting HTTP framing and JSON content semantics.
fn append_custom_headers(headers: &mut HeaderMap, config: &AiConfig) -> Result<(), String> {
    const RESERVED: &[&str] =
        &["host", "content-length", "content-type", "connection", "transfer-encoding", "proxy-authorization"];
    let mut seen = HashSet::new();
    for (raw_name, raw_value) in &config.custom_headers {
        let name = HeaderName::from_bytes(raw_name.trim().as_bytes())
            .map_err(|_| format!("Invalid AI custom header name: {raw_name}"))?;
        if RESERVED.iter().any(|reserved| name.as_str().eq_ignore_ascii_case(reserved)) {
            return Err(format!("Invalid AI custom header name: {raw_name} (reserved by DBX)"));
        }
        if !seen.insert(name.clone()) {
            return Err(format!("Duplicate AI custom header name: {raw_name}"));
        }
        let value = HeaderValue::from_str(raw_value)
            .map_err(|error| format!("Invalid AI custom header value for {raw_name}: {error}"))?;
        headers.insert(name, value);
    }
    Ok(())
}

fn custom_headers(config: &AiConfig) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    append_custom_headers(&mut headers, config)?;
    Ok(headers)
}

fn claude_http_model(model: &str) -> &str {
    let model = model.trim();
    if model.to_ascii_lowercase().ends_with("[1m]") {
        model[..model.len() - "[1m]".len()].trim_end()
    } else {
        model
    }
}

fn normalize_ai_proxy_url(proxy_url: &str) -> String {
    let proxy_url = proxy_url.trim();
    if proxy_url.contains("://") || proxy_url.is_empty() {
        proxy_url.to_string()
    } else {
        format!("http://{proxy_url}")
    }
}

fn ai_endpoint_is_loopback(config: &AiConfig) -> bool {
    let endpoint = resolve_endpoint(config);
    let Ok(url) = reqwest::Url::parse(&endpoint) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.strip_prefix('[').and_then(|host| host.strip_suffix(']')).unwrap_or(host);
    host.eq_ignore_ascii_case("localhost") || host.parse::<IpAddr>().map(|addr| addr.is_loopback()).unwrap_or(false)
}

pub fn build_ai_http_client(config: &AiConfig, timeout_secs: u64) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().timeout(std::time::Duration::from_secs(timeout_secs));
    if config.skip_tls_verify {
        builder = builder.danger_accept_invalid_certs(true);
    }
    if ai_endpoint_is_loopback(config) {
        // Skipping an explicit proxy alone still allows environment and system proxies.
        builder = builder.no_proxy();
    } else if config.proxy_enabled && !config.proxy_url.trim().is_empty() {
        let proxy_url = normalize_ai_proxy_url(&config.proxy_url);
        let proxy = reqwest::Proxy::all(&proxy_url).map_err(|e| format!("Invalid AI proxy URL: {e}"))?;
        builder = builder.proxy(proxy);
    }
    builder.build().map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Model listing
// ---------------------------------------------------------------------------

fn parse_model_list_response(data: &serde_json::Value) -> Result<Vec<AiModelInfo>, String> {
    let items = data["data"].as_array().ok_or_else(|| "Invalid model list response".to_string())?;
    let mut seen = HashSet::new();
    let mut models = Vec::new();

    for item in items {
        let Some(id) = item["id"].as_str().filter(|id| !id.trim().is_empty()) else {
            continue;
        };
        if !seen.insert(id.to_string()) {
            continue;
        }

        let display_name = item["display_name"]
            .as_str()
            .or_else(|| item["name"].as_str())
            .filter(|name| !name.trim().is_empty() && *name != id)
            .map(ToString::to_string);

        let mut model = AiModelInfo::new(id, display_name);
        model.effort_capability = parse_dynamic_effort_capability(item, AiCapabilitySource::ProviderApi);
        models.push(model);
    }

    Ok(models)
}

fn parse_dynamic_effort_capability(
    model: &serde_json::Value,
    source: AiCapabilitySource,
) -> Option<AiEffortCapability> {
    let effort = model
        .pointer("/capabilities/effort")
        .or_else(|| model.pointer("/capabilities/reasoning/effort"))
        .or_else(|| model.get("effort"));
    if effort.and_then(|value| value.get("supported")).and_then(serde_json::Value::as_bool) == Some(false) {
        return Some(AiEffortCapability::Unsupported);
    }
    if let Some(levels) = effort.and_then(serde_json::Value::as_object) {
        let mut supported = levels
            .iter()
            .filter(|(level, capability)| {
                level.as_str() != "supported"
                    && capability.get("supported").and_then(serde_json::Value::as_bool) == Some(true)
            })
            .map(|(level, _)| level.as_str())
            .collect::<Vec<_>>();
        const EFFORT_ORDER: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max"];
        supported.sort_by_key(|level| EFFORT_ORDER.iter().position(|known| known == level).unwrap_or(usize::MAX));
        if let Some(capability) = crate::ai_effort::dynamic_enum_capability(supported, source.clone()) {
            return Some(capability);
        }
    }
    let declared_effort = effort
        .and_then(|value| {
            value
                .get("supported_effort_levels")
                .or_else(|| value.get("supportedEffortLevels"))
                .or_else(|| value.get("values"))
                .or_else(|| value.get("levels"))
        })
        .or_else(|| model.get("supported_effort_levels"))
        .or_else(|| model.get("supportedEffortLevels"));
    if let Some(capability) = declared_effort.and_then(serde_json::Value::as_array).and_then(|levels| {
        crate::ai_effort::dynamic_enum_capability(levels.iter().filter_map(serde_json::Value::as_str), source.clone())
    }) {
        return Some(capability);
    }

    let reasoning_fields =
        ["supported_reasoning_levels", "supportedReasoningLevels", "reasoning_levels", "reasoningLevels"];
    let declared_reasoning = [effort, Some(model)]
        .into_iter()
        .flatten()
        .flat_map(|metadata| reasoning_fields.iter().filter_map(|field| metadata.get(field)));
    declared_reasoning.filter_map(serde_json::Value::as_array).find_map(|levels| {
        let values = levels
            .iter()
            .filter_map(|level| level.as_str().or_else(|| level.get("effort").and_then(serde_json::Value::as_str)));
        crate::ai_effort::dynamic_enum_capability(
            values.filter(|value| crate::ai_effort::valid_custom_effort(value)),
            source.clone(),
        )
    })
}

fn decorate_model_capabilities(config: &AiConfig, models: &mut [AiModelInfo]) {
    for model in models {
        if matches!(config.provider, AiProvider::AnthropicCompatible) || model.effort_capability.is_none() {
            model.effort_capability = crate::ai_effort::static_effort_capability(config, &model.id);
        }
    }
}

fn parse_gemini_model_list_response(data: &serde_json::Value) -> Result<Vec<AiModelInfo>, String> {
    let items = data["models"].as_array().ok_or_else(|| "Invalid Gemini model list response".to_string())?;
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    for item in items {
        if !crate::ai_model_filter::gemini_item_is_assistant_compatible(item) {
            continue;
        }
        let Some(name) = item["name"].as_str() else {
            continue;
        };
        let id = name.trim().trim_start_matches("models/");
        if id.is_empty() || !seen.insert(id.to_string()) {
            continue;
        }
        let display_name = item["displayName"].as_str().filter(|name| !name.trim().is_empty()).map(ToString::to_string);
        models.push(AiModelInfo::new(id, display_name));
    }
    Ok(models)
}

async fn list_claude_models(client: &reqwest::Client, config: &AiConfig) -> Result<Vec<AiModelInfo>, String> {
    let endpoint = resolve_model_list_endpoint(config)?;
    let headers = claude_headers(config)?;
    let mut after_id: Option<String> = None;
    let mut seen_cursors = HashSet::new();
    let mut seen_models = HashSet::new();
    let mut models = Vec::new();

    loop {
        let mut request = client.get(&endpoint).headers(headers.clone());
        if let Some(after_id) = after_id.as_deref() {
            request = request.query(&[("after_id", after_id)]);
        }
        let res = request.send().await.map_err(|e| format_request_error("Claude model list", e))?;

        let status = res.status();
        if !status.is_success() {
            if matches!(config.provider, AiProvider::AnthropicCompatible | AiProvider::Custom)
                && matches!(status, reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::METHOD_NOT_ALLOWED)
            {
                return Err(format!(
                    "[modelDiscoveryUnsupported] The provider does not expose a model list at {endpoint}. Save the provider and enter a model ID manually."
                ));
            }
            return Err(categorized_http_error(res, "Claude model list", &sensitive_values(config)).await);
        }

        let data: serde_json::Value =
            res.json().await.map_err(|e| format_response_body_error("Claude model list", e))?;
        for model in parse_model_list_response(&data)? {
            if seen_models.insert(model.id.clone()) {
                models.push(model);
            }
        }

        if data["has_more"].as_bool() != Some(true) {
            break;
        }
        let next_cursor = data["last_id"]
            .as_str()
            .filter(|cursor| !cursor.trim().is_empty())
            .ok_or_else(|| "Claude model list response has_more=true but last_id is missing".to_string())?;
        if !seen_cursors.insert(next_cursor.to_string()) {
            return Err(format!("Claude model list returned repeated last_id cursor: {next_cursor}"));
        }
        after_id = Some(next_cursor.to_string());
    }

    Ok(models)
}

async fn list_gemini_models(client: &reqwest::Client, config: &AiConfig) -> Result<Vec<AiModelInfo>, String> {
    let endpoint = resolve_model_list_endpoint(config)?;
    let mut page_token: Option<String> = None;
    let mut seen = HashSet::new();
    let mut models = Vec::new();

    loop {
        let mut request = client
            .get(&endpoint)
            .query(&[("key", config.api_key.as_str()), ("pageSize", "1000")])
            .headers(custom_headers(config)?);
        if let Some(token) = page_token.as_deref() {
            request = request.query(&[("pageToken", token)]);
        }

        let res = request.send().await.map_err(|e| format_request_error("Gemini model list", e))?;
        let status = res.status();
        let data: serde_json::Value =
            res.json().await.map_err(|e| format_response_body_error("Gemini model list", e))?;
        if !status.is_success() {
            return Err(redacted_http_detail(
                &data,
                format!("Gemini model list API error: {status}"),
                &sensitive_values(config),
            ));
        }

        for model in parse_gemini_model_list_response(&data)? {
            if seen.insert(model.id.clone()) {
                models.push(model);
            }
        }

        page_token = data["nextPageToken"].as_str().filter(|token| !token.trim().is_empty()).map(ToString::to_string);
        if page_token.is_none() {
            break;
        }
    }

    Ok(models)
}

async fn list_openai_compatible_models(
    client: &reqwest::Client,
    config: &AiConfig,
) -> Result<Vec<AiModelInfo>, String> {
    let res = client
        .get(resolve_model_list_endpoint(config)?)
        .headers(maybe_bearer_headers(config)?)
        .send()
        .await
        .map_err(|e| format_request_error("AI model list", e))?;

    let status = res.status();
    let data: serde_json::Value = res.json().await.map_err(|e| format_response_body_error("AI model list", e))?;
    if !status.is_success() {
        return Err(redacted_http_detail(&data, format!("Model list API error: {status}"), &sensitive_values(config)));
    }

    parse_model_list_response(&data)
}

fn resolve_ollama_show_endpoint(config: &AiConfig) -> Result<String, String> {
    let mut url = reqwest::Url::parse(&resolve_model_list_endpoint(config)?)
        .map_err(|e| format!("Invalid Ollama model endpoint: {e}"))?;
    let path = url.path().trim_end_matches('/');
    let base_path =
        path.strip_suffix("/v1/models").or_else(|| path.strip_suffix("/models")).unwrap_or(path).trim_end_matches('/');
    let show_path = if base_path.is_empty() { "/api/show".to_string() } else { format!("{base_path}/api/show") };
    url.set_path(&show_path);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.to_string())
}

async fn fetch_ollama_model_details(
    client: &reqwest::Client,
    config: &AiConfig,
    show_endpoint: &str,
    model_id: &str,
) -> Result<serde_json::Value, String> {
    let response = client
        .post(show_endpoint)
        .headers(maybe_bearer_headers(config)?)
        .timeout(std::time::Duration::from_secs(5))
        .json(&json!({ "model": model_id }))
        .send()
        .await
        .map_err(|error| format_request_error(&format!("Ollama model capability ({model_id})"), error))?;
    let status = response.status();
    let data: serde_json::Value = response
        .json()
        .await
        .map_err(|error| format_response_body_error(&format!("Ollama model capability ({model_id})"), error))?;
    if !status.is_success() {
        return Err(redacted_http_detail(
            &data,
            format!("Ollama model capability API error: {status}"),
            &sensitive_values(config),
        ));
    }
    Ok(data)
}

async fn ollama_model_completion_support(
    client: &reqwest::Client,
    config: &AiConfig,
    show_endpoint: &str,
    model_id: &str,
) -> Result<Option<bool>, String> {
    let data = fetch_ollama_model_details(client, config, show_endpoint, model_id).await?;
    Ok(crate::ai_model_filter::ollama_completion_capability(&data))
}

pub async fn ollama_selected_model_tool_support(config: &AiConfig) -> Result<Option<bool>, String> {
    let model_id = config.model.trim();
    if model_id.is_empty() {
        return Err("Model is required".to_string());
    }
    let client = build_ai_http_client(config, 5)?;
    let show_endpoint = resolve_ollama_show_endpoint(config)?;
    let data = fetch_ollama_model_details(&client, config, &show_endpoint, model_id).await?;
    Ok(crate::ai_model_filter::ollama_tool_capability(&data))
}

async fn retain_ollama_completion_models(
    client: &reqwest::Client,
    config: &AiConfig,
    models: Vec<AiModelInfo>,
) -> Vec<AiModelInfo> {
    const CAPABILITY_CONCURRENCY: usize = 8;

    let Ok(show_endpoint) = resolve_ollama_show_endpoint(config) else {
        return models;
    };
    let mut checked = futures::stream::iter(models.into_iter().enumerate().map(|(index, model)| {
        let show_endpoint = show_endpoint.clone();
        async move {
            let support = ollama_model_completion_support(client, config, &show_endpoint, &model.id).await;
            (index, model, support)
        }
    }))
    .buffer_unordered(CAPABILITY_CONCURRENCY)
    .collect::<Vec<_>>()
    .await;
    checked.sort_by_key(|(index, _, _)| *index);
    checked
        .into_iter()
        .filter_map(|(_, model, support)| match support {
            Ok(Some(false)) => None,
            Ok(Some(true) | None) => Some(model),
            Err(error) => {
                log::debug!("[ai][models] {error}; preserving model {}", model.id);
                Some(model)
            }
        })
        .collect()
}

pub async fn list_models_core(config: &AiConfig) -> Result<Vec<AiModelInfo>, String> {
    let mut models = match config.provider {
        AiProvider::CodexCli => crate::ai_codex_cli::list_codex_models(config).await?,
        AiProvider::ClaudeCodeCli => crate::ai_claude_code_cli::list_claude_code_models(config).await?,
        AiProvider::PiAgentCli => crate::ai_pi_agent_cli::list_pi_agent_models(config).await?,
        AiProvider::OpenCodeCli => crate::ai_opencode_cli::list_opencode_models(config).await?,
        AiProvider::CursorCli => crate::ai_cursor_cli::list_cursor_models(config).await?,
        AiProvider::GrokCli => crate::ai_grok_cli::list_grok_models(config).await?,
        AiProvider::CodeBuddyCli => crate::ai_codebuddy_cli::list_codebuddy_models(config).await?,
        AiProvider::QoderCli => crate::ai_qoder_cli::list_qoder_models(config).await?,
        _ => {
            validate_model_list_config(config)?;
            let client = build_ai_http_client(config, 30)?;
            match config.provider {
                AiProvider::Claude | AiProvider::AnthropicCompatible => list_claude_models(&client, config).await?,
                AiProvider::Gemini => list_gemini_models(&client, config).await?,
                AiProvider::Ollama => {
                    let models = list_openai_compatible_models(&client, config).await?;
                    retain_ollama_completion_models(&client, config, models).await
                }
                AiProvider::Openai
                | AiProvider::Deepseek
                | AiProvider::Kimi
                | AiProvider::Qwen
                | AiProvider::Zhipu
                | AiProvider::MiniMax
                | AiProvider::OpenaiCompatible => list_openai_compatible_models(&client, config).await?,
                AiProvider::Custom => {
                    if uses_anthropic_messages_api(config) {
                        list_claude_models(&client, config).await?
                    } else {
                        list_openai_compatible_models(&client, config).await?
                    }
                }
                AiProvider::CodexCli
                | AiProvider::ClaudeCodeCli
                | AiProvider::PiAgentCli
                | AiProvider::OpenCodeCli
                | AiProvider::CursorCli
                | AiProvider::GrokCli
                | AiProvider::CodeBuddyCli
                | AiProvider::QoderCli => {
                    unreachable!()
                }
            }
        }
    };
    crate::ai_model_filter::retain_known_assistant_models(&config.provider, &mut models);
    decorate_model_capabilities(config, &mut models);
    Ok(models)
}

pub async fn resolve_model_effort_core(config: &AiConfig, model_id: &str) -> Result<AiEffortCapability, String> {
    let model_id = model_id.trim();
    if model_id.is_empty() {
        return Err("Model is required".to_string());
    }

    if matches!(config.provider, AiProvider::PiAgentCli) {
        return crate::ai_pi_agent_cli::resolve_pi_agent_model_effort(config, model_id).await;
    }

    if matches!(config.provider, AiProvider::OpenCodeCli) {
        return crate::ai_opencode_cli::resolve_opencode_model_effort(config, model_id).await;
    }

    if matches!(config.provider, AiProvider::CodeBuddyCli) {
        return crate::ai_codebuddy_cli::resolve_codebuddy_model_effort(config, model_id).await;
    }

    if matches!(config.provider, AiProvider::QoderCli) {
        return crate::ai_qoder_cli::resolve_qoder_model_effort(config, model_id).await;
    }

    if matches!(config.provider, AiProvider::CursorCli) {
        return Ok(AiEffortCapability::Unsupported);
    }

    if matches!(config.provider, AiProvider::CodexCli | AiProvider::ClaudeCodeCli | AiProvider::GrokCli) {
        let models = list_models_core(config).await?;
        return Ok(models
            .into_iter()
            .find(|model| model.id == model_id)
            .and_then(|model| model.effort_capability)
            .unwrap_or(AiEffortCapability::Unsupported));
    }

    if supports_openai_compatible_effort_levels(config) {
        let capability = list_models_core(config)
            .await
            .ok()
            .and_then(|models| models.into_iter().find(|model| model.id == model_id))
            .and_then(|model| model.effort_capability);
        if let Some(capability) = capability {
            return Ok(capability);
        }
    }

    if matches!(config.provider, AiProvider::Claude) {
        let client = build_ai_http_client(config, 30)?;
        let mut url = reqwest::Url::parse(&resolve_model_list_endpoint(config)?)
            .map_err(|e| format!("Invalid Claude model endpoint: {e}"))?;
        url.path_segments_mut().map_err(|_| "Invalid Claude model endpoint".to_string())?.push(model_id);
        let response = client
            .get(url)
            .headers(claude_headers(config)?)
            .send()
            .await
            .map_err(|e| format_request_error("Claude model capability", e))?;
        let status = response.status();
        let data: serde_json::Value =
            response.json().await.map_err(|e| format_response_body_error("Claude model capability", e))?;
        if !status.is_success() {
            return Err(redacted_http_detail(
                &data,
                format!("Claude model capability API error: {status}"),
                &sensitive_values(config),
            ));
        }
        if let Some(capability) = parse_dynamic_effort_capability(&data, AiCapabilitySource::ProviderApi) {
            return Ok(capability);
        }
    }

    Ok(crate::ai_effort::static_effort_capability(config, model_id).unwrap_or(AiEffortCapability::Unsupported))
}

// ---------------------------------------------------------------------------
// Non-streaming calls
// ---------------------------------------------------------------------------

pub async fn call_claude(client: &reqwest::Client, request: AiCompletionRequest) -> Result<String, String> {
    let mut body = json!({
        "model": claude_http_model(&request.config.model),
        "max_tokens": output_token_limit(request.max_tokens, &request.config, 2048),
        "system": claude_system_prompt(&request.system_prompt),
        "messages": claude_messages(&request.messages),
    });
    crate::ai_effort::apply_runtime_effort(&mut body, &request.config);

    let res = client
        .post(resolve_endpoint(&request.config))
        .headers(claude_headers(&request.config)?)
        .json(&body)
        .send()
        .await
        .map_err(|e| format_request_error("Claude", e))?;

    let status = res.status();
    let data: serde_json::Value = res.json().await.map_err(|e| format_response_body_error("Claude", e))?;
    if !status.is_success() {
        return Err(redacted_http_detail(
            &data,
            format!("Claude API error: {status}"),
            &sensitive_values(&request.config),
        ));
    }

    Ok(data["content"]
        .as_array()
        .and_then(|items| items.iter().find_map(|item| item["text"].as_str()))
        .unwrap_or_default()
        .to_string())
}

fn apply_minimax_tool_reasoning(item: &mut serde_json::Value, tool_calls: &[ToolCallRef]) {
    if let Some(details) = tool_calls
        .iter()
        .filter_map(|call| call.provider_payload.as_ref())
        .find_map(|payload| payload.get(MINIMAX_REASONING_DETAILS_PAYLOAD_KEY).filter(|details| details.is_array()))
    {
        item["reasoning_details"] = details.clone();
        return;
    }
    if let Some(content) = tool_calls.iter().filter_map(|call| call.provider_payload.as_ref()).find_map(|payload| {
        payload
            .get(MINIMAX_REASONING_CONTENT_PAYLOAD_KEY)
            .and_then(|text| text.as_str())
            .filter(|text| !text.is_empty())
    }) {
        item["reasoning_content"] = json!(content);
    }
}

fn build_openai_chat_messages(
    config: &AiConfig,
    system_prompt: &str,
    messages: &[AiMessage],
) -> Vec<serde_json::Value> {
    let agens_endpoint = is_agens_endpoint(config);
    let mut output = vec![json!({ "role": "system", "content": system_prompt })];
    output.extend(messages.iter().map(|message| {
        let content = if agens_endpoint && message.role == "assistant" && !message.tool_calls.is_empty() {
            // The canonical Chat Completions representation uses null content
            // for an assistant turn that only contains tool calls.
            serde_json::Value::Null
        } else {
            openai_message_content(message)
        };
        let mut item = json!({ "role": message.role, "content": content });
        if message.role == "tool" {
            if let Some(tool_call_id) = message.tool_call_id.as_ref() {
                item["tool_call_id"] = json!(tool_call_id);
            }
        } else if message.role == "assistant" && !message.tool_calls.is_empty() {
            item["tool_calls"] = json!(message
                .tool_calls
                .iter()
                .map(|tool_call| {
                    json!({
                        "id": tool_call.id,
                        "type": "function",
                        "function": {
                            "name": tool_call.name,
                            "arguments": tool_call.arguments.to_string(),
                        }
                    })
                })
                .collect::<Vec<_>>());
            if matches!(config.provider, AiProvider::MiniMax) {
                apply_minimax_tool_reasoning(&mut item, &message.tool_calls);
            }
        }
        item
    }));
    output
}

pub async fn call_openai_compatible(client: &reqwest::Client, request: AiCompletionRequest) -> Result<String, String> {
    let headers = maybe_bearer_headers(&request.config)?;

    let messages = build_openai_chat_messages(&request.config, &request.system_prompt, &request.messages);

    let mut body_obj = json!({
        "model": request.config.model,
        "messages": messages,
    });
    decorate_chat_completion_body(&mut body_obj, &request.config, request.max_tokens);

    let res = send_chat_completion(
        client,
        &resolve_endpoint(&request.config),
        &headers,
        body_obj,
        &sensitive_values(&request.config),
    )
    .await?;
    let data: serde_json::Value = res.json().await.map_err(|e| format_response_body_error("AI", e))?;

    Ok(openai_response_text(&data))
}

pub async fn call_responses_api(client: &reqwest::Client, request: AiCompletionRequest) -> Result<String, String> {
    let headers = maybe_bearer_headers(&request.config)?;

    let mut body = json!({
        "model": request.config.model,
        "input": build_responses_input(&request.system_prompt, &request.messages),
        "max_output_tokens": responses_max_output_tokens(request.max_tokens, &request.config),
    });
    crate::ai_effort::apply_runtime_effort(&mut body, &request.config);
    apply_prompt_cache_key(&mut body, &request);

    let res = client
        .post(resolve_endpoint(&request.config))
        .headers(headers)
        .json(&body)
        .send()
        .await
        .map_err(|e| format_request_error("AI", e))?;

    let status = res.status();
    let data: serde_json::Value = res.json().await.map_err(|e| format_response_body_error("AI", e))?;
    if !status.is_success() {
        return Err(redacted_http_detail(&data, format!("API error: {status}"), &sensitive_values(&request.config)));
    }

    Ok(responses_text(&data))
}

pub async fn call_gemini(client: &reqwest::Client, request: AiCompletionRequest) -> Result<String, String> {
    let contents = build_gemini_contents(&request.messages);

    let mut body = json!({
        "systemInstruction": {
            "parts": [{ "text": request.system_prompt }],
        },
        "contents": contents,
        "generationConfig": {
            "maxOutputTokens": output_token_limit(request.max_tokens, &request.config, 2048),
        },
    });
    crate::ai_effort::apply_runtime_effort(&mut body, &request.config);

    let res = client
        .post(resolve_endpoint(&request.config))
        .query(&[("key", normalized_api_key(&request.config))])
        .header(CONTENT_TYPE, "application/json")
        .headers(custom_headers(&request.config)?)
        .json(&body)
        .send()
        .await
        .map_err(|e| format_request_error("Gemini", e))?;

    let status = res.status();
    let data: serde_json::Value = res.json().await.map_err(|e| format_response_body_error("Gemini", e))?;
    if !status.is_success() {
        return Err(redacted_http_detail(
            &data,
            format!("Gemini API error: {status}"),
            &sensitive_values(&request.config),
        ));
    }

    Ok(gemini_text(&data))
}

// ---------------------------------------------------------------------------
// High-level: test_connection_core / complete
// ---------------------------------------------------------------------------

/// Read the SSE byte stream until the first content-bearing chunk arrives,
/// then return its latency and the delta text.  Used by `test_connection_core`
/// to mirror CC-Switch's streaming probe approach.
#[derive(Default)]
struct StreamProbeDiagnostics {
    bytes_received: usize,
    data_events: usize,
    json_events: usize,
    gemini_finish_reasons: Vec<String>,
    gemini_block_reasons: Vec<String>,
    gemini_safety_ratings: Vec<String>,
    gemini_prompt_tokens: Option<u64>,
    gemini_candidate_tokens: Option<u64>,
    gemini_thought_tokens: Option<u64>,
    gemini_total_tokens: Option<u64>,
}

impl StreamProbeDiagnostics {
    fn observe_gemini(&mut self, event: &serde_json::Value) {
        if let Some(reason) = event.pointer("/promptFeedback/blockReason").and_then(serde_json::Value::as_str) {
            push_unique(&mut self.gemini_block_reasons, reason);
        }
        if let Some(message) = event.pointer("/promptFeedback/blockReasonMessage").and_then(serde_json::Value::as_str) {
            push_unique(&mut self.gemini_block_reasons, message);
        }
        collect_gemini_safety_ratings(
            event.pointer("/promptFeedback/safetyRatings").and_then(serde_json::Value::as_array).map(Vec::as_slice),
            &mut self.gemini_safety_ratings,
        );

        if let Some(candidates) = event.get("candidates").and_then(serde_json::Value::as_array) {
            for candidate in candidates {
                if let Some(reason) = candidate.get("finishReason").and_then(serde_json::Value::as_str) {
                    push_unique(&mut self.gemini_finish_reasons, reason);
                }
                collect_gemini_safety_ratings(
                    candidate.get("safetyRatings").and_then(serde_json::Value::as_array).map(Vec::as_slice),
                    &mut self.gemini_safety_ratings,
                );
            }
        }

        if let Some(usage) = event.get("usageMetadata") {
            update_token_count(&mut self.gemini_prompt_tokens, usage.get("promptTokenCount"));
            update_token_count(&mut self.gemini_candidate_tokens, usage.get("candidatesTokenCount"));
            update_token_count(&mut self.gemini_thought_tokens, usage.get("thoughtsTokenCount"));
            update_token_count(&mut self.gemini_total_tokens, usage.get("totalTokenCount"));
        }
    }

    fn usage_summary(&self) -> String {
        let mut values = Vec::new();
        if let Some(tokens) = self.gemini_prompt_tokens {
            values.push(format!("prompt={tokens}"));
        }
        if let Some(tokens) = self.gemini_candidate_tokens {
            values.push(format!("candidates={tokens}"));
        }
        if let Some(tokens) = self.gemini_thought_tokens {
            values.push(format!("thoughts={tokens}"));
        }
        if let Some(tokens) = self.gemini_total_tokens {
            values.push(format!("total={tokens}"));
        }
        if values.is_empty() {
            String::new()
        } else {
            format!(", tokenUsage={}", values.join("/"))
        }
    }

    fn empty_stream_error(&self, is_gemini: bool) -> String {
        if self.bytes_received == 0 {
            return "AI stream response body was empty after HTTP success; the endpoint or proxy may have closed the response".to_string();
        }
        if self.data_events == 0 {
            return format!(
                "AI stream returned {} bytes but no SSE data events; verify the endpoint and proxy streaming support",
                self.bytes_received
            );
        }
        if !is_gemini {
            return format!(
                "AI stream ended without text after {} data event(s) and {} JSON event(s)",
                self.data_events, self.json_events
            );
        }

        let usage = self.usage_summary();
        if !self.gemini_block_reasons.is_empty() {
            let safety = self.safety_summary();
            return format!(
                "Gemini returned no text because the prompt was blocked (blockReason={}{}{safety})",
                self.gemini_block_reasons.join(", "),
                usage
            );
        }

        if self.gemini_finish_reasons.iter().any(|reason| reason.eq_ignore_ascii_case("MAX_TOKENS")) {
            return format!(
                "Gemini returned no text (finishReason=MAX_TOKENS{usage}). The connection-test output limit may have been consumed by thinking tokens; retry with thinking disabled or another model"
            );
        }

        let safety_finish = self.gemini_finish_reasons.iter().any(|reason| {
            matches!(
                reason.to_ascii_uppercase().as_str(),
                "SAFETY" | "RECITATION" | "PROHIBITED_CONTENT" | "SPII" | "IMAGE_SAFETY"
            )
        });
        if safety_finish {
            return format!(
                "Gemini returned no text because the response was blocked by a safety filter (finishReason={}{}{safety})",
                self.gemini_finish_reasons.join(", "),
                usage,
                safety = self.safety_summary(),
            );
        }

        if !self.gemini_finish_reasons.is_empty() {
            return format!(
                "Gemini returned no text (finishReason={}{}{}); check the model response policy and proxy behavior",
                self.gemini_finish_reasons.join(", "),
                usage,
                self.safety_summary(),
            );
        }

        if self.gemini_thought_tokens.unwrap_or_default() > 0 {
            return format!(
                "Gemini returned thinking metadata but no visible text ({usage_without_comma}); the output limit may have been consumed by thinking",
                usage_without_comma = usage.trim_start_matches(", "),
            );
        }

        format!(
            "Gemini stream returned {} data event(s) but no text{usage}; the model returned only metadata or the proxy altered the stream",
            self.data_events
        )
    }

    fn safety_summary(&self) -> String {
        if self.gemini_safety_ratings.is_empty() {
            String::new()
        } else {
            format!(", safetyRatings={}", self.gemini_safety_ratings.join("/"))
        }
    }
}

fn push_unique(values: &mut Vec<String>, value: &str) {
    let value = value.trim();
    if !value.is_empty() && !values.iter().any(|existing| existing == value) {
        values.push(value.to_string());
    }
}

fn update_token_count(target: &mut Option<u64>, value: Option<&serde_json::Value>) {
    if let Some(value) = value.and_then(serde_json::Value::as_u64) {
        *target = Some(value);
    }
}

fn collect_gemini_safety_ratings(ratings: Option<&[serde_json::Value]>, output: &mut Vec<String>) {
    let Some(ratings) = ratings else { return };
    for rating in ratings {
        let category = rating.get("category").and_then(serde_json::Value::as_str).unwrap_or("UNKNOWN");
        let probability = rating.get("probability").and_then(serde_json::Value::as_str).unwrap_or("UNKNOWN");
        let blocked = rating.get("blocked").and_then(serde_json::Value::as_bool).unwrap_or(false);
        if blocked || !probability.eq_ignore_ascii_case("NEGLIGIBLE") {
            let summary =
                if blocked { format!("{category}:{probability}:blocked") } else { format!("{category}:{probability}") };
            push_unique(output, &summary);
        }
    }
}

fn probe_stream_payload(
    data: &str,
    event_name: Option<&str>,
    is_claude: bool,
    is_gemini: bool,
    is_minimax: bool,
    minimax_state: &mut MiniMaxStreamState,
    diagnostics: &mut StreamProbeDiagnostics,
    secrets: &[String],
) -> Result<Option<String>, String> {
    diagnostics.data_events += 1;
    if data == "[DONE]" {
        return Ok(None);
    }

    let parsed: serde_json::Value = serde_json::from_str(data).map_err(|e| {
        let payload = truncate_diagnostic(&redact_secrets(data, secrets), 240);
        format!("AI stream JSON parse error: {e}; payload={payload}")
    })?;
    diagnostics.json_events += 1;
    if is_claude {
        if let Some(error) = anthropic_stream_error(event_name, &parsed, secrets) {
            return Err(error);
        }
    }
    if is_gemini {
        diagnostics.observe_gemini(&parsed);
    }

    let delta = if is_minimax {
        let delta = minimax_state.process(&parsed);
        delta.text.or(delta.reasoning)
    } else if is_claude {
        claude_stream_text(&parsed).or_else(|| parsed["delta"]["thinking"].as_str()).map(ToString::to_string)
    } else if is_gemini {
        let text = gemini_text(&parsed);
        (!text.is_empty()).then_some(text)
    } else {
        openai_stream_text(&parsed).or_else(|| openai_stream_reasoning(&parsed).map(ToString::to_string)).or_else(
            || {
                let text = responses_text(&parsed);
                (!text.is_empty()).then_some(text)
            },
        )
    };
    Ok(delta.filter(|text| !text.trim().is_empty()))
}

fn truncate_diagnostic(value: &str, max_chars: usize) -> String {
    let mut chars = value.chars();
    let truncated = chars.by_ref().take(max_chars).collect::<String>();
    if chars.next().is_some() {
        format!("{truncated}...")
    } else {
        truncated
    }
}

/// Collects every credential-bearing value that must never appear in a
/// diagnostic string.
///
/// `api_key` covers the primary token — including short development keys. For
/// custom headers, credential-shaped names are always collected; an
/// `Authorization` header additionally contributes the bare credentials after
/// its scheme because proxies often echo that token without `Bearer`/`Basic`.
/// Other custom header values retain the [`MIN_SECRET_CHARS`] guard so ordinary
/// diagnostics are not mangled by short values such as a version marker.
pub fn sensitive_values(config: &AiConfig) -> Vec<String> {
    let mut secrets: Vec<String> = Vec::new();
    push_secret(&mut secrets, normalized_api_key(config), true);
    for (name, value) in &config.custom_headers {
        let credential_header = is_credential_header(name);
        push_secret(&mut secrets, value, credential_header);
        if name.trim().eq_ignore_ascii_case("authorization") {
            if let Some((_, credentials)) = value.trim().split_once(|character: char| character.is_ascii_whitespace()) {
                push_secret(&mut secrets, credentials, true);
            }
        }
    }
    secrets
}

/// Whether a custom header name conventionally carries a credential rather
/// than ordinary request metadata. DBX lets users override `Authorization`, so
/// these values must be redacted even when a development gateway uses a short
/// token.
fn is_credential_header(name: &str) -> bool {
    name.trim().split(|character: char| !character.is_ascii_alphanumeric()).any(|part| {
        part.eq_ignore_ascii_case("authorization")
            || part.eq_ignore_ascii_case("auth")
            || part.eq_ignore_ascii_case("token")
            || part.eq_ignore_ascii_case("secret")
            || part.eq_ignore_ascii_case("credential")
            || part.eq_ignore_ascii_case("key")
    })
}

fn push_secret(secrets: &mut Vec<String>, value: &str, allow_short: bool) {
    let value = value.trim();
    if !value.is_empty()
        && (allow_short || value.chars().count() >= MIN_SECRET_CHARS)
        && !secrets.iter().any(|existing| existing == value)
    {
        secrets.push(value.to_string());
    }
}

/// Removes credential values from a free-form diagnostic string.
///
/// Every sensitive value becomes `***`, and any URL embedded in the text has its
/// user-info, query string, and fragment stripped by [`redact_url_query`], so a
/// body that echoes `?key=…` cannot leak either. This is the single gate every
/// provider error string must pass through before it reaches the UI, a log
/// target, or a shared report; callers truncate the result as needed.
pub fn redact_secrets(value: &str, secrets: &[String]) -> String {
    let mut redacted = value.to_string();
    for secret in secrets {
        if redacted.contains(secret.as_str()) {
            redacted = redacted.replace(secret.as_str(), "***");
        }
    }
    redact_url_query(&redacted)
}

/// Renders the error detail of an already-parsed response body.
///
/// Non-streaming callers parse the body before checking the status, so they
/// cannot reuse [`categorized_http_error`]; this applies the same two guards —
/// credential scrubbing and a length bound — to keep them from becoming the
/// leak the streaming path used to be.
fn redacted_http_detail(data: &serde_json::Value, fallback: String, secrets: &[String]) -> String {
    let detail = extract_error(data).unwrap_or(fallback);
    truncate_diagnostic(&redact_secrets(&detail, secrets), MAX_ERROR_DETAIL_CHARS)
}

async fn categorized_http_error(response: reqwest::Response, provider: &str, secrets: &[String]) -> String {
    let status = response.status();
    let headers = response.headers().clone();
    let body = response.text().await.unwrap_or_default();
    let detail = serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|data| extract_error(&data).or_else(|| Some(data.to_string())))
        .unwrap_or_else(|| {
            if body.trim().is_empty() {
                "empty response body".to_string()
            } else {
                body.trim().to_string()
            }
        });
    // A proxy may echo the request (including its credentials) into the body,
    // so every error detail is scrubbed before it can reach a log or the UI.
    let detail = truncate_diagnostic(&redact_secrets(&detail, secrets), MAX_ERROR_DETAIL_CHARS);
    let diagnostic = format!("HTTP {}: {detail}", status.as_u16());
    maybe_tag_retry_after(&headers, format!("[{}] {provider} API error ({diagnostic})", classify_error(&diagnostic)))
}

/// Retry category for a transport-level request failure.
///
/// A request that never produced an HTTP status is either a timeout or a
/// connection/DNS/TLS problem; both are transient by nature.
fn transport_error_category(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "timeout"
    } else {
        "network"
    }
}

/// Renders the root cause of a transport-level request failure.
///
/// `reqwest::Error`'s `Display` only prints the failing phase plus the URL, so
/// the actionable cause (DNS lookup, TCP connect, TLS handshake, reset
/// connection) is only reachable through the error source chain. Dropping it
/// made every transport failure look identical and impossible to classify or
/// report upstream (#8658).
fn transport_error_cause(error: reqwest::Error) -> String {
    // Read the chain first: walking it borrows `error`, while the URL redaction
    // below consumes it (`reqwest::Error::without_url` takes `self`).
    let mut causes: Vec<String> = Vec::new();
    {
        let mut source = std::error::Error::source(&error);
        while let Some(cause) = source {
            let text = cause.to_string();
            let text = text.trim();
            if !text.is_empty() {
                causes.push(text.to_string());
            }
            if causes.len() >= MAX_TRANSPORT_ERROR_CAUSES.saturating_sub(1) {
                break;
            }
            source = cause.source();
        }
    }

    let mut parts = vec![error.without_url().to_string()];
    for cause in causes {
        if !parts.iter().any(|part| part.contains(&cause)) {
            parts.push(cause);
        }
    }
    truncate_diagnostic(&redact_url_query(&parts.join(" -> ")), MAX_TRANSPORT_ERROR_CHARS)
}

/// Builds the transport-failure string carried through the AI pipeline.
///
/// The `[category]` prefix keeps the failure classifiable by [`classify_error`]
/// — so transient transport failures are retried (see [`is_retryable_error`])
/// and the UI can show a localized summary — while the appended source chain
/// makes the failure diagnosable.
fn format_transport_error(label: &str, phase: &str, error: reqwest::Error) -> String {
    let category = transport_error_category(&error);
    let cause = transport_error_cause(error);
    format!("[{category}] {label} {phase}: {cause}")
}

/// A failure of the initial HTTP request (`send`): the response never arrived.
fn format_request_error(label: &str, error: reqwest::Error) -> String {
    format_transport_error(label, "request failed", error)
}

/// A failure that happened *after* the response headers arrived, while the body
/// was being read or decoded (`json` / `chunk` / `text`). The request itself
/// succeeded, so reporting it as a request failure would misreport what happened.
fn format_response_body_error(label: &str, error: reqwest::Error) -> String {
    format_transport_error(label, "response body failed", error)
}

/// Strips credentials from every URL embedded in a diagnostic.
///
/// Providers pass credentials as URL user-info (`https://user:password@host`) or
/// as query parameters (`?key=`), and transport errors can echo the request URL,
/// so nothing credential-bearing may reach the UI, the debug log, or a shared
/// report. Only the URL spans are rewritten: the surrounding free text — which
/// may itself contain `?`, `#`, or `@` — is preserved verbatim, and no URL is
/// re-serialized, so hosts, ports, and paths keep their original spelling.
fn redact_url_query(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(offset) = url_start_offset(rest) {
        let (head, tail) = rest.split_at(offset);
        output.push_str(head);
        let end = url_token_end(tail);
        let (url, remainder) = tail.split_at(end);
        push_redacted_url(&mut output, url);
        rest = remainder;
    }
    output.push_str(rest);
    output
}

/// Byte offset of the first `http://` or `https://` occurrence in `value`.
///
/// URL schemes are case-insensitive (RFC 3986 §3.1), so `HTTPS://` has to be found
/// as well — otherwise a credentialed URL slips past [`redact_url_query`]. The
/// search runs on an ASCII-lowercased copy: only `A`–`Z` are rewritten and each
/// stays one byte, so the offsets stay valid for the original string while the
/// emitted text keeps its original scheme spelling.
fn url_start_offset(value: &str) -> Option<usize> {
    let lowered = value.to_ascii_lowercase();
    match (lowered.find("http://"), lowered.find("https://")) {
        (Some(http), Some(https)) => Some(http.min(https)),
        (Some(offset), None) | (None, Some(offset)) => Some(offset),
        (None, None) => None,
    }
}

/// Byte offset just past the URL token starting at `value[0]`.
///
/// A URL ends at the first character that cannot appear in one — whitespace or
/// one of `"`, `'`, `)`, `,`, `;`, `>` — which is what lets a URL sit inside prose
/// such as `error for url (https://…)` without swallowing the closing bracket.
fn url_token_end(value: &str) -> usize {
    value
        .char_indices()
        .find(|(_, character)| character.is_whitespace() || matches!(character, '"' | '\'' | ')' | ',' | ';' | '>'))
        .map_or_else(|| value.len(), |(index, _)| index)
}

/// Appends `url` with its user-info, query string, and fragment removed.
fn push_redacted_url(output: &mut String, url: &str) {
    // The authority is everything between `://` and the first `/`, `?`, or `#`.
    // Only inside it does `@` separate credentials from the host, so scanning
    // the authority first keeps a legitimate `@` in a path untouched.
    let authority_start = url.find("://").map_or(0, |index| index + 3);
    let authority_end =
        url[authority_start..].find(['/', '?', '#']).map_or_else(|| url.len(), |offset| authority_start + offset);
    let authority = &url[authority_start..authority_end];
    let host = authority.rsplit_once('@').map_or(authority, |(_, host)| host);
    let tail_end = url[authority_end..].find(['?', '#']).map_or_else(|| url.len(), |offset| authority_end + offset);

    output.push_str(&url[..authority_start]);
    output.push_str(host);
    output.push_str(&url[authority_end..tail_end]);
}

/// Extract an error string from a non-2xx streaming response, preserving any
/// `Retry-After` header so the retry helpers can honour server-requested delays.
///
/// Mirrors [`categorized_http_error`]: always embeds `HTTP <status>` in the
/// diagnostic so that [`classify_error`] works correctly on empty-body or
/// non-JSON responses (e.g. a bare 429 from a proxy).
async fn stream_error(response: reqwest::Response, fallback: &str, secrets: &[String]) -> String {
    let status = response.status();
    let headers = response.headers().clone();
    // Read the body as text first so we still have it when JSON parsing fails.
    let body_text = response.text().await.unwrap_or_default();
    let detail = serde_json::from_str::<serde_json::Value>(&body_text)
        .ok()
        .and_then(|data| extract_error(&data))
        .unwrap_or_else(|| {
            let trimmed = body_text.trim();
            if trimmed.is_empty() {
                "empty response body".to_string()
            } else {
                trimmed.to_string()
            }
        });
    // Mirrors `categorized_http_error`: the streaming path must not become a
    // side door for the same body, since this string is persisted by the retry
    // and agent-loop log lines.
    let detail = truncate_diagnostic(&redact_secrets(&detail, secrets), MAX_ERROR_DETAIL_CHARS);
    let diagnostic = format!("HTTP {}: {detail}", status.as_u16());
    maybe_tag_retry_after(&headers, format!("[{}] {fallback} API error ({diagnostic})", classify_error(&diagnostic)))
}

async fn measure_first_stream_chunk(
    mut byte_stream: impl futures::Stream<Item = Result<bytes::Bytes, reqwest::Error>> + Unpin,
    start: std::time::Instant,
    is_claude: bool,
    is_gemini: bool,
    is_minimax: bool,
    secrets: &[String],
) -> Result<(u64, String), String> {
    let mut buf = Vec::new();
    let mut diagnostics = StreamProbeDiagnostics::default();
    let mut event_name: Option<String> = None;
    let mut minimax_state = MiniMaxStreamState::default();
    while let Some(chunk) = byte_stream.next().await {
        let chunk = chunk.map_err(|e| {
            format_response_body_error(
                if is_claude {
                    "Claude"
                } else if is_gemini {
                    "Gemini"
                } else {
                    "AI"
                },
                e,
            )
        })?;
        diagnostics.bytes_received += chunk.len();
        buf.extend_from_slice(&chunk);

        while let Some(line) = drain_next_stream_line(&mut buf)? {
            if line.trim().is_empty() {
                event_name = None;
                continue;
            }
            if let Some(name) = stream_event_name(&line) {
                event_name = Some(name.to_string());
                continue;
            }
            let Some(data) = stream_data_payload(&line) else { continue };
            if data == "[DONE]" {
                diagnostics.data_events += 1;
                return Err(diagnostics.empty_stream_error(is_gemini));
            }
            if let Some(text) = probe_stream_payload(
                data,
                event_name.as_deref(),
                is_claude,
                is_gemini,
                is_minimax,
                &mut minimax_state,
                &mut diagnostics,
                secrets,
            )? {
                let latency = start.elapsed().as_millis() as u64;
                return Ok((latency, text));
            }
        }
    }

    if !buf.is_empty() {
        let line = String::from_utf8(buf).map_err(|e| format!("AI stream returned invalid UTF-8: {e}"))?;
        if let Some(data) = stream_data_payload(&line) {
            if let Some(text) = probe_stream_payload(
                data,
                event_name.as_deref(),
                is_claude,
                is_gemini,
                is_minimax,
                &mut minimax_state,
                &mut diagnostics,
                secrets,
            )? {
                let latency = start.elapsed().as_millis() as u64;
                return Ok((latency, text));
            }
        }
    }

    Err(diagnostics.empty_stream_error(is_gemini))
}

const TEST_PROMPT: &str = "Who are you?";

/// Fallback system prompt for the Anthropic (Claude) API.
///
/// Anthropic rejects requests whose `system` field is an empty string with
/// `system: text content blocks must be non-empty`. When the caller has no
/// system prompt we send this minimal placeholder so the request stays valid.
const CLAUDE_DEFAULT_SYSTEM: &str = "You are a helpful assistant.";

/// Returns a non-empty system prompt for Claude requests, substituting a
/// default when the provided prompt is empty or whitespace-only.
fn claude_system_prompt(system_prompt: &str) -> &str {
    if system_prompt.trim().is_empty() {
        CLAUDE_DEFAULT_SYSTEM
    } else {
        system_prompt
    }
}

/// Probes a CLI-backed provider through the sibling module that owns it.
///
/// Returns `None` for HTTP providers, which use the shared probe in
/// [`test_connection_core`]. Extracted to keep that function within the
/// repository's function-length limit.
async fn test_cli_provider_connection(config: &AiConfig) -> Option<Result<AiTestConnectionResult, String>> {
    match config.provider {
        AiProvider::CodexCli => Some(crate::ai_codex_cli::test_codex_connection(config).await),
        AiProvider::ClaudeCodeCli => Some(crate::ai_claude_code_cli::test_claude_code_connection(config).await),
        AiProvider::PiAgentCli => Some(crate::ai_pi_agent_cli::test_pi_agent_connection(config).await),
        AiProvider::OpenCodeCli => Some(crate::ai_opencode_cli::test_opencode_connection(config).await),
        AiProvider::CursorCli => Some(crate::ai_cursor_cli::test_cursor_connection(config).await),
        AiProvider::GrokCli => Some(crate::ai_grok_cli::test_grok_connection(config).await),
        AiProvider::CodeBuddyCli => Some(crate::ai_codebuddy_cli::test_codebuddy_connection(config).await),
        AiProvider::QoderCli => Some(crate::ai_qoder_cli::test_qoder_connection(config).await),
        _ => None,
    }
}

/// Fills in a model via provider discovery when the user left the field empty.
///
/// Extracted from [`test_connection_core`] to keep that function within the
/// repository's function-length limit.
async fn resolve_test_connection_model(config: &mut AiConfig) -> Result<(), String> {
    if !config.model.trim().is_empty() {
        return Ok(());
    }
    let model = list_models_core(config)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| {
            "[modelDiscoveryUnsupported] Model discovery returned no models. Save the provider and enter a model ID manually."
                .to_string()
        })?;
    config.model = model.id;
    Ok(())
}

pub async fn test_connection_core(config: &AiConfig) -> Result<AiTestConnectionResult, String> {
    if let Some(result) = test_cli_provider_connection(config).await {
        return result;
    }

    let mut resolved_config = config.clone();
    resolve_test_connection_model(&mut resolved_config).await?;
    let config = &resolved_config;
    validate_config(config)?;

    let client = build_ai_http_client(config, 15)?;
    let model = config.model.clone();
    let provider = config.provider.clone();
    let is_claude = uses_anthropic_messages_api(config);
    let is_gemini = matches!(config.provider, AiProvider::Gemini);
    let is_minimax = matches!(config.provider, AiProvider::MiniMax);
    let api_key = normalized_api_key(config).to_string();
    let secrets = sensitive_values(config);
    let endpoint = resolve_endpoint(config);
    let gemini_ep = resolve_gemini_stream_endpoint(config);
    let api_style = config.api_style.clone();
    let config_ref = config.clone();
    let config_inner = config.clone();

    log::debug!(
        "[ai][test] start provider={:?} api_style={:?} model={} endpoint={}",
        config.provider,
        config.api_style,
        config.model,
        redact_url_query(&endpoint)
    );

    let result = with_retry(&config_ref, || {
        let client = client.clone();
        let model = model.clone();
        let provider = provider.clone();
        let api_key = api_key.clone();
        let endpoint = endpoint.clone();
        let gemini_ep = gemini_ep.clone();
        let api_style = api_style.clone();
        let config_inner = config_inner.clone();
        let secrets = secrets.clone();
        async move {
            let start = std::time::Instant::now();

            let byte_stream = if is_claude {
                let body = json!({
                    "model": claude_http_model(&model),
                    "max_tokens": 16,
                    "system": CLAUDE_DEFAULT_SYSTEM,
                    "messages": [{ "role": "user", "content": TEST_PROMPT }],
                    "stream": true,
                });
                let headers = claude_headers(&config_inner)?;
                let res = client
                    .post(&endpoint)
                    .headers(headers)
                    .json(&body)
                    .send()
                    .await
                    .map_err(|e| format_request_error("Claude", e))?;
                if !res.status().is_success() {
                    return Err(categorized_http_error(res, "Claude", &secrets).await);
                }
                res.bytes_stream()
            } else {
                match provider {
                    AiProvider::Gemini => {
                        let res = client
                            .post(&gemini_ep)
                            .header(CONTENT_TYPE, "application/json")
                            .headers(custom_headers(&config_inner)?)
                            .query(&[("key", api_key.as_str()), ("alt", "sse")])
                            .json(&json!({
                                "contents": [{ "parts": [{ "text": TEST_PROMPT }], "role": "user" }],
                                "generationConfig": { "maxOutputTokens": 256 },
                            }))
                            .send()
                            .await
                            .map_err(|e| format_request_error("Gemini", e))?;
                        if !res.status().is_success() {
                            return Err(categorized_http_error(res, "Gemini", &secrets).await);
                        }
                        res.bytes_stream()
                    }
                    AiProvider::Claude | AiProvider::AnthropicCompatible => unreachable!(),
                    _ => {
                        let body_obj = if api_style == AiApiStyle::Responses {
                            json!({
                                "model": &model,
                                "input": [{ "role": "user", "content": TEST_PROMPT }],
                                "max_output_tokens": 16,
                                "stream": true,
                            })
                        } else {
                            let messages = vec![json!({ "role": "user", "content": TEST_PROMPT })];
                            let mut body = json!({
                                "model": &model,
                                "messages": messages,
                                "stream": true,
                            });
                            decorate_chat_completion_body(&mut body, &config_inner, Some(16));
                            body
                        };
                        let headers = maybe_bearer_headers(&config_inner)?;
                        let res = client
                            .post(&endpoint)
                            .headers(headers)
                            .json(&body_obj)
                            .send()
                            .await
                            .map_err(|e| format_request_error("AI", e))?;
                        if !res.status().is_success() {
                            return Err(categorized_http_error(res, "AI", &secrets).await);
                        }
                        res.bytes_stream()
                    }
                }
            };

            match measure_first_stream_chunk(byte_stream, start, is_claude, is_gemini, is_minimax, &secrets).await {
                Ok((latency, _delta)) => Ok(AiTestConnectionResult {
                    success: true,
                    message: format!("OK — {}ms", latency),
                    latency_ms: Some(latency),
                    model_used: model,
                    error_category: None,
                }),
                Err(e) => {
                    let category = classify_error(&e);
                    let category_prefix = format!("[{category}]");
                    if e.starts_with(&category_prefix) {
                        Err(e)
                    } else {
                        Err(format!("{category_prefix} {e}"))
                    }
                }
            }
        }
    })
    .await;

    log_test_connection_result(&resolved_config, &result);
    result
}

/// Records the outcome of a connection test.
///
/// Extracted from [`test_connection_core`] to keep that function reviewable: a
/// failed test used to leave no evidence behind beyond the transient on-screen
/// message (#8658).
fn log_test_connection_result(config: &AiConfig, result: &Result<AiTestConnectionResult, String>) {
    match result {
        Ok(response) => log::debug!(
            "[ai][test] ok provider={:?} api_style={:?} model={} latency_ms={:?}",
            config.provider,
            config.api_style,
            config.model,
            response.latency_ms
        ),
        Err(error) => log::warn!(
            "[ai][test] failed provider={:?} api_style={:?} model={} endpoint={} error={error}",
            config.provider,
            config.api_style,
            config.model,
            redact_url_query(&resolve_endpoint(config))
        ),
    }
}

/// Whether the message mentions an HTTP 5xx status ("HTTP 500", "status 503",
/// "http 502 bad gateway"). Plain string scanning keeps this crate free of a
/// regex dependency.
fn mentions_server_error_status(lower: &str) -> bool {
    for marker in ["http ", "status ", "code "] {
        let mut rest = lower;
        while let Some(position) = rest.find(marker) {
            let tail = &rest[position + marker.len()..];
            let bytes = tail.as_bytes();
            if bytes.len() >= 3 && bytes[0] == b'5' && bytes[1].is_ascii_digit() && bytes[2].is_ascii_digit() {
                return true;
            }
            rest = &rest[position + marker.len()..];
        }
    }
    false
}

fn classify_error(msg: &str) -> &'static str {
    // An explicit `[category]` tag wins over keyword matching: its producer
    // inspected the underlying error (e.g. `reqwest::Error::is_dns`) instead of
    // guessing from the rendered text.
    if let Some(category) = explicit_error_category(msg) {
        return category;
    }
    let lower = msg.to_ascii_lowercase();
    if lower.contains("401")
        || lower.contains("403")
        || lower.contains("unauthorized")
        || lower.contains("forbidden")
        || lower.contains("permission denied")
        || lower.contains("permission_denied")
        || lower.contains("invalid api key")
        || lower.contains("incorrect api key")
        || lower.contains("api key not valid")
        || lower.contains("api_key_invalid")
        || lower.contains("authentication_error")
        || lower.contains("permission_error")
    {
        "auth"
    } else if lower.contains("404")
        || lower.contains("not found")
        || lower.contains("model not found")
        || lower.contains("model does not exist")
        || lower.contains("not supported for generatecontent")
        || lower.contains("not_found_error")
    {
        "modelNotFound"
    } else if lower.contains("429")
        || lower.contains("rate limit")
        || lower.contains("too many requests")
        || lower.contains("resource_exhausted")
        || lower.contains("quota exceeded")
        || lower.contains("rate_limit_error")
    {
        "rateLimit"
    } else if lower.contains("timeout") || lower.contains("timed out") || lower.contains("504") {
        "timeout"
    } else if lower.contains("finishreason=max_tokens")
        || lower.contains("thinking tokens")
        || lower.contains("request_too_large")
    {
        "tokenLimit"
    } else if lower.contains("safety filter") || lower.contains("prompt was blocked") {
        "safety"
    } else if mentions_server_error_status(&lower) && !lower.contains("502") && !lower.contains("503") {
        // A 5xx the network branch does not already claim (502/503 are transport
        // shapes and stay retryable `network`) says nothing about the key or the
        // model, so it gets its own category instead of falling through to
        // `unknown` — #15393: "API error (HTTP 500: empty response body)" told
        // the user nothing about where the failure came from.
        "serverError"
    } else if lower.contains("no text")
        || lower.contains("response body was empty")
        // The provider-side wording is "empty response body" — a different word
        // order than the stream-side "response body was empty" (#15393).
        || lower.contains("empty response body")
        || lower.contains("no sse data events")
        || lower.contains("without text")
    {
        "emptyResponse"
    } else if lower.contains("connect")
        || lower.contains("dns")
        || lower.contains("resolve")
        || TRANSPORT_FAILURE_KEYWORDS.iter().any(|keyword| lower.contains(keyword))
        || lower.contains("502")
        || lower.contains("503")
        || lower.contains("api_error")
        || lower.contains("overloaded_error")
    {
        "network"
    } else {
        "unknown"
    }
}

/// Whether an error is transient and worth retrying.
/// Rate limits, timeouts, network blips, and empty responses are retryable;
/// authentication failures, missing models, safety blocks, and token limits are not.
fn is_retryable_error(error: &str) -> bool {
    matches!(classify_error(error), "rateLimit" | "timeout" | "network" | "emptyResponse")
}

/// Markers of a request that died before an HTTP status existed, as emitted by
/// `reqwest`/`hyper`/`tokio` or by the operating system.
///
/// Keywords alone are not enough to classify a transport failure — the
/// `Display` of a `reqwest::Error` is only `error sending request for url (…)`,
/// which contains none of the older network markers, so such failures used to
/// fall through to `unknown` and were never retried (#8658). [`format_request_error`]
/// and [`format_response_body_error`] tag them explicitly; this keyword list keeps
/// legacy and third-party strings classifiable too.
const TRANSPORT_FAILURE_KEYWORDS: [&str; 12] = [
    "error sending request",
    "connection reset",
    "connection closed",
    "connection aborted",
    "broken pipe",
    "unexpected eof",
    "incomplete message",
    "tls handshake",
    "network is unreachable",
    "no route to host",
    // A response body that is truncated or dropped mid-stream surfaces as
    // `reqwest`'s generic `error decoding response body`, whose real cause
    // (`error reading a body from connection` / `end of file before message
    // length reached`) only lives on the source chain. Without these markers a
    // mid-stream transport failure was classified `unknown` and never retried
    // (the shape users hit as "Agent stream stopped before completion").
    "error decoding response body",
    "error reading a body from connection",
];

/// Reads an explicit `[category]` tag from the start of an error message.
///
/// `maybe_tag_retry_after` can prepend `[retry-after:N]`, so the category is not
/// always the first bracket group.
fn explicit_error_category(msg: &str) -> Option<&'static str> {
    let mut rest = msg.trim_start();
    if let Some(tail) = rest.strip_prefix("[retry-after:") {
        rest = tail.split_once(']').map(|(_, after)| after.trim_start())?;
    }
    known_error_category(rest.strip_prefix('[')?.split_once(']')?.0)
}

/// Categories understood by `classify_error` and rendered by the frontend's
/// localized summary map (`aiTestErrorCategoryKeys`).
fn known_error_category(tag: &str) -> Option<&'static str> {
    match tag {
        "auth" => Some("auth"),
        "modelNotFound" => Some("modelNotFound"),
        "rateLimit" => Some("rateLimit"),
        "timeout" => Some("timeout"),
        "tokenLimit" => Some("tokenLimit"),
        "safety" => Some("safety"),
        "emptyResponse" => Some("emptyResponse"),
        "network" => Some("network"),
        "unknown" => Some("unknown"),
        _ => None,
    }
}

/// Extract Retry-After seconds from HTTP response headers.
///
/// Supports both integer seconds and HTTP-date (RFC 9110 §10.2.3) formats.
/// Returns `None` for missing or unparseable values, and 0 for dates in the past.
fn parse_retry_after_secs(value: &str, now: std::time::SystemTime) -> Option<u64> {
    if let Ok(secs) = value.parse::<u64>() {
        return Some(secs);
    }

    let retry_at = httpdate::parse_http_date(value).ok()?;
    match retry_at.duration_since(now) {
        Ok(delay) => Some(delay.as_secs().saturating_add(u64::from(delay.subsec_nanos() > 0))),
        Err(_) => Some(0),
    }
}

fn retry_after_secs(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let value = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    parse_retry_after_secs(value, std::time::SystemTime::now())
}

/// Parse a Retry-After duration from an error string.
///
/// Recognises the `[retry-after:N]` prefix (N in whole seconds) optionally
/// embedded by [`categorized_http_error`] or stream error sites.
fn parse_retry_after(error: &str) -> Option<std::time::Duration> {
    let rest = error.strip_prefix("[retry-after:")?;
    let end = rest.find(']')?;
    let secs: u64 = rest[..end].parse().ok()?;
    Some(std::time::Duration::from_secs(secs))
}

/// Prepend a `[retry-after:N]` tag to an error string if the headers include
/// a Retry-After value.
fn maybe_tag_retry_after(headers: &reqwest::header::HeaderMap, mut error: String) -> String {
    if let Some(secs) = retry_after_secs(headers) {
        error = format!("[retry-after:{secs}]{error}");
    }
    error
}

/// Execute an async operation with automatic retry on transient errors.
///
/// Uses the `max_retries` field from `config` (defaults to
/// [`DEFAULT_MAX_RETRIES`] when `None`, capped at [`MAX_MAX_RETRIES`]).
/// Exponential back-off starts at 500 ms and doubles each
/// attempt, with a small jitter to spread retries across concurrent tasks.
async fn with_retry<F, Fut, T>(config: &AiConfig, mut op: F) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let max = config.max_retries.unwrap_or(DEFAULT_MAX_RETRIES).min(MAX_MAX_RETRIES);
    // Defence in depth: error strings are scrubbed at their source, but a log
    // line is the last place a credential could be persisted, so it is re-checked
    // here before anything is written.
    let secrets = sensitive_values(config);
    let mut last_err: Option<String> = None;

    for attempt in 0..=max {
        if attempt > 0 {
            // Exponential back-off: 500ms, 1s, 2s, 4s … with ±25 % jitter.
            let base_ms = 2u64.pow(attempt.saturating_sub(1)) * 500;
            // Honour Retry-After from the previous error response.
            let server_delay_ms =
                last_err.as_ref().and_then(|e| parse_retry_after(e)).map(|d| d.as_millis() as u64).unwrap_or(0);
            let base_ms = base_ms.max(server_delay_ms);
            let jitter = (base_ms as f64 * 0.25) as u64;
            // We can't use thread_rng here (wasm compat), so rely on the OS
            // scheduler to naturally jitter concurrent tasks.  A tiny fixed
            // offset per attempt avoids thundering-herd for a single caller.
            let delay_ms = base_ms + (attempt as u64 * 37) % jitter.max(1);
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
            log::debug!("[ai][retry] attempt {attempt}/{} ({}ms back-off)", max, delay_ms);
        }

        match op().await {
            Ok(result) => return Ok(result),
            Err(err) if attempt < max && is_retryable_error(&err) => {
                log::warn!("[ai][retry] transient error, will retry: {}", redact_secrets(&err, &secrets));
                last_err = Some(err);
            }
            Err(err) => {
                // Record the terminal failure: without this, a non-retryable or
                // retry-exhausted request left no trace anywhere once the user
                // dismissed the on-screen message (#8658).
                log::warn!(
                    "[ai][retry] giving up after {} attempt(s); provider={:?} api_style={:?} endpoint={} error={}",
                    attempt + 1,
                    config.provider,
                    config.api_style,
                    redact_url_query(&resolve_endpoint(config)),
                    redact_secrets(&err, &secrets)
                );
                return Err(err);
            }
        }
    }

    Err(last_err.unwrap_or_else(|| "retry exhausted with no recorded error".to_string()))
}

/// Variant of [`with_retry`] for streaming operations.
///
/// Streaming requests are retried only when the `emitted` flag is still `false`
/// — that is, no text, reasoning, or tool-call event has reached the frontend.
/// Once content has been emitted, retrying would cause duplicate output, so the
/// error is propagated immediately regardless of whether it is transient.
///
/// The closure rebuilds the full `send` + stream-consume each attempt.
/// When `cancelled` is provided, back-off sleep yields to cancellation
/// so the user's Stop button takes effect quickly.
async fn with_stream_retry<F, Fut, T>(
    config: &AiConfig,
    emitted: &std::sync::Arc<std::sync::atomic::AtomicBool>,
    cancelled: Option<&Notify>,
    mut op: F,
) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let max = config.max_retries.unwrap_or(DEFAULT_MAX_RETRIES).min(MAX_MAX_RETRIES);
    let secrets = sensitive_values(config);
    let mut last_err: Option<String> = None;

    for attempt in 0..=max {
        if attempt > 0 {
            let base_ms = 2u64.pow(attempt.saturating_sub(1)) * 500;
            // Honour Retry-After from the previous error response.
            let server_delay_ms =
                last_err.as_ref().and_then(|e| parse_retry_after(e)).map(|d| d.as_millis() as u64).unwrap_or(0);
            let base_ms = base_ms.max(server_delay_ms);
            let jitter = (base_ms as f64 * 0.25) as u64;
            let delay_ms = base_ms + (attempt as u64 * 37) % jitter.max(1);
            let delay = std::time::Duration::from_millis(delay_ms);
            log::debug!("[ai][stream_retry] attempt {attempt}/{} ({}ms back-off)", max, delay_ms);
            // Yield to cancellation during back-off so Stop is responsive.
            if let Some(cancelled) = cancelled {
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {},
                    _ = cancelled.notified() => return Err(AGENT_CANCELLED_ERROR.to_string()),
                }
            } else {
                tokio::time::sleep(delay).await;
            }
        }

        match op().await {
            Ok(result) => return Ok(result),
            Err(err)
                if attempt < max && is_retryable_error(&err) && !emitted.load(std::sync::atomic::Ordering::Relaxed) =>
            {
                log::warn!(
                    "[ai][stream_retry] transient error before content, will retry: {}",
                    redact_secrets(&err, &secrets)
                );
                last_err = Some(err);
            }
            Err(err) => {
                // Cancellation is a user action, not a failure worth logging.
                if err != AGENT_CANCELLED_ERROR {
                    log::warn!(
                        "[ai][stream_retry] giving up after {} attempt(s); provider={:?} api_style={:?} endpoint={} emitted={} error={}",
                        attempt + 1,
                        config.provider,
                        config.api_style,
                        redact_url_query(&resolve_endpoint(config)),
                        emitted.load(std::sync::atomic::Ordering::Relaxed),
                        redact_secrets(&err, &secrets)
                    );
                }
                return Err(err);
            }
        }
    }

    Err(last_err.unwrap_or_else(|| "stream retry exhausted with no recorded error".to_string()))
}

pub async fn complete(request: &AiCompletionRequest) -> Result<String, String> {
    validate_config(&request.config)?;

    if is_cli_provider(&request.config.provider) {
        return Err("CLI providers are only supported in DBX AI agent mode".to_string());
    }

    let config = request.config.clone();
    let client = build_ai_http_client(&config, 60)?;

    with_retry(&config, || {
        let client = client.clone();
        let request = request.clone();
        async move {
            if uses_anthropic_messages_api(&request.config) {
                return call_claude(&client, request).await;
            }

            match request.config.provider {
                AiProvider::Gemini => call_gemini(&client, request).await,
                AiProvider::CodexCli
                | AiProvider::ClaudeCodeCli
                | AiProvider::PiAgentCli
                | AiProvider::OpenCodeCli
                | AiProvider::CursorCli
                | AiProvider::GrokCli
                | AiProvider::CodeBuddyCli
                | AiProvider::QoderCli => {
                    unreachable!()
                }
                AiProvider::Openai
                | AiProvider::Deepseek
                | AiProvider::Kimi
                | AiProvider::Qwen
                | AiProvider::Zhipu
                | AiProvider::MiniMax
                | AiProvider::Ollama
                | AiProvider::OpenaiCompatible => {
                    if request.config.api_style == AiApiStyle::Responses {
                        call_responses_api(&client, request).await
                    } else {
                        call_openai_compatible(&client, request).await
                    }
                }
                AiProvider::Custom => {
                    if request.config.api_style == AiApiStyle::Responses {
                        call_responses_api(&client, request).await
                    } else {
                        call_openai_compatible(&client, request).await
                    }
                }
                AiProvider::Claude | AiProvider::AnthropicCompatible => unreachable!(),
            }
        }
    })
    .await
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

pub async fn stream(
    session_id: &str,
    request: &AiCompletionRequest,
    cancelled: &Notify,
    on_chunk: impl Fn(AiStreamChunk),
) -> Result<(), String> {
    let run = stream_provider(session_id, request, cancelled, on_chunk);
    if inline_stream_id(session_id).is_some() {
        // A pending cancellation must win before the first provider poll,
        // including while waiting for response headers or retrying.
        tokio::select! {
            biased;
            _ = cancelled.notified() => Err(AGENT_CANCELLED_ERROR.to_string()),
            result = run => result,
        }
    } else {
        run.await
    }
}

async fn stream_provider(
    session_id: &str,
    request: &AiCompletionRequest,
    cancelled: &Notify,
    on_chunk: impl Fn(AiStreamChunk),
) -> Result<(), String> {
    validate_config(&request.config)?;

    if is_cli_provider(&request.config.provider) {
        return Err("CLI providers are only supported in DBX AI agent mode".to_string());
    }

    let stream_timeout = if runtime_thinking_enabled(&request.config) { 600 } else { 120 };
    let client = build_ai_http_client(&request.config, stream_timeout)?;

    if uses_anthropic_messages_api(&request.config) {
        return stream_claude(&client, session_id, request, cancelled, &on_chunk).await;
    }

    match request.config.provider {
        AiProvider::Gemini => stream_gemini(&client, session_id, request, cancelled, &on_chunk).await,
        AiProvider::CodexCli
        | AiProvider::ClaudeCodeCli
        | AiProvider::PiAgentCli
        | AiProvider::OpenCodeCli
        | AiProvider::CursorCli
        | AiProvider::GrokCli
        | AiProvider::CodeBuddyCli
        | AiProvider::QoderCli => {
            unreachable!()
        }
        AiProvider::Openai
        | AiProvider::Deepseek
        | AiProvider::Kimi
        | AiProvider::Qwen
        | AiProvider::Zhipu
        | AiProvider::MiniMax
        | AiProvider::Ollama
        | AiProvider::OpenaiCompatible => {
            if request.config.api_style == AiApiStyle::Responses {
                stream_responses_api(&client, session_id, request, cancelled, &on_chunk).await
            } else {
                stream_openai(&client, session_id, request, cancelled, &on_chunk).await
            }
        }
        AiProvider::Custom => {
            if request.config.api_style == AiApiStyle::Responses {
                stream_responses_api(&client, session_id, request, cancelled, &on_chunk).await
            } else {
                stream_openai(&client, session_id, request, cancelled, &on_chunk).await
            }
        }
        AiProvider::Claude | AiProvider::AnthropicCompatible => unreachable!(),
    }
}

async fn stream_claude(
    client: &reqwest::Client,
    session_id: &str,
    request: &AiCompletionRequest,
    cancelled: &Notify,
    on_chunk: &impl Fn(AiStreamChunk),
) -> Result<(), String> {
    let mut body = json!({
        "model": claude_http_model(&request.config.model),
        "max_tokens": output_token_limit(request.max_tokens, &request.config, 2048),
        "system": claude_system_prompt(&request.system_prompt),
        "messages": claude_messages(&request.messages),
        "stream": true,
    });
    crate::ai_effort::apply_runtime_effort(&mut body, &request.config);

    let headers = claude_headers(&request.config)?;
    let endpoint = resolve_endpoint(&request.config);
    let config = request.config.clone();
    let secrets = sensitive_values(&request.config);
    let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

    with_stream_retry(&config, &emitted, Some(cancelled), || {
        let body = body.clone();
        let headers = headers.clone();
        let endpoint = endpoint.clone();
        let session_id = session_id.to_string();
        let secrets = secrets.clone();
        let emitted = emitted.clone();
        async move {
            let res = client
                .post(&endpoint)
                .headers(headers)
                .json(&body)
                .send()
                .await
                .map_err(|e| format_request_error("Claude", e))?;
            if !res.status().is_success() {
                return Err(stream_error(res, "Claude API error", &secrets).await);
            }

            let mut byte_stream = res.bytes_stream();
            let mut buf = Vec::new();
            let mut event_name: Option<String> = None;

            loop {
                tokio::select! {
                    chunk = byte_stream.next() => {
                        let Some(chunk) = chunk else { break };
                        let chunk = chunk.map_err(|e| format_response_body_error("Claude", e))?;
                        buf.extend_from_slice(&chunk);

                        let mut finished = false;
                        while let Some(line) = drain_next_stream_line(&mut buf)? {
                            if line.trim().is_empty() {
                                event_name = None;
                                continue;
                            }
                            if let Some(name) = stream_event_name(&line) {
                                event_name = Some(name.to_string());
                                continue;
                            }
                            let Some(data) = stream_data_payload(&line) else { continue };
                            if data == "[DONE]" {
                                finished = true;
                                break;
                            }

                            if let Ok(event) = serde_json::from_str::<serde_json::Value>(data) {
                                if let Some(error) = anthropic_stream_error(event_name.as_deref(), &event, &secrets) {
                                    return Err(error);
                                }
                                if let Some(text) = claude_stream_text(&event) {
                                    emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                    on_chunk(AiStreamChunk {
                                        session_id: session_id.clone(),
                                        delta: text.to_string(),
                                        reasoning_delta: None,
                                        finish_reason: None,
                                        done: false,
                                    });
                                }
                            }
                        }

                        if finished { break; }
                    }
                    _ = cancelled.notified() => { break; }
                }
            }

            on_chunk(AiStreamChunk {
                session_id: session_id.clone(),
                delta: String::new(),
                reasoning_delta: None,
                finish_reason: None,
                done: true,
            });

            Ok(())
        }
    })
    .await
}

async fn stream_openai(
    client: &reqwest::Client,
    session_id: &str,
    request: &AiCompletionRequest,
    cancelled: &Notify,
    on_chunk: &impl Fn(AiStreamChunk),
) -> Result<(), String> {
    let headers = maybe_bearer_headers(&request.config)?;

    let messages = build_openai_chat_messages(&request.config, &request.system_prompt, &request.messages);

    let mut body_obj = json!({
        "model": request.config.model,
        "messages": messages,
        "stream": true,
    });
    decorate_chat_completion_body(&mut body_obj, &request.config, request.max_tokens);

    let endpoint = resolve_endpoint(&request.config);
    let config = request.config.clone();
    let secrets = sensitive_values(&request.config);
    let is_minimax = matches!(request.config.provider, AiProvider::MiniMax);
    let minimax_semantics = minimax_stream_semantics(&request.config);
    let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

    with_stream_retry(&config, &emitted, Some(cancelled), || {
        let body_obj = body_obj.clone();
        let headers = headers.clone();
        let endpoint = endpoint.clone();
        let session_id = session_id.to_string();
        let secrets = secrets.clone();
        let emitted = emitted.clone();
        async move {
            let mut minimax_state = MiniMaxStreamState::new(minimax_semantics);
            let res = send_chat_completion(client, &endpoint, &headers, body_obj, &secrets).await?;

            let mut byte_stream = res.bytes_stream();
            let mut buf = Vec::new();
            let mut finish_reason_deadline = None;

            loop {
                tokio::select! {
                    chunk = byte_stream.next() => {
                        let Some(chunk) = chunk else { break };
                        let chunk = chunk.map_err(|e| format_response_body_error("AI", e))?;
                        buf.extend_from_slice(&chunk);

                        let mut finished = false;
                        while let Some(line) = drain_next_stream_line(&mut buf)? {
                            let Some(data) = stream_data_payload(&line) else { continue };
                            if data == "[DONE]" {
                                finished = true;
                                break;
                            }

                            if let Ok(event) = serde_json::from_str::<serde_json::Value>(data) {
                                if is_minimax {
                                    let delta = minimax_state.process(&event);
                                    if let Some(reasoning) = delta.reasoning {
                                        emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                        on_chunk(AiStreamChunk {
                                            session_id: session_id.clone(),
                                            delta: String::new(),
                                            reasoning_delta: Some(reasoning),
                                            finish_reason: None,
                                            done: false,
                                        });
                                    }
                                    if let Some(text) = delta.text {
                                        emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                        on_chunk(AiStreamChunk {
                                            session_id: session_id.clone(),
                                            delta: text,
                                            reasoning_delta: None,
                                            finish_reason: None,
                                            done: false,
                                        });
                                    }
                                } else {
                                    if let Some(reasoning) = openai_stream_reasoning(&event) {
                                        emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                        on_chunk(AiStreamChunk {
                                            session_id: session_id.clone(),
                                            delta: String::new(),
                                            reasoning_delta: Some(reasoning.to_string()),
                                            finish_reason: None,
                                            done: false,
                                        });
                                    }
                                    if let Some(text) = openai_stream_text(&event) {
                                        emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                        on_chunk(AiStreamChunk {
                                            session_id: session_id.clone(),
                                            delta: text,
                                            reasoning_delta: None,
                                            finish_reason: None,
                                            done: false,
                                        });
                                    }
                                }
                                if finish_reason_deadline.is_none() && openai_stream_has_finish_reason(&event) {
                                    if let Some(reason) = event["choices"].get(0).and_then(|choice| choice["finish_reason"].as_str()).filter(|reason| !reason.is_empty()) {
                                        on_chunk(AiStreamChunk {
                                            session_id: session_id.clone(),
                                            delta: String::new(),
                                            reasoning_delta: None,
                                            finish_reason: Some(reason.to_string()),
                                            // Not `done`: this stream is not over. Both frontends
                                            // stop listening on the first `done` chunk, and this
                                            // stream deliberately keeps reading for up to a second
                                            // after the finish reason to collect the trailing usage
                                            // chunk. The batcher holds this reason and attaches it to
                                            // the real terminal chunk.
                                            done: false,
                                        });
                                    }
                                    finish_reason_deadline =
                                        Some(tokio::time::Instant::now() + std::time::Duration::from_secs(1));
                                }
                            }
                        }

                        if finished { break; }
                    }
                    _ = cancelled.notified() => { break; }
                    _ = async {
                        match finish_reason_deadline {
                            Some(deadline) => tokio::time::sleep_until(deadline).await,
                            None => std::future::pending().await,
                        }
                    } => { break; }
                }
            }

            on_chunk(AiStreamChunk {
                session_id: session_id.clone(),
                delta: String::new(),
                reasoning_delta: None,
                finish_reason: None,
                done: true,
            });

            Ok(())
        }
    })
    .await
}

async fn stream_responses_api(
    client: &reqwest::Client,
    session_id: &str,
    request: &AiCompletionRequest,
    cancelled: &Notify,
    on_chunk: &impl Fn(AiStreamChunk),
) -> Result<(), String> {
    let headers = maybe_bearer_headers(&request.config)?;

    let mut body = json!({
        "model": request.config.model,
        "input": build_responses_input(&request.system_prompt, &request.messages),
        "max_output_tokens": responses_max_output_tokens(request.max_tokens, &request.config),
        "stream": true,
    });
    crate::ai_effort::apply_runtime_effort(&mut body, &request.config);
    apply_prompt_cache_key(&mut body, request);

    let endpoint = resolve_endpoint(&request.config);
    let config = request.config.clone();
    let secrets = sensitive_values(&request.config);
    let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

    with_stream_retry(&config, &emitted, Some(cancelled), || {
        let body = body.clone();
        let headers = headers.clone();
        let endpoint = endpoint.clone();
        let session_id = session_id.to_string();
        let secrets = secrets.clone();
        let emitted = emitted.clone();
        async move {
            let res = client
                .post(&endpoint)
                .headers(headers)
                .json(&body)
                .send()
                .await
                .map_err(|e| format_request_error("AI", e))?;
            if !res.status().is_success() {
                return Err(stream_error(res, "API error", &secrets).await);
            }

            let mut byte_stream = res.bytes_stream();
            let mut buf = Vec::new();

            loop {
                tokio::select! {
                    chunk = byte_stream.next() => {
                        let Some(chunk) = chunk else { break };
                        let chunk = chunk.map_err(|e| format_response_body_error("AI", e))?;
                        buf.extend_from_slice(&chunk);

                        let mut finished = false;
                        while let Some(line) = drain_next_stream_line(&mut buf)? {
                            let Some(data) = stream_data_payload(&line) else { continue };
                            if data == "[DONE]" {
                                finished = true;
                                break;
                            }

                            if let Ok(event) = serde_json::from_str::<serde_json::Value>(data) {
                                if let Some(text) = responses_stream_text(&event) {
                                    emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                    on_chunk(AiStreamChunk {
                                        session_id: session_id.clone(),
                                        delta: text.to_string(),
                                        reasoning_delta: None,
                                        finish_reason: None,
                                        done: false,
                                    });
                                }
                            }
                        }

                        if finished { break; }
                    }
                    _ = cancelled.notified() => { break; }
                }
            }

            on_chunk(AiStreamChunk {
                session_id: session_id.clone(),
                delta: String::new(),
                reasoning_delta: None,
                finish_reason: None,
                done: true,
            });

            Ok(())
        }
    })
    .await
}

async fn stream_gemini(
    client: &reqwest::Client,
    session_id: &str,
    request: &AiCompletionRequest,
    cancelled: &Notify,
    on_chunk: &impl Fn(AiStreamChunk),
) -> Result<(), String> {
    let contents = build_gemini_contents(&request.messages);

    let mut body = json!({
        "systemInstruction": {
            "parts": [{ "text": request.system_prompt }],
        },
        "contents": contents,
        "generationConfig": {
            "maxOutputTokens": output_token_limit(request.max_tokens, &request.config, 2048),
        },
    });
    crate::ai_effort::apply_runtime_effort(&mut body, &request.config);

    let endpoint = resolve_gemini_stream_endpoint(&request.config);
    let api_key = normalized_api_key(&request.config).to_string();
    let headers = custom_headers(&request.config)?;
    let config = request.config.clone();
    let secrets = sensitive_values(&request.config);
    let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

    with_stream_retry(&config, &emitted, Some(cancelled), || {
        let body = body.clone();
        let endpoint = endpoint.clone();
        let api_key = api_key.clone();
        let headers = headers.clone();
        let session_id = session_id.to_string();
        let secrets = secrets.clone();
        let emitted = emitted.clone();
        async move {
            let res = client
                .post(&endpoint)
                .query(&[("key", api_key.as_str()), ("alt", "sse")])
                .header(CONTENT_TYPE, "application/json")
                .headers(headers)
                .json(&body)
                .send()
                .await
                .map_err(|e| format_request_error("Gemini", e))?;
            if !res.status().is_success() {
                return Err(stream_error(res, "Gemini API error", &secrets).await);
            }

            let mut byte_stream = res.bytes_stream();
            let mut buf = Vec::new();

            loop {
                tokio::select! {
                    chunk = byte_stream.next() => {
                        let Some(chunk) = chunk else { break };
                        let chunk = chunk.map_err(|e| format_response_body_error("Gemini", e))?;
                        buf.extend_from_slice(&chunk);

                        while let Some(line) = drain_next_stream_line(&mut buf)? {
                            let Some(data) = stream_data_payload(&line) else { continue };
                            if let Ok(event) = serde_json::from_str::<serde_json::Value>(data) {
                                let text = gemini_text(&event);
                                if !text.is_empty() {
                                    emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                    on_chunk(AiStreamChunk {
                                        session_id: session_id.clone(),
                                        delta: text,
                                        reasoning_delta: None,
                                        finish_reason: None,
                                        done: false,
                                    });
                                }
                            }
                        }
                    }
                    _ = cancelled.notified() => { break; }
                }
            }

            on_chunk(AiStreamChunk {
                session_id: session_id.clone(),
                delta: String::new(),
                reasoning_delta: None,
                finish_reason: None,
                done: true,
            });

            Ok(())
        }
    })
    .await
}

// ---------------------------------------------------------------------------
// Streaming with tools (agent loop)
// ---------------------------------------------------------------------------

/// Events emitted by provider-specific streaming-with-tools functions.
/// The public `stream_with_tools` entry point uses these to accumulate
/// tool calls and forward text/reasoning chunks to the caller.
pub enum StreamToolEvent {
    /// A text or reasoning delta for the frontend.
    Chunk(AiStreamChunk),
    /// A tool_use / function_call block has started.
    ToolCallStart { index: u32, id: String, name: String },
    /// An argument fragment for an in-progress tool call.
    ToolCallDelta { index: u32, fragment: String },
    /// Opaque provider response data required to replay the tool call.
    ToolCallProviderPayload { index: u32, payload: serde_json::Value },
    /// A tool_use / function_call block has ended.
    ToolCallComplete { index: u32 },
    /// Provider termination reason, retained even when no tool call was emitted.
    FinishReason { reason: String },
}

/// Partially accumulated tool call during streaming.
#[derive(Debug)]
struct PartialToolCall {
    id: String,
    name: String,
    arguments: String,
    provider_payload: Option<serde_json::Value>,
}

/// Accumulates streaming tool-call events into complete `ToolCall` objects.
#[derive(Debug)]
pub struct StreamingToolCallAccumulator {
    calls: std::collections::HashMap<u32, PartialToolCall>,
    ordered_indices: Vec<u32>,
}

impl Default for StreamingToolCallAccumulator {
    fn default() -> Self {
        Self::new()
    }
}

impl StreamingToolCallAccumulator {
    pub fn new() -> Self {
        Self { calls: std::collections::HashMap::new(), ordered_indices: Vec::new() }
    }

    pub fn process(&mut self, event: StreamToolEvent, on_chunk: &impl Fn(AiStreamChunk)) {
        match event {
            StreamToolEvent::Chunk(chunk) => on_chunk(chunk),
            // Carries the reason on a non-terminal chunk on purpose: `done` ends the
            // stream for the consumer, and the batcher is built to attach this reason
            // to the terminal chunk that follows.
            StreamToolEvent::FinishReason { reason } => on_chunk(AiStreamChunk {
                session_id: String::new(),
                delta: String::new(),
                reasoning_delta: None,
                finish_reason: Some(reason),
                done: false,
            }),
            StreamToolEvent::ToolCallStart { index, id, name } => {
                // Merge with any existing entry for this index instead of
                // overwriting it. Some OpenAI-compatible providers (e.g. GLM)
                // re-send `id` (as an empty string) or omit `name` on
                // subsequent delta chunks; a blind insert would wipe a
                // previously-correct name and reset accumulated arguments,
                // producing "Unknown tool:" errors.
                if let Some(existing) = self.calls.get_mut(&index) {
                    if !id.is_empty() {
                        existing.id = id;
                    }
                    if !name.is_empty() {
                        existing.name = name;
                    }
                } else {
                    self.calls
                        .insert(index, PartialToolCall { id, name, arguments: String::new(), provider_payload: None });
                }
                if !self.ordered_indices.contains(&index) {
                    self.ordered_indices.push(index);
                }
            }
            StreamToolEvent::ToolCallDelta { index, fragment } => {
                if let Some(tc) = self.calls.get_mut(&index) {
                    tc.arguments.push_str(&fragment);
                }
            }
            StreamToolEvent::ToolCallProviderPayload { index, payload } => {
                if let Some(tc) = self.calls.get_mut(&index) {
                    tc.provider_payload = Some(payload);
                }
            }
            StreamToolEvent::ToolCallComplete { index: _ } => {
                // Nothing extra to do — the call is already accumulated.
            }
        }
    }

    pub fn finalize(self) -> Vec<crate::agent_events::ToolCall> {
        let mut result = Vec::new();
        for idx in &self.ordered_indices {
            if let Some(tc) = self.calls.get(idx) {
                let args: serde_json::Value = serde_json::from_str(&tc.arguments).unwrap_or(json!({}));
                result.push(crate::agent_events::ToolCall {
                    id: tc.id.clone(),
                    name: tc.name.clone(),
                    arguments: args,
                    provider_payload: tc.provider_payload.clone(),
                });
            }
        }
        result
    }
}

/// Streaming Claude call with tool support.
/// Returns a stream of `StreamToolEvent` via the `on_event` callback.
async fn stream_claude_with_tools(
    client: &reqwest::Client,
    session_id: &str,
    request: &AiCompletionRequest,
    tools: &[crate::agent_events::ToolDefinition],
    cancelled: &Notify,
    on_event: &impl Fn(StreamToolEvent),
) -> Result<Option<TokenUsage>, String> {
    let mut messages: Vec<serde_json::Value> = Vec::new();
    let mut pending_tool_results: Vec<serde_json::Value> = Vec::new();
    for m in &request.messages {
        if m.role == "tool" {
            // Collect consecutive tool results; flush as a single user message.
            pending_tool_results.push(json!({
                "type": "tool_result",
                "tool_use_id": m.tool_call_id.as_deref().unwrap_or_default(),
                "content": m.content
            }));
        } else {
            // Flush any pending tool results before emitting a non-tool message.
            if !pending_tool_results.is_empty() {
                messages.push(json!({
                    "role": "user",
                    "content": std::mem::take(&mut pending_tool_results)
                }));
            }
            if m.role == "assistant" && !m.tool_calls.is_empty() {
                let mut content_blocks: Vec<serde_json::Value> = Vec::new();
                if !m.content.is_empty() {
                    content_blocks.push(json!({ "type": "text", "text": m.content }));
                }
                for tc in &m.tool_calls {
                    content_blocks
                        .push(json!({ "type": "tool_use", "id": tc.id, "name": tc.name, "input": tc.arguments }));
                }
                messages.push(json!({ "role": "assistant", "content": content_blocks }));
            } else {
                messages.push(json!({ "role": m.role, "content": claude_message_content(m) }));
            }
        }
    }
    // Flush any remaining tool results at the end of the message list.
    if !pending_tool_results.is_empty() {
        messages.push(json!({
            "role": "user",
            "content": std::mem::take(&mut pending_tool_results)
        }));
    }

    let tool_json: Vec<serde_json::Value> = tools.iter().map(|t| t.to_anthropic_tool()).collect();

    let mut body = json!({
        "model": claude_http_model(&request.config.model),
        "max_tokens": output_token_limit(request.max_tokens, &request.config, 4096),
        "system": claude_system_prompt(&request.system_prompt),
        "messages": messages,
        "tools": tool_json,
        "stream": true,
    });
    crate::ai_effort::apply_runtime_effort(&mut body, &request.config);

    let headers = claude_headers(&request.config)?;
    let endpoint = resolve_endpoint(&request.config);
    let config = request.config.clone();
    let secrets = sensitive_values(&request.config);
    let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

    with_stream_retry(&config, &emitted, Some(cancelled), || {
        let body = body.clone();
        let headers = headers.clone();
        let endpoint = endpoint.clone();
        let session_id = session_id.to_string();
        let secrets = secrets.clone();
        let emitted = emitted.clone();
        async move {
            let res = client
                .post(&endpoint)
                .headers(headers)
                .json(&body)
                .send()
                .await
                .map_err(|e| format_request_error("Claude", e))?;
            if !res.status().is_success() {
                return Err(stream_error(res, "Claude API error", &secrets).await);
            }

            let mut byte_stream = res.bytes_stream();
            let mut buf = Vec::new();
            let mut event_name: Option<String> = None;
            // Track the current content block index and type for tool_use blocks
            let mut current_block_index: Option<u32> = None;
            let mut current_block_type: Option<String> = None;
            let mut token_usage: Option<TokenUsage> = None;

            loop {
                tokio::select! {
                    chunk = byte_stream.next() => {
                        let Some(chunk) = chunk else { break };
                        let chunk = chunk.map_err(|e| format_response_body_error("Claude", e))?;
                        buf.extend_from_slice(&chunk);

                        let mut finished = false;
                        while let Some(line) = drain_next_stream_line(&mut buf)? {
                            if line.trim().is_empty() {
                                event_name = None;
                                continue;
                            }
                            if let Some(name) = stream_event_name(&line) {
                                event_name = Some(name.to_string());
                                continue;
                            }
                            let Some(data) = stream_data_payload(&line) else { continue };
                            if data == "[DONE]" {
                                finished = true;
                                break;
                            }

                            if let Ok(event) = serde_json::from_str::<serde_json::Value>(data) {
                                if let Some(error) = anthropic_stream_error(event_name.as_deref(), &event, &secrets) {
                                    return Err(error);
                                }
                                let event_type = event["type"].as_str().unwrap_or("");

                                match event_type {
                                    // message_start carries input_tokens (prompt cost)
                                    "message_start" => {
                                        if let Some(i) = event["message"]["usage"]["input_tokens"].as_u64() {
                                            let existing_output = token_usage.as_ref().map(|u| u.output_tokens).unwrap_or(0);
                                            token_usage = Some(TokenUsage { input_tokens: i as u32, output_tokens: existing_output });
                                        }
                                    }
                                    // message_delta carries output_tokens (generation cost)
                                    "message_delta" => {
                                        if let Some(o) = event["usage"]["output_tokens"].as_u64() {
                                            let existing_input = token_usage.as_ref().map(|u| u.input_tokens).unwrap_or(0);
                                            token_usage = Some(TokenUsage { input_tokens: existing_input, output_tokens: o as u32 });
                                        }
                                        if let Some(reason) = event["delta"]["stop_reason"].as_str()
                                            .and_then(output_limit_finish_reason)
                                        {
                                            on_event(StreamToolEvent::FinishReason { reason: reason.to_string() });
                                        }
                                    }
                                    "content_block_start" => {
                                        let idx = event["index"].as_u64().unwrap_or(0) as u32;
                                        let block_type = event["content_block"]["type"].as_str().unwrap_or("");
                                        current_block_index = Some(idx);
                                        current_block_type = Some(block_type.to_string());

                                        if block_type == "tool_use" {
                                            let id = event["content_block"]["id"].as_str().unwrap_or_default().to_string();
                                            let name = event["content_block"]["name"].as_str().unwrap_or_default().to_string();
                                            emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                            on_event(StreamToolEvent::ToolCallStart { index: idx, id, name });
                                        }
                                    }
                                    "content_block_delta" => {
                                        let idx = event["index"].as_u64().unwrap_or(0) as u32;
                                        let delta_type = event["delta"]["type"].as_str().unwrap_or("");

                                        match delta_type {
                                            "text_delta" => {
                                                if let Some(text) = event["delta"]["text"].as_str() {
                                                    emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                                    on_event(StreamToolEvent::Chunk(AiStreamChunk {
                                                        session_id: session_id.clone(),
                                                        delta: text.to_string(),
                                                        reasoning_delta: None,
                                                        finish_reason: None,
                                                        done: false,
                                                    }));
                                                }
                                            }
                                            "thinking_delta" => {
                                                if let Some(thinking) = event["delta"]["thinking"].as_str() {
                                                    emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                                    on_event(StreamToolEvent::Chunk(AiStreamChunk {
                                                        session_id: session_id.clone(),
                                                        delta: String::new(),
                                                        reasoning_delta: Some(thinking.to_string()),
                                                        finish_reason: None,
                                                        done: false,
                                                    }));
                                                }
                                            }
                                            "input_json_delta" => {
                                                if let Some(fragment) = event["delta"]["partial_json"].as_str() {
                                                    emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                                    on_event(StreamToolEvent::ToolCallDelta {
                                                        index: idx,
                                                        fragment: fragment.to_string(),
                                                    });
                                                }
                                            }
                                            _ => {}
                                        }
                                    }
                                    "content_block_stop" => {
                                        if let Some(idx) = current_block_index.take() {
                                            if current_block_type.as_deref() == Some("tool_use") {
                                                on_event(StreamToolEvent::ToolCallComplete { index: idx });
                                            }
                                        }
                                        current_block_type = None;
                                    }
                                    _ => {}
                                }
                            }
                        }

                        if finished { break; }
                    }
                    _ = cancelled.notified() => {
                        return Err(AGENT_CANCELLED_ERROR.to_string());
                    }
                }
            }

            Ok(token_usage)
        }
    })
    .await
}

/// Streaming OpenAI-compatible call with tool support.
async fn stream_openai_with_tools(
    client: &reqwest::Client,
    session_id: &str,
    request: &AiCompletionRequest,
    tools: &[crate::agent_events::ToolDefinition],
    cancelled: &Notify,
    on_event: &impl Fn(StreamToolEvent),
) -> Result<Option<TokenUsage>, String> {
    let headers = maybe_bearer_headers(&request.config)?;

    let messages = build_openai_chat_messages(&request.config, &request.system_prompt, &request.messages);

    let tool_json: Vec<serde_json::Value> = tools.iter().map(|t| t.to_openai_tool()).collect();

    let mut body = json!({
        "model": request.config.model,
        "messages": messages,
        "tools": tool_json,
        "tool_choice": "auto",
        "stream": true,
        "stream_options": { "include_usage": true },
    });
    set_chat_completion_token_limit(&mut body, &request.config, request.max_tokens);
    apply_minimax_chat_completion_fields(&mut body, &request.config);

    if request.config.runtime_effort.is_none() && !request.config.enable_thinking {
        if matches!(request.config.provider, AiProvider::MiniMax | AiProvider::Ollama) {
            apply_chat_completion_thinking_toggle(&mut body, &request.config);
        } else if matches!(request.config.provider, AiProvider::Deepseek) {
            // DeepSeek uses its own thinking field for tool-enabled requests.
            body["thinking"] = json!({ "type": "disabled" });
        }
    }
    crate::ai_effort::apply_runtime_effort(&mut body, &request.config);

    let endpoint = resolve_endpoint(&request.config);
    let config = request.config.clone();
    let secrets = sensitive_values(&request.config);
    let is_minimax = matches!(request.config.provider, AiProvider::MiniMax);
    let minimax_semantics = minimax_stream_semantics(&request.config);
    let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

    with_stream_retry(&config, &emitted, Some(cancelled), || {
        let body = body.clone();
        let headers = headers.clone();
        let endpoint = endpoint.clone();
        let session_id = session_id.to_string();
        let secrets = secrets.clone();
        let emitted = emitted.clone();
        async move {
            let mut minimax_state = MiniMaxStreamState::new(minimax_semantics);
            let mut first_tool_index = None;
            let res = send_chat_completion(client, &endpoint, &headers, body, &secrets).await?;

            let mut byte_stream = res.bytes_stream();
            let mut buf = Vec::new();
            let mut token_usage: Option<TokenUsage> = None;
            let mut finish_reason_deadline = None;

            loop {
                tokio::select! {
                    chunk = byte_stream.next() => {
                        let Some(chunk) = chunk else { break };
                        let chunk = chunk.map_err(|e| format_response_body_error("AI", e))?;
                        buf.extend_from_slice(&chunk);

                        let mut finished = false;
                        while let Some(line) = drain_next_stream_line(&mut buf)? {
                            let Some(data) = stream_data_payload(&line) else { continue };
                            if data == "[DONE]" {
                                finished = true;
                                break;
                            }

                            if let Ok(event) = serde_json::from_str::<serde_json::Value>(data) {
                                // Token usage (final chunk from OpenAI with include_usage)
                                if let Some(usage) = event.get("usage") {
                                    if let (Some(p), Some(c)) = (
                                        usage.get("prompt_tokens").and_then(|v| v.as_u64()),
                                        usage.get("completion_tokens").and_then(|v| v.as_u64()),
                                    ) {
                                        token_usage = Some(TokenUsage { input_tokens: p as u32, output_tokens: c as u32 });
                                    }
                                }
                                // Reasoning
                                if is_minimax {
                                    let delta = minimax_state.process_tool_event(&event);
                                    if let Some(reasoning) = delta.reasoning {
                                        emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                        on_event(StreamToolEvent::Chunk(AiStreamChunk {
                                            session_id: session_id.clone(),
                                            delta: String::new(),
                                            reasoning_delta: Some(reasoning),
                                            finish_reason: None,
                                            done: false,
                                        }));
                                    }
                                    if let Some(text) = delta.text {
                                        emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                        on_event(StreamToolEvent::Chunk(AiStreamChunk {
                                            session_id: session_id.clone(),
                                            delta: text,
                                            reasoning_delta: None,
                                            finish_reason: None,
                                            done: false,
                                        }));
                                    }
                                } else {
                                    if let Some(reasoning) = openai_stream_reasoning(&event) {
                                        emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                        on_event(StreamToolEvent::Chunk(AiStreamChunk {
                                            session_id: session_id.clone(),
                                            delta: String::new(),
                                            reasoning_delta: Some(reasoning.to_string()),
                                            finish_reason: None,
                                            done: false,
                                        }));
                                    }
                                    if let Some(text) = openai_stream_text(&event) {
                                        emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                        on_event(StreamToolEvent::Chunk(AiStreamChunk {
                                            session_id: session_id.clone(),
                                            delta: text,
                                            reasoning_delta: None,
                                            finish_reason: None,
                                            done: false,
                                        }));
                                    }
                                }
                                // Tool calls
                                if let Some(tool_calls) = event["choices"].get(0).and_then(|c| c["delta"]["tool_calls"].as_array()) {
                                    for tc in tool_calls {
                                        let idx = tc["index"].as_u64().unwrap_or(0) as u32;
                                        // The first delta carries the tool call id and
                                        // function name. Some OpenAI-compatible providers
                                        // (e.g. GLM) send id="" on subsequent deltas, so
                                        // only a non-empty id marks a genuine start.
                                        if let Some(id) = tc["id"].as_str().filter(|s| !s.is_empty()) {
                                            first_tool_index.get_or_insert(idx);
                                            let name = tc["function"]["name"].as_str().unwrap_or_default().to_string();
                                            emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                            on_event(StreamToolEvent::ToolCallStart { index: idx, id: id.to_string(), name });
                                        }
                                        // Argument fragments
                                        if let Some(fragment) = tc["function"]["arguments"].as_str() {
                                            emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                            on_event(StreamToolEvent::ToolCallDelta { index: idx, fragment: fragment.to_string() });
                                        }
                                    }
                                }
                                if finish_reason_deadline.is_none() && openai_stream_has_finish_reason(&event) {
                                    if let Some(reason) = event["choices"].get(0).and_then(|choice| choice["finish_reason"].as_str()).filter(|reason| !reason.is_empty()) {
                                        on_event(StreamToolEvent::FinishReason { reason: reason.to_string() });
                                    }
                                    finish_reason_deadline =
                                        Some(tokio::time::Instant::now() + std::time::Duration::from_secs(1));
                                }
                            }
                        }

                        if finished { break; }
                    }
                    _ = cancelled.notified() => {
                        return Err(AGENT_CANCELLED_ERROR.to_string());
                    }
                    _ = async {
                        match finish_reason_deadline {
                            Some(deadline) => tokio::time::sleep_until(deadline).await,
                            None => std::future::pending().await,
                        }
                    } => { break; }
                }
            }

            if let (Some(index), Some(payload)) = (first_tool_index, minimax_state.provider_payload()) {
                on_event(StreamToolEvent::ToolCallProviderPayload { index, payload });
            }

            Ok(token_usage)
        }
    })
    .await
}

async fn stream_responses_with_tools(
    client: &reqwest::Client,
    session_id: &str,
    request: &AiCompletionRequest,
    tools: &[crate::agent_events::ToolDefinition],
    cancelled: &Notify,
    on_event: &impl Fn(StreamToolEvent),
) -> Result<Option<TokenUsage>, String> {
    let headers = maybe_bearer_headers(&request.config)?;
    let tool_json: Vec<serde_json::Value> = tools.iter().map(responses_function_tool).collect();

    let mut body = json!({
        "model": request.config.model,
        "input": build_responses_input_with_tools_variant(
            &request.system_prompt,
            &request.messages,
            is_agens_endpoint(&request.config),
        ),
        "max_output_tokens": responses_max_output_tokens(request.max_tokens, &request.config),
        "tools": tool_json,
        "tool_choice": "auto",
        "stream": true,
    });
    crate::ai_effort::apply_runtime_effort(&mut body, &request.config);
    apply_prompt_cache_key(&mut body, request);

    let endpoint = resolve_endpoint(&request.config);
    let config = request.config.clone();
    let secrets = sensitive_values(&request.config);
    let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

    with_stream_retry(&config, &emitted, Some(cancelled), || {
        let body = body.clone();
        let headers = headers.clone();
        let endpoint = endpoint.clone();
        let session_id = session_id.to_string();
        let secrets = secrets.clone();
        let emitted = emitted.clone();
        async move {
            let res = client
                .post(&endpoint)
                .headers(headers)
                .json(&body)
                .send()
                .await
                .map_err(|e| format_request_error("AI", e))?;
            if !res.status().is_success() {
                return Err(stream_error(res, "API error", &secrets).await);
            }

            let mut byte_stream = res.bytes_stream();
            let mut buf = Vec::new();
            let mut item_indices: HashMap<String, u32> = HashMap::new();
            let mut started_indices: HashSet<u32> = HashSet::new();
            let mut argument_indices: HashSet<u32> = HashSet::new();
            let mut next_index: u32 = 0;
            let mut token_usage: Option<TokenUsage> = None;

            loop {
                tokio::select! {
                    chunk = byte_stream.next() => {
                        let Some(chunk) = chunk else { break };
                        let chunk = chunk.map_err(|e| format_response_body_error("AI", e))?;
                        buf.extend_from_slice(&chunk);

                        let mut finished = false;
                        while let Some(line) = drain_next_stream_line(&mut buf)? {
                            let Some(data) = stream_data_payload(&line) else { continue };
                            if data == "[DONE]" {
                                finished = true;
                                break;
                            }

                            if let Ok(event) = serde_json::from_str::<serde_json::Value>(data) {
                                if let Some(usage) = responses_token_usage(&event) {
                                    token_usage = Some(usage);
                                }
                                if let Some(reason) = event["response"]["incomplete_details"]["reason"]
                                    .as_str()
                                    .and_then(output_limit_finish_reason)
                                {
                                    on_event(StreamToolEvent::FinishReason { reason: reason.to_string() });
                                }

                                if let Some(text) = responses_stream_text(&event) {
                                    emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                    on_event(StreamToolEvent::Chunk(AiStreamChunk {
                                        session_id: session_id.clone(),
                                        delta: text.to_string(),
                                        reasoning_delta: None,
                                        finish_reason: None,
                                        done: false,
                                    }));
                                }

                                match event["type"].as_str().unwrap_or_default() {
                                    "response.output_item.added" => {
                                        emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                        emit_responses_function_call_item(
                                            &event,
                                            &mut item_indices,
                                            &mut started_indices,
                                            &mut argument_indices,
                                            &mut next_index,
                                            on_event,
                                        );
                                    }
                                    "response.output_item.done" => {
                                        emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                        if let Some(index) = emit_responses_function_call_item(
                                            &event,
                                            &mut item_indices,
                                            &mut started_indices,
                                            &mut argument_indices,
                                            &mut next_index,
                                            on_event,
                                        ) {
                                            on_event(StreamToolEvent::ToolCallComplete { index });
                                        }
                                    }
                                    "response.function_call_arguments.delta" => {
                                        let index = event["item_id"]
                                            .as_str()
                                            .and_then(|id| item_indices.get(id).copied())
                                            .or_else(|| event["output_index"].as_u64().map(|i| i as u32))
                                            .unwrap_or(0);
                                        if let Some(fragment) = event["delta"].as_str() {
                                            argument_indices.insert(index);
                                            emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                            on_event(StreamToolEvent::ToolCallDelta { index, fragment: fragment.to_string() });
                                        }
                                    }
                                    "response.function_call_arguments.done" => {
                                        let index = event["item_id"]
                                            .as_str()
                                            .and_then(|id| item_indices.get(id).copied())
                                            .or_else(|| event["output_index"].as_u64().map(|i| i as u32))
                                            .unwrap_or(0);
                                        on_event(StreamToolEvent::ToolCallComplete { index });
                                    }
                                    _ => {}
                                }
                            }
                        }

                        if finished { break; }
                    }
                    _ = cancelled.notified() => {
                        return Err(AGENT_CANCELLED_ERROR.to_string());
                    }
                }
            }

            Ok(token_usage)
        }
    })
    .await
}

fn build_gemini_contents(messages: &[AiMessage]) -> Vec<serde_json::Value> {
    let mut contents: Vec<serde_json::Value> = Vec::new();
    let mut pending_function_responses: Vec<serde_json::Value> = Vec::new();
    for m in messages {
        if m.role == "tool" {
            let tool_name = m
                .tool_call_id
                .as_deref()
                .and_then(|s| s.strip_prefix("gemini-tc-"))
                .and_then(|s| s.rsplit_once('-').map(|x| x.0))
                .unwrap_or("unknown");
            pending_function_responses.push(json!({
                "functionResponse": {
                    "name": tool_name,
                    "response": { "content": m.content }
                }
            }));
        } else {
            // Flush any pending function responses before emitting a non-tool message.
            if !pending_function_responses.is_empty() {
                contents.push(json!({
                    "role": "user",
                    "parts": std::mem::take(&mut pending_function_responses)
                }));
            }
            if m.role == "assistant" && !m.tool_calls.is_empty() {
                let mut parts: Vec<serde_json::Value> = Vec::new();
                let mut has_text_part = false;
                if let Some(model_parts) = m
                    .tool_calls
                    .iter()
                    .filter_map(|tc| tc.provider_payload.as_ref())
                    .find_map(|payload| payload.get("model_parts").and_then(serde_json::Value::as_array))
                {
                    for part in model_parts {
                        if part.get("text").is_some() {
                            has_text_part = true;
                        }
                        parts.push(part.clone());
                    }
                } else {
                    for tc in &m.tool_calls {
                        if let Some(payload) = &tc.provider_payload {
                            if payload.get("functionCall").is_some()
                                || payload.get("thought_signature").is_some()
                                || payload.get("thoughtSignature").is_some()
                            {
                                parts.push(payload.clone());
                            } else {
                                parts.push(json!({ "functionCall": { "name": tc.name, "args": tc.arguments } }));
                            }
                        } else {
                            parts.push(json!({ "functionCall": { "name": tc.name, "args": tc.arguments } }));
                        }
                    }
                }
                if !m.content.is_empty() && !has_text_part {
                    parts.insert(0, json!({ "text": m.content }));
                }
                contents.push(json!({ "role": "model", "parts": parts }));
            } else {
                let role = if m.role == "assistant" { "model" } else { "user" };
                contents.push(json!({ "role": role, "parts": gemini_message_parts(m) }));
            }
        }
    }
    // Flush any remaining function responses at the end of the message list.
    if !pending_function_responses.is_empty() {
        contents.push(json!({
            "role": "user",
            "parts": std::mem::take(&mut pending_function_responses)
        }));
    }

    contents
}

fn append_gemini_model_parts(event: &serde_json::Value, model_parts: &mut Vec<serde_json::Value>) {
    let Some(parts) = event["candidates"][0]["content"]["parts"].as_array() else {
        return;
    };
    model_parts.extend(parts.iter().cloned());
}

fn emit_gemini_tool_call_parts(model_parts: &[serde_json::Value], on_event: &impl Fn(StreamToolEvent)) -> u32 {
    let mut index = 0;
    for part in model_parts {
        let Some(function_call) = part.get("functionCall") else {
            continue;
        };

        let name = function_call["name"].as_str().unwrap_or_default().to_string();
        let arguments = function_call["args"].clone();
        let id = format!("gemini-tc-{name}-{index}");
        on_event(StreamToolEvent::ToolCallStart { index, id, name });
        let payload = if index == 0 { json!({ "model_parts": model_parts }) } else { part.clone() };
        on_event(StreamToolEvent::ToolCallProviderPayload { index, payload });
        on_event(StreamToolEvent::ToolCallDelta { index, fragment: arguments.to_string() });
        on_event(StreamToolEvent::ToolCallComplete { index });
        index += 1;
    }
    index
}

/// Streaming Gemini call with tool support.
async fn stream_gemini_with_tools(
    client: &reqwest::Client,
    session_id: &str,
    request: &AiCompletionRequest,
    tools: &[crate::agent_events::ToolDefinition],
    cancelled: &Notify,
    on_event: &impl Fn(StreamToolEvent),
) -> Result<Option<TokenUsage>, String> {
    let contents = build_gemini_contents(&request.messages);
    let tool_declarations: Vec<serde_json::Value> = tools.iter().map(|t| t.to_gemini_tool()).collect();

    let mut body = json!({
        "contents": contents,
        "systemInstruction": { "parts": [{ "text": request.system_prompt }] },
        "tools": [{ "functionDeclarations": tool_declarations }],
        "generationConfig": {
            "maxOutputTokens": output_token_limit(request.max_tokens, &request.config, 4096),
        }
    });
    crate::ai_effort::apply_runtime_effort(&mut body, &request.config);

    let endpoint = resolve_gemini_stream_endpoint(&request.config);
    let api_key = normalized_api_key(&request.config).to_string();
    let headers = custom_headers(&request.config)?;
    let config = request.config.clone();
    let secrets = sensitive_values(&request.config);
    let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

    with_stream_retry(&config, &emitted, Some(cancelled), || {
        let body = body.clone();
        let endpoint = endpoint.clone();
        let api_key = api_key.clone();
        let headers = headers.clone();
        let session_id = session_id.to_string();
        let secrets = secrets.clone();
        let emitted = emitted.clone();
        async move {
            let res = client
                .post(&endpoint)
                .query(&[("key", api_key.as_str()), ("alt", "sse")])
                .header(CONTENT_TYPE, "application/json")
                .headers(headers)
                .json(&body)
                .send()
                .await
                .map_err(|e| format_request_error("Gemini", e))?;
            if !res.status().is_success() {
                return Err(stream_error(res, "Gemini API error", &secrets).await);
            }

            let mut byte_stream = res.bytes_stream();
            let mut buf = Vec::new();
            let mut model_parts: Vec<serde_json::Value> = Vec::new();
            let mut token_usage: Option<TokenUsage> = None;

            loop {
                tokio::select! {
                    chunk = byte_stream.next() => {
                        let Some(chunk) = chunk else { break };
                        let chunk = chunk.map_err(|e| format_response_body_error("Gemini", e))?;
                        buf.extend_from_slice(&chunk);

                        while let Some(line) = drain_next_stream_line(&mut buf)? {
                            let Some(data) = stream_data_payload(&line) else { continue };
                            if let Ok(event) = serde_json::from_str::<serde_json::Value>(data) {
                                // Token usage (overwrite each chunk, keep last value)
                                if let (Some(p), Some(c)) = (
                                    event["usageMetadata"]["promptTokenCount"].as_u64(),
                                    event["usageMetadata"]["candidatesTokenCount"].as_u64(),
                                ) {
                                    token_usage = Some(TokenUsage { input_tokens: p as u32, output_tokens: c as u32 });
                                }
                                if let Some(candidates) = event["candidates"].as_array() {
                                    if let Some(reason) = candidates[0]["finishReason"]
                                        .as_str()
                                        .and_then(output_limit_finish_reason)
                                    {
                                        on_event(StreamToolEvent::FinishReason { reason: reason.to_string() });
                                    }
                                    if let Some(parts) = candidates[0]["content"]["parts"].as_array() {
                                        for part in parts {
                                            // Text
                                            if let Some(text) = part["text"].as_str() {
                                                emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                                on_event(StreamToolEvent::Chunk(AiStreamChunk {
                                                    session_id: session_id.clone(),
                                                    delta: text.to_string(),
                                                    reasoning_delta: None,
                                                    finish_reason: None,
                                                    done: false,
                                                }));
                                            }
                                            emitted.store(true, std::sync::atomic::Ordering::Relaxed);
                                        }
                                        append_gemini_model_parts(&event, &mut model_parts);
                                    }
                                }
                            }
                        }
                    }
                    _ = cancelled.notified() => {
                        return Err(AGENT_CANCELLED_ERROR.to_string());
                    }
                }
            }

            emit_gemini_tool_call_parts(&model_parts, on_event);
            Ok(token_usage)
        }
    })
    .await
}

/// Public entry point: stream an LLM call with tool support, accumulating tool calls.
/// Returns completed tool calls and token usage when the stream finishes.
pub async fn stream_with_tools(
    config: &AiConfig,
    request: &AiCompletionRequest,
    session_id: &str,
    tools: &[crate::agent_events::ToolDefinition],
    cancelled: &Notify,
    on_chunk: impl Fn(AiStreamChunk),
) -> Result<(Vec<crate::agent_events::ToolCall>, Option<TokenUsage>), String> {
    validate_config(config)?;
    if is_cli_provider(&config.provider) {
        return Err("CLI providers are only supported through the DBX AI agent loop".to_string());
    }

    let stream_timeout = if runtime_thinking_enabled(config) { 600 } else { 120 };
    let client = build_ai_http_client(config, stream_timeout)?;

    let accumulator = Arc::new(std::sync::Mutex::new(StreamingToolCallAccumulator::new()));

    let token_usage = if uses_anthropic_messages_api(config) {
        stream_claude_with_tools(&client, session_id, request, tools, cancelled, &|event| {
            accumulator.lock().unwrap().process(event, &on_chunk);
        })
        .await?
    } else {
        match config.provider {
            AiProvider::Gemini => {
                stream_gemini_with_tools(&client, session_id, request, tools, cancelled, &|event| {
                    accumulator.lock().unwrap().process(event, &on_chunk);
                })
                .await?
            }
            _ if config.api_style == AiApiStyle::Responses => {
                stream_responses_with_tools(&client, session_id, request, tools, cancelled, &|event| {
                    accumulator.lock().unwrap().process(event, &on_chunk);
                })
                .await?
            }
            _ => {
                stream_openai_with_tools(&client, session_id, request, tools, cancelled, &|event| {
                    accumulator.lock().unwrap().process(event, &on_chunk);
                })
                .await?
            }
        }
    };

    let tool_calls = Arc::try_unwrap(accumulator)
        .expect("stream_with_tools: accumulator Arc should have single owner")
        .into_inner()
        .expect("stream_with_tools: accumulator Mutex should not be poisoned")
        .finalize();

    Ok((tool_calls, token_usage))
}

// ---------------------------------------------------------------------------
// Conversation persistence (path-based)
// ---------------------------------------------------------------------------

const MAX_CONVERSATIONS: usize = 50;

pub fn read_conversations(path: &Path) -> Result<Vec<AiConversation>, String> {
    if !path.exists() {
        return Ok(vec![]);
    }
    let json = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&json).map_err(|e| e.to_string())
}

pub fn write_conversations(path: &Path, conversations: &[AiConversation]) -> Result<(), String> {
    let json = serde_json::to_string(conversations).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())
}

pub fn save_conversation(path: &Path, conversation: AiConversation) -> Result<(), String> {
    let mut conversations = read_conversations(path)?;
    if let Some(pos) = conversations.iter().position(|c| c.id == conversation.id) {
        conversations[pos] = conversation;
    } else {
        conversations.insert(0, conversation);
        conversations.truncate(MAX_CONVERSATIONS);
    }
    write_conversations(path, &conversations)
}

pub fn load_conversations(path: &Path) -> Result<Vec<AiConversation>, String> {
    read_conversations(path)
}

pub fn delete_conversation(path: &Path, id: &str) -> Result<(), String> {
    let conversations: Vec<AiConversation> = read_conversations(path)?.into_iter().filter(|c| c.id != id).collect();
    write_conversations(path, &conversations)
}

pub fn save_config(path: &Path, config: &AiConfig) -> Result<(), String> {
    let json = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())
}

pub fn load_config(path: &Path) -> Result<Option<AiConfig>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let json = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&json).map(Some).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::{HashMap, HashSet};
    use tokio::sync::Notify;

    use super::{
        append_gemini_model_parts, apply_chat_completion_thinking_toggle, build_ai_http_client, build_gemini_contents,
        build_openai_chat_messages, build_responses_input_with_tools, build_responses_input_with_tools_variant,
        call_claude, call_openai_compatible, classify_error, claude_headers, claude_system_prompt, complete,
        config_requires_api_key, decorate_chat_completion_body, drain_next_stream_line, emit_gemini_tool_call_parts,
        emit_responses_function_call_item, explicit_error_category, format_request_error, format_response_body_error,
        gemini_text, is_agens_endpoint, is_kimi_model, is_retryable_error, list_models_core, maybe_bearer_headers,
        maybe_tag_retry_after, measure_first_stream_chunk, merge_global_max_retries, minimax_stream_semantics,
        ollama_selected_model_tool_support, openai_message_content, openai_response_text, openai_stream_reasoning,
        openai_stream_text, output_limit_finish_reason, parse_dynamic_effort_capability,
        parse_gemini_model_list_response, parse_model_list_response, parse_retry_after, parse_retry_after_secs,
        provider_endpoint_requires_api_key, redact_secrets, redact_url_query, resolve_endpoint,
        resolve_gemini_stream_endpoint, resolve_model_effort_core, resolve_model_list_endpoint,
        resolve_ollama_show_endpoint, responses_function_tool, responses_max_output_tokens, responses_stream_text,
        responses_text, responses_token_usage, retain_ollama_completion_models, retry_after_secs,
        set_chat_completion_token_limit, stream, stream_claude, stream_claude_with_tools, stream_data_payload,
        stream_error, stream_openai_with_tools, stream_with_tools, test_connection_core, uses_anthropic_messages_api,
        validate_config, validate_model_list_config, with_retry, with_stream_retry, AiApiKeyPolicy, AiApiStyle,
        AiAssistantMode, AiAuthMethod, AiCapabilitySource, AiChatSelectionState, AiCompletionRequest, AiConfig,
        AiEffortCapability, AiEffortOption, AiEffortSelection, AiInlineImage, AiMessage, AiModelInfo, AiProvider,
        AiReasoningLevel, MiniMaxStreamDelta, MiniMaxStreamState, MiniMaxTextAccumulator, StreamToolEvent,
        StreamingToolCallAccumulator, ToolCallRef, AI_API_KEY_POLICY, AUTHORIZATION, CLAUDE_DEFAULT_SYSTEM,
        CONTENT_TYPE, MINIMAX_REASONING_CONTENT_PAYLOAD_KEY, MINIMAX_REASONING_DETAILS_PAYLOAD_KEY, TEST_PROMPT,
    };
    use super::{redacted_http_detail, sensitive_values};

    #[test]
    fn normalizes_provider_output_limit_reasons() {
        assert_eq!(output_limit_finish_reason("length"), Some("length"));
        assert_eq!(output_limit_finish_reason("MAX_TOKENS"), Some("max_tokens"));
        assert_eq!(output_limit_finish_reason("max_output_tokens"), Some("max_tokens"));
        assert_eq!(output_limit_finish_reason("stop"), None);
        assert_eq!(output_limit_finish_reason("tool_calls"), None);
    }

    #[test]
    fn chat_output_limit_only_uses_explicit_smaller_provider_bounds() {
        for (field, message) in [
            ("max_tokens", "max_tokens参数非法：限制数值范围[1,131072]"),
            ("max_completion_tokens", "max_completion_tokens must be in [1, 8192]"),
            ("max_tokens", "max_tokens is too large. This model supports at most 4096 completion tokens."),
        ] {
            let mut body = serde_json::json!({field: 1_000_000, "model": "custom-model"});
            assert!(super::reduce_chat_output_limit(&mut body, message), "{message}");
            assert!(body[field].as_u64().unwrap() < 1_000_000);
            assert_eq!(body["model"], "custom-model");
            assert!(!super::reduce_chat_output_limit(&mut body, message), "must never retry an equal limit");
        }
        for message in [
            "invalid max_tokens",
            "context_length must be in [1,131072]",
            "max_tokens must be in [131072,1]",
            "max_tokens must be in [0,0]",
            "max_tokens must be in [1,2000000]",
            "max_tokens must be in [1,99999999999999999999]",
            "max_tokens must be at least 4096",
        ] {
            let mut body = serde_json::json!({"max_tokens": 1_000_000});
            assert!(!super::reduce_chat_output_limit(&mut body, message), "{message}");
            assert_eq!(body["max_tokens"], 1_000_000);
        }
    }

    async fn spawn_output_limit_server(
        responses: Vec<(&'static str, &'static str, &'static str)>,
    ) -> (String, tokio::task::JoinHandle<Vec<serde_json::Value>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut bodies = Vec::new();
            for (status, content_type, response_body) in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut chunk = [0_u8; 4096];
                let header_end = loop {
                    if let Some(index) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                        break index + 4;
                    }
                    let n = socket.read(&mut chunk).await.unwrap();
                    assert!(n > 0);
                    request.extend_from_slice(&chunk[..n]);
                };
                let headers = String::from_utf8_lossy(&request[..header_end]);
                let length = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap();
                while request.len() < header_end + length {
                    let n = socket.read(&mut chunk).await.unwrap();
                    assert!(n > 0);
                    request.extend_from_slice(&chunk[..n]);
                }
                bodies.push(serde_json::from_slice(&request[header_end..header_end + length]).unwrap());
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                    response_body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            bodies
        });
        (format!("http://{address}/v1"), server)
    }

    #[tokio::test]
    async fn chat_output_limit_recovers_completion_stream_and_agent_requests() {
        const ERROR: &str = r#"{"error":{"message":"max_tokens参数非法：限制数值范围[1,131072]"}}"#;
        const STREAM: &str =
            "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
        for kind in ["complete", "stream", "agent"] {
            let success = if kind == "complete" {
                ("200 OK", "application/json", r#"{"choices":[{"message":{"content":"ok"}}]}"#)
            } else {
                ("200 OK", "text/event-stream", STREAM)
            };
            let (endpoint, server) =
                spawn_output_limit_server(vec![("400 Bad Request", "application/json", ERROR), success]).await;
            let mut config = test_config(AiProvider::Zhipu);
            config.endpoint = endpoint;
            config.api_key = "test-key".to_string();
            config.max_retries = Some(0);
            config.max_output_tokens = Some(1_000_000);
            let mut request = prompt_cache_test_request(config, None);
            request.max_tokens = Some(1_000_000);
            let cancelled = Notify::new();
            let output = std::sync::Mutex::new(String::new());
            let run = async {
                match kind {
                    "complete" => assert_eq!(complete(&request).await.unwrap(), "ok"),
                    "stream" => {
                        stream("output-limit", &request, &cancelled, |chunk| {
                            output.lock().unwrap().push_str(&chunk.delta)
                        })
                        .await
                        .unwrap();
                        assert_eq!(*output.lock().unwrap(), "ok");
                    }
                    _ => {
                        stream_with_tools(&request.config, &request, "output-limit", &[], &cancelled, |chunk| {
                            output.lock().unwrap().push_str(&chunk.delta);
                        })
                        .await
                        .unwrap();
                        assert_eq!(*output.lock().unwrap(), "ok");
                    }
                }
                let bodies = server.await.unwrap();
                assert_eq!(bodies.len(), 2);
                assert_eq!(bodies[0]["max_tokens"], 1_000_000);
                assert_eq!(bodies[1]["max_tokens"], 131_072);
                let mut expected = bodies[0].clone();
                expected["max_tokens"] = serde_json::json!(131_072);
                assert_eq!(bodies[1], expected, "only the output budget may change");
                assert_eq!(request.config.max_output_tokens, Some(1_000_000));
            };
            tokio::time::timeout(std::time::Duration::from_secs(5), run).await.expect(kind);
        }
    }

    #[tokio::test]
    async fn chat_output_limit_does_not_loop_or_retry_authentication_failures() {
        const ERROR: &str = r#"{"error":{"message":"max_tokens参数非法：限制数值范围[1,131072] test-secret"}}"#;
        for (status, attempts) in [("400 Bad Request", 2), ("401 Unauthorized", 1)] {
            let (endpoint, server) =
                spawn_output_limit_server(vec![(status, "application/json", ERROR); attempts]).await;
            let mut config = test_config(AiProvider::OpenaiCompatible);
            config.endpoint = endpoint;
            config.api_key = "test-secret".to_string();
            config.max_retries = Some(0);
            let mut request = prompt_cache_test_request(config, None);
            request.max_tokens = Some(1_000_000);
            let run = async {
                let error = complete(&request).await.unwrap_err();
                assert!(!error.contains("test-secret"));
                assert!(error.contains("max_tokens"));
                assert_eq!(server.await.unwrap().len(), attempts);
            };
            tokio::time::timeout(std::time::Duration::from_secs(5), run).await.unwrap();
        }
    }

    #[test]
    fn structured_image_attachment_becomes_openai_image_content() {
        let message = AiMessage {
            role: "user".to_string(),
            content: "Read this screenshot.".to_string(),
            images: vec![AiInlineImage { media_type: "image/png".to_string(), data: "aGVsbG8=".to_string() }],
            tool_call_id: None,
            tool_calls: Vec::new(),
        };
        let content = openai_message_content(&message);

        assert_eq!(content[0]["type"], "text");
        assert_eq!(content[0]["text"], "Read this screenshot.");
        assert_eq!(content[1]["type"], "image_url");
        assert_eq!(content[1]["image_url"]["url"], "data:image/png;base64,aGVsbG8=");
    }

    #[test]
    fn image_like_text_is_never_interpreted_as_an_attachment() {
        let marker = "<dbx-image media-type=\"image/png\">aGVsbG8=</dbx-image>";
        let message = AiMessage {
            role: "tool".to_string(),
            content: marker.to_string(),
            images: Vec::new(),
            tool_call_id: Some("call-1".to_string()),
            tool_calls: Vec::new(),
        };

        assert_eq!(openai_message_content(&message), serde_json::json!(marker));
    }

    #[test]
    fn ai_config_max_output_tokens_uses_camel_case_and_defaults_to_none() {
        let configured: AiConfig = serde_json::from_value(serde_json::json!({
            "provider": "deepseek",
            "model": "deepseek-v4-flash",
            "maxOutputTokens": 32_768
        }))
        .unwrap();
        assert_eq!(configured.max_output_tokens, Some(32_768));

        let legacy: AiConfig = serde_json::from_value(serde_json::json!({
            "provider": "deepseek",
            "model": "deepseek-v4-flash"
        }))
        .unwrap();
        assert_eq!(legacy.max_output_tokens, None);

        let serialized = serde_json::to_value(configured).unwrap();
        assert_eq!(serialized["maxOutputTokens"], serde_json::json!(32_768));
    }

    #[test]
    fn ai_chat_selection_default_mode_serde() {
        // Old blobs without a defaultMode field load as None (no migration needed).
        let legacy: AiChatSelectionState =
            serde_json::from_str(r#"{"version":1,"active":null,"effortPreferences":[]}"#).unwrap();
        assert_eq!(legacy.default_mode, None);
        // Same for the opt-in auto-routing flag: a blob written before it existed
        // must load as false (concrete action stays the default).
        assert!(!legacy.default_auto_routing);
        assert!(!legacy.include_query_result);
        assert!(!legacy.exclude_query_result);

        let agent: AiChatSelectionState = serde_json::from_str(r#"{"version":1,"defaultMode":"agent"}"#).unwrap();
        assert_eq!(agent.default_mode, Some(AiAssistantMode::Agent));

        let ask: AiChatSelectionState = serde_json::from_str(r#"{"version":1,"defaultMode":"ask"}"#).unwrap();
        assert_eq!(ask.default_mode, Some(AiAssistantMode::Ask));

        // camelCase key + lowercase value round-trip.
        let serialized = serde_json::to_value(agent).unwrap();
        assert_eq!(serialized["defaultMode"], serde_json::json!("agent"));
        assert_eq!(serialized["defaultAutoRouting"], serde_json::json!(false));
        assert_eq!(serialized["includeQueryResult"], serde_json::json!(false));
        assert_eq!(serialized["excludeQueryResult"], serde_json::json!(false));
    }

    struct CapturedJsonRequest {
        headers: String,
        body: serde_json::Value,
    }

    async fn spawn_json_capture_server(
        response_content_type: &'static str,
        response_body: &'static str,
    ) -> (String, tokio::task::JoinHandle<CapturedJsonRequest>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0_u8; 4096];
            let header_end = loop {
                if let Some(index) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                    break index + 4;
                }
                let read = socket.read(&mut chunk).await.unwrap();
                assert!(read > 0, "request ended before headers were complete");
                request.extend_from_slice(&chunk[..read]);
            };
            let headers = String::from_utf8(request[..header_end].to_vec()).unwrap();
            let content_length = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().unwrap())
                })
                .unwrap_or(0);
            while request.len() < header_end + content_length {
                let read = socket.read(&mut chunk).await.unwrap();
                assert!(read > 0, "request ended before body was complete");
                request.extend_from_slice(&chunk[..read]);
            }
            let body = if content_length == 0 {
                serde_json::Value::Null
            } else {
                serde_json::from_slice(&request[header_end..header_end + content_length]).unwrap()
            };
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {response_content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                response_body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            CapturedJsonRequest { headers, body }
        });

        (format!("http://{address}/v1/messages"), server)
    }

    async fn spawn_error_server_with_body(
        status: u16,
        reason: &'static str,
        body: &'static str,
        retry_after_secs: Option<u64>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = socket.read(&mut buf).await.unwrap();
            assert!(n > 0, "server received no request");

            let mut resp = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
                body.len()
            );
            if let Some(secs) = retry_after_secs {
                resp.push_str(&format!("Retry-After: {secs}\r\n"));
            }
            resp.push_str("Connection: close\r\n\r\n");
            resp.push_str(body);
            socket.write_all(resp.as_bytes()).await.unwrap();
        });

        (format!("http://{address}/test"), server)
    }

    async fn spawn_get_response_server(
        status: &'static str,
        response_body: &'static str,
    ) -> (String, tokio::task::JoinHandle<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0_u8; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = socket.read(&mut chunk).await.unwrap();
                assert!(read > 0, "request ended before headers were complete");
                request.extend_from_slice(&chunk[..read]);
            }
            let request = String::from_utf8(request).unwrap();
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                response_body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            request
        });

        (format!("http://{address}"), server)
    }

    async fn spawn_paginated_model_server() -> (String, tokio::task::JoinHandle<Vec<String>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let responses = [
                r#"{"data":[{"id":"vendor/first"},{"id":"vendor/shared"}],"has_more":true,"last_id":"cursor-1"}"#,
                r#"{"data":[{"id":"vendor/shared"},{"id":"vendor/second"}],"has_more":false,"last_id":"vendor/second"}"#,
            ];
            let mut requests = Vec::new();

            for response_body in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut chunk = [0_u8; 1024];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let bytes_read = socket.read(&mut chunk).await.unwrap();
                    assert!(bytes_read > 0, "request ended before headers were complete");
                    request.extend_from_slice(&chunk[..bytes_read]);
                }
                requests.push(String::from_utf8(request).unwrap());

                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                    response_body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }

            requests
        });

        (format!("http://{address}"), server)
    }

    async fn read_test_http_request(socket: &mut tokio::net::TcpStream) -> (String, Vec<u8>) {
        use tokio::io::AsyncReadExt;

        let mut request = Vec::new();
        let mut chunk = [0_u8; 4096];
        let header_end = loop {
            if let Some(index) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                break index + 4;
            }
            let read = socket.read(&mut chunk).await.unwrap();
            assert!(read > 0, "request ended before headers were complete");
            request.extend_from_slice(&chunk[..read]);
        };
        let headers = String::from_utf8(request[..header_end].to_vec()).unwrap();
        let content_length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().unwrap())
            })
            .unwrap_or_default();
        while request.len() < header_end + content_length {
            let read = socket.read(&mut chunk).await.unwrap();
            assert!(read > 0, "request ended before body was complete");
            request.extend_from_slice(&chunk[..read]);
        }
        (headers, request[header_end..header_end + content_length].to_vec())
    }

    async fn spawn_model_discovery_and_stream_server() -> (String, tokio::task::JoinHandle<CapturedJsonRequest>) {
        use tokio::io::AsyncWriteExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut model_socket, _) = listener.accept().await.unwrap();
            let (model_headers, _) = read_test_http_request(&mut model_socket).await;
            assert!(model_headers.starts_with("GET /v1/models "));
            let model_body = r#"{"data":[{"id":"discovered-model"}]}"#;
            let model_response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{model_body}",
                model_body.len()
            );
            model_socket.write_all(model_response.as_bytes()).await.unwrap();

            let (mut stream_socket, _) = listener.accept().await.unwrap();
            let (stream_headers, stream_body) = read_test_http_request(&mut stream_socket).await;
            assert!(stream_headers.starts_with("POST /v1/messages "));
            let stream_response_body =
                "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"OK\"}}\n\n";
            let stream_response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{stream_response_body}",
                stream_response_body.len()
            );
            stream_socket.write_all(stream_response.as_bytes()).await.unwrap();

            CapturedJsonRequest { headers: stream_headers, body: serde_json::from_slice(&stream_body).unwrap() }
        });

        (format!("http://{address}"), server)
    }

    fn claude_http_test_request(endpoint: String) -> AiCompletionRequest {
        AiCompletionRequest {
            config: AiConfig {
                provider: AiProvider::Claude,
                api_key: "secret".to_string(),
                auth_method: AiAuthMethod::ApiKey,
                endpoint,
                model: "claude-sonnet-4-6[1m]".to_string(),
                models: Vec::new(),
                api_style: AiApiStyle::Completions,
                custom_headers: Default::default(),
                proxy_enabled: false,
                proxy_url: String::new(),
                skip_tls_verify: false,
                enable_thinking: true,
                reasoning_level: AiReasoningLevel::Default,
                max_output_tokens: None,
                runtime_effort: None,
                context_window: Some(1_000_000),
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
            },
            system_prompt: "Be concise.".to_string(),
            messages: vec![AiMessage {
                role: "user".to_string(),
                content: "Hello".to_string(),
                images: Vec::new(),
                tool_call_id: None,
                tool_calls: Vec::new(),
            }],
            task_contract: None,
            max_tokens: Some(64),
            prompt_cache_key: None,
        }
    }

    fn anthropic_compatible_test_request(endpoint: String) -> AiCompletionRequest {
        let mut request = claude_http_test_request(endpoint);
        request.config.provider = AiProvider::AnthropicCompatible;
        request.config.auth_method = AiAuthMethod::Bearer;
        request.config.api_style = AiApiStyle::AnthropicMessages;
        request.config.model = "gateway-model".to_string();
        request
    }

    fn minimax_test_config(endpoint: impl Into<String>) -> AiConfig {
        let mut config = test_config(AiProvider::MiniMax);
        config.api_key = "minimax-test-key".to_string();
        config.auth_method = AiAuthMethod::Bearer;
        config.endpoint = endpoint.into();
        config.model = "MiniMax-M3".to_string();
        config.api_style = AiApiStyle::Completions;
        config.enable_thinking = true;
        config
    }

    fn minimax_test_request(endpoint: impl Into<String>) -> AiCompletionRequest {
        AiCompletionRequest {
            config: minimax_test_config(endpoint),
            system_prompt: "Be concise.".to_string(),
            messages: vec![AiMessage {
                role: "user".to_string(),
                content: "Hello".to_string(),
                images: Vec::new(),
                tool_call_id: None,
                tool_calls: Vec::new(),
            }],
            task_contract: None,
            max_tokens: Some(64),
            prompt_cache_key: None,
        }
    }

    fn assert_claude_http_request(captured: CapturedJsonRequest) {
        assert_eq!(captured.body["model"], "claude-sonnet-4-6");
        assert!(!captured.headers.to_ascii_lowercase().contains("anthropic-beta:"));
    }

    #[tokio::test]
    async fn claude_http_completion_strips_cli_context_suffix_without_beta_header() {
        let (endpoint, server) =
            spawn_json_capture_server("application/json", r#"{"content":[{"type":"text","text":"ok"}]}"#).await;
        let request = claude_http_test_request(endpoint);
        let client = build_ai_http_client(&request.config, 10).unwrap();

        assert_eq!(call_claude(&client, request).await.unwrap(), "ok");
        assert_claude_http_request(server.await.unwrap());
    }

    #[tokio::test]
    async fn anthropic_compatible_completion_uses_messages_runtime_and_bearer_auth() {
        let (endpoint, server) =
            spawn_json_capture_server("application/json", r#"{"content":[{"type":"text","text":"compatible"}]}"#).await;
        let request = anthropic_compatible_test_request(endpoint);

        assert_eq!(complete(&request).await.unwrap(), "compatible");

        let captured = server.await.unwrap();
        let headers = captured.headers.to_ascii_lowercase();
        assert!(headers.contains("authorization: bearer secret"));
        assert!(headers.contains("anthropic-version: 2023-06-01"));
        assert!(!headers.contains("x-api-key:"));
        assert_eq!(captured.body["model"], "gateway-model");
    }

    #[tokio::test]
    async fn anthropic_compatible_connection_test_uses_anthropic_sse_and_api_key_auth() {
        let response = concat!(
            "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"OK\"}}\n\n",
            "data: [DONE]\n\n"
        );
        let (endpoint, server) = spawn_json_capture_server("text/event-stream", response).await;
        let mut config = anthropic_compatible_test_request(endpoint).config;
        config.auth_method = AiAuthMethod::ApiKey;

        let result = test_connection_core(&config).await.unwrap();

        assert!(result.success);
        assert_eq!(result.model_used, "gateway-model");
        let captured = server.await.unwrap();
        let headers = captured.headers.to_ascii_lowercase();
        assert!(headers.contains("x-api-key: secret"));
        assert!(!headers.contains("authorization: bearer"));
        assert_eq!(captured.body["stream"], true);
    }

    #[tokio::test]
    async fn anthropic_compatible_connection_test_surfaces_stream_error_once() {
        let response = concat!(
            "event: error\n",
            "data: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n"
        );
        let (endpoint, server) = spawn_json_capture_server("text/event-stream", response).await;
        let mut config = anthropic_compatible_test_request(endpoint).config;
        config.max_retries = Some(0);

        let error = test_connection_core(&config).await.unwrap_err();

        assert!(error.starts_with("[network] Anthropic stream error"));
        assert_eq!(error.matches("[network]").count(), 1);
        assert!(error.contains("overloaded_error: Overloaded"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn anthropic_compatible_connection_test_discovers_a_model_before_messages() {
        let (endpoint, server) = spawn_model_discovery_and_stream_server().await;
        let mut config = anthropic_compatible_test_request(endpoint).config;
        config.model.clear();

        let result = test_connection_core(&config).await.unwrap();

        assert!(result.success);
        assert_eq!(result.model_used, "discovered-model");
        let captured = server.await.unwrap();
        assert_eq!(captured.body["model"], "discovered-model");
        assert_eq!(captured.body["stream"], true);
    }

    #[tokio::test]
    async fn anthropic_compatible_stream_reuses_anthropic_event_parsing() {
        let response = concat!(
            "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"compatible stream\"}}\n\n",
            "data: [DONE]\n\n"
        );
        let (endpoint, server) = spawn_json_capture_server("text/event-stream", response).await;
        let request = anthropic_compatible_test_request(endpoint);
        let chunks = RefCell::new(Vec::new());

        stream("compatible-session", &request, &Notify::new(), |chunk| chunks.borrow_mut().push(chunk)).await.unwrap();

        let chunks = chunks.into_inner();
        assert_eq!(chunks[0].delta, "compatible stream");
        assert!(!chunks[0].done);
        assert!(chunks.last().unwrap().done);
        let captured = server.await.unwrap();
        assert_eq!(captured.body["model"], "gateway-model");
    }

    #[tokio::test]
    async fn anthropic_compatible_stream_surfaces_sse_error_event() {
        let response = concat!(
            "event: error\n",
            "data: {\"error\":{\"type\":\"rate_limit_error\",\"message\":\"Too many requests\"}}\n\n"
        );
        let (endpoint, server) = spawn_json_capture_server("text/event-stream", response).await;
        let mut request = anthropic_compatible_test_request(endpoint);
        request.config.max_retries = Some(0);
        let chunks = RefCell::new(Vec::new());

        let error = stream("compatible-session", &request, &Notify::new(), |chunk| chunks.borrow_mut().push(chunk))
            .await
            .unwrap_err();

        assert!(error.starts_with("[rateLimit]"));
        assert!(error.contains("rate_limit_error: Too many requests"));
        assert!(chunks.into_inner().is_empty());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn anthropic_compatible_tool_stream_reuses_anthropic_tool_events() {
        let response = concat!(
            "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":4}}}\n\n",
            "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"tool-1\",\"name\":\"get_tables\",\"input\":{}}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"schema\\\":\\\"public\\\"}\"}}\n\n",
            "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
            "data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":6}}\n\n",
            "data: [DONE]\n\n"
        );
        let (endpoint, server) = spawn_json_capture_server("text/event-stream", response).await;
        let request = anthropic_compatible_test_request(endpoint);
        let tools = [crate::agent_events::ToolDefinition {
            name: "get_tables".into(),
            description: "List tables".into(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": { "schema": { "type": "string" } }
            }),
            read_only: true,
            parallel_ok: true,
        }];

        let (calls, usage) =
            stream_with_tools(&request.config, &request, "compatible-session", &tools, &Notify::new(), |_| {})
                .await
                .unwrap();

        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "tool-1");
        assert_eq!(calls[0].name, "get_tables");
        assert_eq!(calls[0].arguments["schema"], "public");
        assert_eq!(usage.unwrap().input_tokens, 4);
        assert_eq!(server.await.unwrap().body["tools"][0]["name"], "get_tables");
    }

    #[tokio::test]
    async fn anthropic_compatible_tool_stream_surfaces_json_error_event() {
        let response =
            "data: {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"invalid x-api-key\"}}\n\n";
        let (endpoint, server) = spawn_json_capture_server("text/event-stream", response).await;
        let mut request = anthropic_compatible_test_request(endpoint);
        request.config.max_retries = Some(0);

        let error = stream_with_tools(&request.config, &request, "compatible-session", &[], &Notify::new(), |_| {})
            .await
            .unwrap_err();

        assert!(error.starts_with("[auth]"));
        assert!(error.contains("authentication_error: invalid x-api-key"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn claude_http_stream_strips_cli_context_suffix_without_beta_header() {
        let (endpoint, server) = spawn_json_capture_server("text/event-stream", "data: [DONE]\n\n").await;
        let request = claude_http_test_request(endpoint);
        let client = build_ai_http_client(&request.config, 10).unwrap();

        stream_claude(&client, "test", &request, &Notify::new(), &|_| {}).await.unwrap();
        assert_claude_http_request(server.await.unwrap());
    }

    #[tokio::test]
    async fn claude_http_tool_stream_strips_cli_context_suffix_without_beta_header() {
        let (endpoint, server) = spawn_json_capture_server("text/event-stream", "data: [DONE]\n\n").await;
        let request = claude_http_test_request(endpoint);
        let client = build_ai_http_client(&request.config, 10).unwrap();
        let tools = [crate::agent_events::ToolDefinition {
            name: "get_tables".into(),
            description: "List tables".into(),
            parameters: serde_json::json!({ "type": "object", "properties": {} }),
            read_only: true,
            parallel_ok: true,
        }];

        stream_claude_with_tools(&client, "test", &request, &tools, &Notify::new(), &|_| {}).await.unwrap();
        assert_claude_http_request(server.await.unwrap());
    }

    /// Reproduce the "Unknown tool:" bug: some OpenAI-compatible providers
    /// (e.g. GLM via proxy) re-send the `id` field in every tool-call delta.
    /// The second delta carries `id` but omits `function.name`, so the OpenAI
    /// parser emits a second ToolCallStart with an empty name. The
    /// accumulator's `insert` then overwrites the previously-correct name.
    #[test]
    fn accumulator_preserves_name_when_provider_resends_id() {
        let mut acc = StreamingToolCallAccumulator::new();
        let noop = |_chunk| {};

        // First chunk: id + name present (standard OpenAI first delta)
        acc.process(
            StreamToolEvent::ToolCallStart { index: 0, id: "call_1".to_string(), name: "get_columns".to_string() },
            &noop,
        );
        acc.process(StreamToolEvent::ToolCallDelta { index: 0, fragment: "{\"table\":".to_string() }, &noop);

        // Second chunk: provider re-sends `id` but omits `function.name`.
        // The OpenAI parser sees `id` is Some and emits ToolCallStart with
        // name = "" (from unwrap_or_default()).
        acc.process(StreamToolEvent::ToolCallStart { index: 0, id: "call_1".to_string(), name: String::new() }, &noop);
        acc.process(StreamToolEvent::ToolCallDelta { index: 0, fragment: "\"record_trip_id_t\"}".to_string() }, &noop);

        let calls = acc.finalize();
        assert_eq!(calls.len(), 1, "expected exactly one accumulated tool call");
        assert_eq!(
            calls[0].name, "get_columns",
            "tool name was wiped to empty by a re-sent ToolCallStart — this is the \"Unknown tool:\" bug"
        );
        assert_eq!(calls[0].arguments["table"], "record_trip_id_t", "arguments were reset by a re-sent ToolCallStart");
    }

    #[test]
    fn gemini_tool_call_replays_provider_payload_unchanged() {
        let response_part = serde_json::json!({
            "functionCall": {
                "name": "list_tables",
                "args": { "schema": "public" }
            },
            "thoughtSignature": "encrypted-signature"
        });
        let accumulator = RefCell::new(StreamingToolCallAccumulator::new());
        let model_parts = vec![response_part.clone()];

        assert_eq!(
            emit_gemini_tool_call_parts(&model_parts, &|event| {
                accumulator.borrow_mut().process(event, &|_| {});
            }),
            1
        );

        let calls = accumulator.into_inner().finalize();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "list_tables");
        assert_eq!(calls[0].arguments, serde_json::json!({ "schema": "public" }));
        assert_eq!(calls[0].provider_payload.as_ref(), Some(&serde_json::json!({ "model_parts": model_parts })));

        let contents = build_gemini_contents(&[
            AiMessage {
                role: "assistant".to_string(),
                content: String::new(),
                images: Vec::new(),
                tool_call_id: None,
                tool_calls: vec![ToolCallRef {
                    id: calls[0].id.clone(),
                    name: calls[0].name.clone(),
                    arguments: calls[0].arguments.clone(),
                    provider_payload: calls[0].provider_payload.clone(),
                }],
            },
            AiMessage {
                role: "tool".to_string(),
                content: "users".to_string(),
                images: Vec::new(),
                tool_call_id: Some(calls[0].id.clone()),
                tool_calls: Vec::new(),
            },
        ]);

        assert_eq!(contents[0]["role"], "model");
        assert_eq!(contents[0]["parts"][0], response_part);
        assert_eq!(contents[1]["parts"][0]["functionResponse"]["name"], "list_tables");
    }

    #[test]
    fn gemini_tool_call_replays_parts_accumulated_across_stream_events() {
        let first_event = serde_json::json!({
            "candidates": [{
                "content": {
                    "parts": [{
                        "thought": true,
                        "text": "planning",
                        "thoughtSignature": "encrypted-signature"
                    }]
                }
            }]
        });
        let second_event = serde_json::json!({
            "candidates": [{
                "content": {
                    "parts": [{
                        "functionCall": {
                            "name": "list_tables",
                            "args": { "schema": "public" }
                        }
                    }]
                }
            }]
        });
        let mut model_parts = Vec::new();
        append_gemini_model_parts(&first_event, &mut model_parts);
        append_gemini_model_parts(&second_event, &mut model_parts);
        let accumulator = RefCell::new(StreamingToolCallAccumulator::new());

        assert_eq!(
            emit_gemini_tool_call_parts(&model_parts, &|event| {
                accumulator.borrow_mut().process(event, &|_| {});
            }),
            1
        );

        let calls = accumulator.into_inner().finalize();
        let contents = build_gemini_contents(&[AiMessage {
            role: "assistant".to_string(),
            content: "planning".to_string(),
            images: Vec::new(),
            tool_call_id: None,
            tool_calls: vec![ToolCallRef {
                id: calls[0].id.clone(),
                name: calls[0].name.clone(),
                arguments: calls[0].arguments.clone(),
                provider_payload: calls[0].provider_payload.clone(),
            }],
        }]);

        assert_eq!(contents[0]["parts"], serde_json::Value::Array(model_parts));
    }

    #[test]
    fn gemini_parallel_tool_calls_replay_model_parts_once() {
        let model_parts = vec![
            serde_json::json!({ "thought": true, "thoughtSignature": "encrypted-signature" }),
            serde_json::json!({ "functionCall": { "name": "list_tables", "args": { "schema": "public" } } }),
            serde_json::json!({ "functionCall": { "name": "get_columns", "args": { "table": "users" } } }),
        ];
        let accumulator = RefCell::new(StreamingToolCallAccumulator::new());
        assert_eq!(
            emit_gemini_tool_call_parts(&model_parts, &|event| {
                accumulator.borrow_mut().process(event, &|_| {});
            }),
            2
        );
        let calls = accumulator.into_inner().finalize();

        let contents = build_gemini_contents(&[AiMessage {
            role: "assistant".to_string(),
            content: String::new(),
            images: Vec::new(),
            tool_call_id: None,
            tool_calls: calls
                .iter()
                .map(|call| ToolCallRef {
                    id: call.id.clone(),
                    name: call.name.clone(),
                    arguments: call.arguments.clone(),
                    provider_payload: call.provider_payload.clone(),
                })
                .collect(),
        }]);

        assert_eq!(contents[0]["parts"], serde_json::Value::Array(model_parts));
        assert_eq!(contents[0]["parts"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn gemini_incomplete_stream_does_not_emit_partial_tool_calls() {
        let event = serde_json::json!({
            "candidates": [{
                "content": {
                    "parts": [{
                        "functionCall": {
                            "name": "list_tables",
                            "args": { "schema": "public" }
                        }
                    }]
                }
            }]
        });
        let mut model_parts = Vec::new();
        append_gemini_model_parts(&event, &mut model_parts);
        let accumulator = StreamingToolCallAccumulator::new();

        assert_eq!(model_parts.len(), 1);
        assert!(accumulator.finalize().is_empty());
    }

    #[test]
    fn gemini_tool_call_without_provider_payload_uses_canonical_part() {
        let contents = build_gemini_contents(&[AiMessage {
            role: "assistant".to_string(),
            content: String::new(),
            images: Vec::new(),
            tool_call_id: None,
            tool_calls: vec![ToolCallRef {
                id: "gemini-tc-list_tables-0".to_string(),
                name: "list_tables".to_string(),
                arguments: serde_json::json!({ "schema": "public" }),
                provider_payload: None,
            }],
        }]);

        assert_eq!(
            contents[0]["parts"][0],
            serde_json::json!({
                "functionCall": {
                    "name": "list_tables",
                    "args": { "schema": "public" }
                }
            })
        );
    }

    #[test]
    fn stream_line_decoder_preserves_split_multibyte_utf8() {
        let text = "\u{8bf4}\u{660e}";
        let json = serde_json::json!({ "delta": text }).to_string();
        let line = format!("data: {json}\n");
        let bytes = line.as_bytes();
        let split = bytes.iter().position(|byte| *byte >= 0x80).unwrap() + 1;
        let mut buffer = Vec::new();

        buffer.extend_from_slice(&bytes[..split]);
        assert_eq!(drain_next_stream_line(&mut buffer).unwrap(), None);

        buffer.extend_from_slice(&bytes[split..]);
        let decoded = drain_next_stream_line(&mut buffer).unwrap().unwrap();
        let payload = stream_data_payload(&decoded).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(payload).unwrap();

        assert_eq!(parsed["delta"].as_str(), Some(text));
        assert!(!decoded.contains('\u{fffd}'));
    }

    #[tokio::test]
    async fn gemini_connection_probe_reports_thinking_token_exhaustion() {
        let event = serde_json::json!({
            "candidates": [{ "finishReason": "MAX_TOKENS" }],
            "usageMetadata": {
                "promptTokenCount": 5,
                "candidatesTokenCount": 0,
                "thoughtsTokenCount": 256,
                "totalTokenCount": 261
            }
        });
        let stream = futures::stream::iter([Ok::<_, reqwest::Error>(bytes::Bytes::from(format!("data: {event}\n\n")))]);

        let error =
            measure_first_stream_chunk(stream, std::time::Instant::now(), false, true, false, &[]).await.unwrap_err();

        assert!(error.contains("finishReason=MAX_TOKENS"));
        assert!(error.contains("thoughts=256"));
        assert!(error.contains("thinking tokens"));
        assert_eq!(classify_error(&error), "tokenLimit");
    }

    #[tokio::test]
    async fn gemini_connection_probe_reports_prompt_safety_block() {
        let event = serde_json::json!({
            "promptFeedback": {
                "blockReason": "SAFETY",
                "safetyRatings": [{
                    "category": "HARM_CATEGORY_DANGEROUS_CONTENT",
                    "probability": "HIGH",
                    "blocked": true
                }]
            }
        });
        let stream = futures::stream::iter([Ok::<_, reqwest::Error>(bytes::Bytes::from(format!("data: {event}\n\n")))]);

        let error =
            measure_first_stream_chunk(stream, std::time::Instant::now(), false, true, false, &[]).await.unwrap_err();

        assert!(error.contains("blockReason=SAFETY"));
        assert!(error.contains("HARM_CATEGORY_DANGEROUS_CONTENT:HIGH:blocked"));
        assert_eq!(classify_error(&error), "safety");
    }

    #[tokio::test]
    async fn transport_errors_do_not_expose_request_query_parameters() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let secret = "gemini-secret-key";
        let error = reqwest::Client::new()
            .get(format!("http://127.0.0.1:{port}/models?key={secret}"))
            .send()
            .await
            .unwrap_err();

        assert!(error.url().is_some_and(|url| url.as_str().contains(secret)));
        let message = format_request_error("Gemini", error);
        assert!(!message.contains(secret));
        assert!(!message.contains("?key="));
        // The failure is tagged for classification and carries the source chain
        // that `reqwest::Error`'s `Display` alone never exposed (#8658).
        assert!(message.starts_with("[network] Gemini request failed: "), "unexpected shape: {message}");
        assert!(message.contains(" -> "), "cause chain missing: {message}");
        assert!(is_retryable_error(&message), "transport failure must be retryable: {message}");
    }

    #[tokio::test]
    async fn connection_probe_distinguishes_empty_body_from_non_sse_proxy_response() {
        let empty = futures::stream::empty::<Result<bytes::Bytes, reqwest::Error>>();
        let empty_error =
            measure_first_stream_chunk(empty, std::time::Instant::now(), false, true, false, &[]).await.unwrap_err();
        assert!(empty_error.contains("response body was empty"));
        assert!(empty_error.contains("endpoint or proxy"));
        assert_eq!(classify_error(&empty_error), "emptyResponse");

        let proxy = futures::stream::iter([Ok::<_, reqwest::Error>(bytes::Bytes::from_static(b"proxy response"))]);
        let proxy_error =
            measure_first_stream_chunk(proxy, std::time::Instant::now(), false, true, false, &[]).await.unwrap_err();
        assert!(proxy_error.contains("14 bytes but no SSE data events"));
        assert!(proxy_error.contains("proxy streaming support"));
        assert_eq!(classify_error(&proxy_error), "emptyResponse");
    }

    #[tokio::test]
    async fn connection_probe_accepts_final_sse_line_without_newline() {
        let event = serde_json::json!({
            "candidates": [{ "content": { "parts": [{ "text": "OK" }] } }]
        });
        let stream = futures::stream::iter([Ok::<_, reqwest::Error>(bytes::Bytes::from(format!("data: {event}")))]);

        let (_, text) =
            measure_first_stream_chunk(stream, std::time::Instant::now(), false, true, false, &[]).await.unwrap();

        assert_eq!(text, "OK");
    }

    #[test]
    fn classifies_server_errors_and_empty_bodies_for_gateway_failures() {
        // 自建网关/代理返回 5xx 且 body 为空：应指向服务端，而不是笼统的 unknown
        assert_eq!(classify_error("API error (HTTP 500: empty response body)"), "serverError");
        // 502/503 是传输层形态，保持既有 network 分类（可重试），不被 serverError 抢走
        assert_eq!(classify_error("HTTP 502 Bad Gateway"), "network");
        assert_eq!(classify_error("status 503 service unavailable"), "network");
        // 5xx 之前的既有分类优先（429 仍是限流、504 仍是超时）
        assert_eq!(classify_error("HTTP 429: empty response body"), "rateLimit");
        assert_eq!(classify_error("HTTP 504: gateway timeout"), "timeout");
        // HTTP 成功但 body 为空：emptyResponse（两种语序都要命中）
        assert_eq!(classify_error("AI stream response body was empty after HTTP success"), "emptyResponse");
        assert_eq!(classify_error("empty response body"), "emptyResponse");
    }

    #[test]
    fn classifies_google_api_error_codes() {
        assert_eq!(classify_error("HTTP 403: API_KEY_INVALID"), "auth");
        assert_eq!(classify_error("HTTP 404: model is not supported for generateContent"), "modelNotFound");
        assert_eq!(classify_error("HTTP 429: RESOURCE_EXHAUSTED quota exceeded"), "rateLimit");
    }

    #[test]
    fn ai_config_proxy_fields_default_for_legacy_config() {
        let config: AiConfig = serde_json::from_value(serde_json::json!({
            "provider": "openai",
            "apiKey": "key",
            "endpoint": "https://api.openai.com/v1/chat/completions",
            "model": "gpt-4o",
            "apiStyle": "completions"
        }))
        .unwrap();

        assert!(!config.proxy_enabled);
        assert_eq!(config.proxy_url, "");
        assert!(!config.skip_tls_verify);
        assert!(config.enable_thinking);
        assert_eq!(config.auth_method, AiAuthMethod::ApiKey);
        assert!(config.claude_code_cli_path.is_none());
        assert!(config.claude_code_cli_env.is_empty());
        assert!(config.codex_cli_env.is_empty());
        assert!(config.pi_agent_cli_path.is_none());
        assert!(config.pi_agent_cli_env.is_empty());
        assert!(config.opencode_cli_path.is_none());
        assert!(config.opencode_cli_env.is_empty());
        assert!(config.opencode_cli_version.is_none());
        assert!(config.cursor_cli_path.is_none());
        assert!(config.cursor_cli_env.is_empty());
        assert!(config.codebuddy_cli_path.is_none());
        assert!(config.codebuddy_cli_env.is_empty());
        assert!(config.qoder_cli_path.is_none());
        assert!(config.qoder_cli_env.is_empty());
    }

    #[test]
    fn ai_http_client_rejects_invalid_proxy_url() {
        let config = AiConfig {
            provider: AiProvider::Openai,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://api.openai.com/v1/chat/completions".to_string(),
            model: "gpt-4o".to_string(),
            models: Vec::new(),
            api_style: AiApiStyle::Completions,
            custom_headers: Default::default(),
            proxy_enabled: true,
            proxy_url: "not a proxy url".to_string(),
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
        };

        let err = build_ai_http_client(&config, 1).unwrap_err();

        assert!(err.contains("Invalid AI proxy URL"));
    }

    #[test]
    fn ai_http_client_accepts_proxy_host_port_without_scheme() {
        let config = AiConfig {
            provider: AiProvider::Openai,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://api.openai.com/v1/chat/completions".to_string(),
            model: "gpt-4o".to_string(),
            models: Vec::new(),
            api_style: AiApiStyle::Completions,
            custom_headers: Default::default(),
            proxy_enabled: true,
            proxy_url: "127.0.0.1:7890".to_string(),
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
        };

        build_ai_http_client(&config, 1).unwrap();
    }

    #[test]
    fn ai_http_client_accepts_skip_tls_verify() {
        let mut config: AiConfig = serde_json::from_value(serde_json::json!({
            "provider": "custom",
            "apiKey": "key",
            "endpoint": "https://ai.private-ca.internal/v1",
            "model": "my-model",
            "apiStyle": "completions"
        }))
        .unwrap();
        assert!(!config.skip_tls_verify);

        config.skip_tls_verify = true;

        build_ai_http_client(&config, 1).unwrap();
    }

    #[test]
    fn ai_http_client_identifies_loopback_endpoints() {
        for (endpoint, expected) in [
            ("http://localhost:3456/v1", true),
            ("http://LOCALHOST:3456/v1", true),
            ("http://127.0.0.1:3456/v1", true),
            ("http://127.12.34.56:3456/v1", true),
            ("http://[::1]:3456/v1", true),
            ("http://192.168.1.2:3456/v1", false),
            ("http://10.0.0.1:3456/v1", false),
            ("http://[fd00::1]:3456/v1", false),
            ("https://api.example.com/v1", false),
            ("http://localhost.example.com/v1", false),
            ("invalid endpoint", false),
        ] {
            let config: AiConfig = serde_json::from_value(serde_json::json!({
                "provider": "openai-compatible", "endpoint": endpoint
            }))
            .unwrap();
            assert_eq!(super::ai_endpoint_is_loopback(&config), expected, "{endpoint}");
        }
    }

    #[test]
    fn ai_http_client_bypasses_proxy_for_loopback_endpoint() {
        let config = AiConfig {
            provider: AiProvider::OpenaiCompatible,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "http://127.0.0.1:3456/v1".to_string(),
            model: "gpt-4o".to_string(),
            models: Vec::new(),
            api_style: AiApiStyle::Completions,
            custom_headers: Default::default(),
            proxy_enabled: true,
            proxy_url: "not a proxy url".to_string(),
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
        };

        build_ai_http_client(&config, 1).unwrap();
    }

    #[test]
    fn resolves_gemini_and_ollama_endpoints() {
        let gemini = AiConfig {
            provider: AiProvider::Gemini,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::ApiKey,
            endpoint: "https://generativelanguage.googleapis.com".to_string(),
            model: "gemini-1.5-pro".to_string(),
            models: Vec::new(),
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
        };

        assert_eq!(
            resolve_endpoint(&gemini),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-pro:generateContent"
        );
        assert_eq!(
            resolve_gemini_stream_endpoint(&gemini),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-pro:streamGenerateContent"
        );

        let ollama = AiConfig {
            provider: AiProvider::Ollama,
            api_key: String::new(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "http://localhost:11434/v1".to_string(),
            model: "llama3.1".to_string(),
            models: Vec::new(),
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
        };

        assert_eq!(resolve_endpoint(&ollama), "http://localhost:11434/v1/chat/completions");
        assert!(validate_config(&ollama).is_ok());
    }

    #[test]
    fn allows_empty_api_keys_only_for_self_hosted_providers() {
        let base = AiConfig {
            provider: AiProvider::OpenaiCompatible,
            api_key: String::new(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "http://localhost:8080/v1".to_string(),
            model: "local-model".to_string(),
            models: Vec::new(),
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
        };

        for provider in
            [AiProvider::Ollama, AiProvider::AnthropicCompatible, AiProvider::OpenaiCompatible, AiProvider::Custom]
        {
            let config = AiConfig { max_output_tokens: None, provider, ..base.clone() };
            assert!(validate_config(&config).is_ok());
            assert!(validate_model_list_config(&config).is_ok());
            assert!(maybe_bearer_headers(&config).unwrap().get(AUTHORIZATION).is_none());
        }

        for (provider, official_endpoint) in [
            (AiProvider::Claude, "https://api.anthropic.com/v1/messages"),
            (AiProvider::Openai, "https://api.openai.com/v1/chat/completions"),
            (AiProvider::Gemini, "https://generativelanguage.googleapis.com"),
            (AiProvider::Deepseek, "https://api.deepseek.com/v1"),
            (AiProvider::Kimi, "https://api.kimi.com/coding/"),
            (AiProvider::Qwen, "https://dashscope.aliyuncs.com/compatible-mode/v1"),
            (AiProvider::Zhipu, "https://open.bigmodel.cn/api/paas/v4"),
            (AiProvider::MiniMax, "https://api.minimax.io/v1"),
        ] {
            let official = AiConfig {
                max_output_tokens: None,
                provider: provider.clone(),
                endpoint: official_endpoint.to_string(),
                ..base.clone()
            };
            assert_eq!(validate_config(&official).unwrap_err(), "API key is required");
            assert_eq!(validate_model_list_config(&official).unwrap_err(), "API key is required");

            // Custom / self-hosted endpoints pointed to by built-in providers must allow keyless access (#17136).
            let custom = AiConfig { max_output_tokens: None, provider, ..base.clone() };
            assert!(validate_config(&custom).is_ok());
            assert!(validate_model_list_config(&custom).is_ok());
            assert!(maybe_bearer_headers(&custom).unwrap().get(AUTHORIZATION).is_none());
        }

        for partner_endpoint in [
            "https://apinebula.ai/v1",
            "https://apinebula.ai/v1/chat/completions",
            "https://api.modelgo.ai/v1",
            "https://www.packyapi.ai/v1",
        ] {
            let partner = AiConfig {
                max_output_tokens: None,
                provider: AiProvider::OpenaiCompatible,
                endpoint: partner_endpoint.to_string(),
                ..base.clone()
            };
            assert_eq!(validate_config(&partner).unwrap_err(), "API key is required");
            assert_eq!(validate_model_list_config(&partner).unwrap_err(), "API key is required");
        }
    }

    #[test]
    fn ai_api_key_policy_matches_shared_conformance_cases() {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct PolicyCase {
            provider: String,
            endpoint: String,
            requires_api_key: bool,
        }

        let cases: Vec<PolicyCase> =
            serde_json::from_str(include_str!("../tests/ai-api-key-policy-cases.json")).unwrap();
        assert!(!cases.is_empty());

        for case in cases {
            assert_eq!(
                provider_endpoint_requires_api_key(&case.provider, &case.endpoint),
                case.requires_api_key,
                "provider={} endpoint={}",
                case.provider,
                case.endpoint
            );

            if let Ok(provider) = serde_json::from_value::<AiProvider>(serde_json::json!(case.provider)) {
                let config = AiConfig {
                    api_key: String::new(),
                    endpoint: case.endpoint.clone(),
                    model: "test-model".to_string(),
                    ..test_config(provider)
                };
                assert_eq!(
                    config_requires_api_key(&config),
                    case.requires_api_key,
                    "config_requires_api_key mismatch for provider={} endpoint={}",
                    case.provider,
                    case.endpoint
                );
                if case.requires_api_key {
                    assert_eq!(
                        validate_config(&config).unwrap_err(),
                        "API key is required",
                        "validate_config must require key for provider={} endpoint={}",
                        case.provider,
                        case.endpoint
                    );
                    assert_eq!(
                        validate_model_list_config(&config).unwrap_err(),
                        "API key is required",
                        "validate_model_list_config must require key for provider={} endpoint={}",
                        case.provider,
                        case.endpoint
                    );
                } else if !case.endpoint.trim().is_empty() {
                    assert!(
                        validate_config(&config).is_ok(),
                        "validate_config must allow keyless provider={} endpoint={}",
                        case.provider,
                        case.endpoint
                    );
                    assert!(
                        validate_model_list_config(&config).is_ok(),
                        "validate_model_list_config must allow keyless provider={} endpoint={}",
                        case.provider,
                        case.endpoint
                    );
                }
            }
        }
    }

    #[test]
    fn ai_api_key_policy_classifies_all_rust_providers_without_overlap_or_empty_official_hosts() {
        let all_providers = [
            AiProvider::Claude,
            AiProvider::AnthropicCompatible,
            AiProvider::Openai,
            AiProvider::Gemini,
            AiProvider::Deepseek,
            AiProvider::Kimi,
            AiProvider::Qwen,
            AiProvider::Zhipu,
            AiProvider::MiniMax,
            AiProvider::Ollama,
            AiProvider::OpenaiCompatible,
            AiProvider::CodexCli,
            AiProvider::ClaudeCodeCli,
            AiProvider::PiAgentCli,
            AiProvider::OpenCodeCli,
            AiProvider::CursorCli,
            AiProvider::GrokCli,
            AiProvider::CodeBuddyCli,
            AiProvider::QoderCli,
            AiProvider::Custom,
        ];

        assert!(AI_API_KEY_POLICY.default_unknown_provider_requires_api_key);
        assert!(!AI_API_KEY_POLICY.partner_preset_hosts.is_empty());

        for provider in all_providers {
            let id = provider.as_str();
            let in_cli = AI_API_KEY_POLICY.cli_providers.iter().any(|entry| entry == id);
            let in_custom = AI_API_KEY_POLICY.custom_endpoint_providers.iter().any(|entry| entry == id);
            let in_official = AI_API_KEY_POLICY.official_provider_hosts.contains_key(id);
            let memberships = usize::from(in_cli) + usize::from(in_custom) + usize::from(in_official);
            assert_eq!(memberships, 1, "provider `{id}` must belong to exactly one policy category");
        }

        for (provider, hosts) in &AI_API_KEY_POLICY.official_provider_hosts {
            assert!(!hosts.is_empty(), "officialProviderHosts.{provider} must not be empty");
        }
    }

    #[test]
    fn ai_api_key_policy_fails_closed_for_empty_official_hosts_and_unknown_providers() {
        let policy = AiApiKeyPolicy {
            default_unknown_provider_requires_api_key: true,
            cli_providers: vec!["codex-cli".to_string()],
            custom_endpoint_providers: vec!["openai-compatible".to_string()],
            official_provider_hosts: HashMap::from([
                ("empty-hosts-cloud".to_string(), Vec::new()),
                ("blank-hosts-cloud".to_string(), vec!["   ".to_string(), "...".to_string()]),
            ]),
            partner_preset_hosts: vec!["apinebula.ai".to_string()],
        };

        assert!(policy.requires_api_key("empty-hosts-cloud", "http://localhost:8080/v1"));
        assert!(policy.requires_api_key("blank-hosts-cloud", "http://localhost:8080/v1"));
        assert!(policy.requires_api_key("unknown-provider", "http://localhost:8080/v1"));
        assert!(policy.requires_api_key("unknown-provider", ""));
        assert!(!policy.requires_api_key("codex-cli", "https://apinebula.ai/v1"));
        assert!(policy.requires_api_key("openai-compatible", "https://apinebula.ai/v1"));
        assert!(!policy.requires_api_key("openai-compatible", "http://localhost:8080/v1"));
    }

    #[test]
    fn resolves_model_list_endpoints_from_base_and_completion_urls() {
        let openai = AiConfig {
            provider: AiProvider::Openai,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://api.openai.com/v1/chat/completions".to_string(),
            model: String::new(),
            models: Vec::new(),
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
        };
        assert_eq!(resolve_model_list_endpoint(&openai).unwrap(), "https://api.openai.com/v1/models");

        let claude = AiConfig {
            provider: AiProvider::Claude,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::ApiKey,
            endpoint: "https://api.anthropic.com/v1/messages".to_string(),
            model: String::new(),
            models: Vec::new(),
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
        };
        assert_eq!(resolve_model_list_endpoint(&claude).unwrap(), "https://api.anthropic.com/v1/models");
    }

    #[test]
    fn custom_anthropic_messages_style_uses_claude_endpoints() {
        let config = AiConfig {
            provider: AiProvider::Custom,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::ApiKey,
            endpoint: "https://gateway.example.com/anthropic/v1".to_string(),
            model: "claude-sonnet-4-20250514".to_string(),
            models: Vec::new(),
            api_style: AiApiStyle::AnthropicMessages,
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
        };

        assert!(uses_anthropic_messages_api(&config));
        assert_eq!(resolve_endpoint(&config), "https://gateway.example.com/anthropic/v1/messages");
        assert_eq!(resolve_model_list_endpoint(&config).unwrap(), "https://gateway.example.com/anthropic/v1/models");

        let full_messages = AiConfig {
            max_output_tokens: None,
            endpoint: "https://gateway.example.com/anthropic/v1/messages".to_string(),
            ..config.clone()
        };
        assert_eq!(resolve_endpoint(&full_messages), "https://gateway.example.com/anthropic/v1/messages");
        assert_eq!(
            resolve_model_list_endpoint(&full_messages).unwrap(),
            "https://gateway.example.com/anthropic/v1/models"
        );

        let bare_origin =
            AiConfig { max_output_tokens: None, endpoint: "https://gateway.example.com".to_string(), ..config.clone() };
        assert_eq!(resolve_endpoint(&bare_origin), "https://gateway.example.com/v1/messages");
        assert_eq!(resolve_model_list_endpoint(&bare_origin).unwrap(), "https://gateway.example.com/v1/models");

        let kimi_coding = AiConfig {
            max_output_tokens: None,
            endpoint: "https://api.kimi.com/coding/".to_string(),
            model: "kimi-for-coding".to_string(),
            ..config.clone()
        };
        assert_eq!(resolve_endpoint(&kimi_coding), "https://api.kimi.com/coding/v1/messages");
        assert_eq!(resolve_model_list_endpoint(&kimi_coding).unwrap(), "https://api.kimi.com/coding/v1/models");
    }

    #[test]
    fn anthropic_compatible_provider_uses_fixed_messages_endpoints_and_round_trips() {
        let config = anthropic_compatible_test_request("https://gateway.example.com".to_string()).config;

        assert!(uses_anthropic_messages_api(&config));
        assert_eq!(resolve_endpoint(&config), "https://gateway.example.com/v1/messages");
        assert_eq!(resolve_model_list_endpoint(&config).unwrap(), "https://gateway.example.com/v1/models");

        let v1 = AiConfig {
            max_output_tokens: None,
            endpoint: "https://gateway.example.com/v1".to_string(),
            ..config.clone()
        };
        assert_eq!(resolve_endpoint(&v1), "https://gateway.example.com/v1/messages");

        let nested = AiConfig {
            max_output_tokens: None,
            endpoint: "https://gateway.example.com/anthropic/v1/messages".to_string(),
            ..config.clone()
        };
        assert_eq!(resolve_endpoint(&nested), "https://gateway.example.com/anthropic/v1/messages");
        assert_eq!(resolve_model_list_endpoint(&nested).unwrap(), "https://gateway.example.com/anthropic/v1/models");

        let dashscope = AiConfig {
            max_output_tokens: None,
            endpoint: "https://dashscope-intl.aliyuncs.com/apps/anthropic".to_string(),
            ..config.clone()
        };
        assert_eq!(resolve_endpoint(&dashscope), "https://dashscope-intl.aliyuncs.com/apps/anthropic/v1/messages");
        assert_eq!(
            resolve_model_list_endpoint(&dashscope).unwrap(),
            "https://dashscope-intl.aliyuncs.com/apps/anthropic/v1/models"
        );

        let provider_json = serde_json::to_string(&AiProvider::AnthropicCompatible).unwrap();
        assert_eq!(provider_json, r#""anthropic-compatible""#);
        assert!(matches!(serde_json::from_str::<AiProvider>(&provider_json).unwrap(), AiProvider::AnthropicCompatible));
    }

    #[test]
    fn minimax_provider_uses_openai_compatible_endpoints_and_round_trips() {
        let config = AiConfig {
            provider: AiProvider::MiniMax,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://api.minimax.io/v1".to_string(),
            model: "MiniMax-M3".to_string(),
            models: Vec::new(),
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
        };

        assert!(!uses_anthropic_messages_api(&config));
        assert_eq!(resolve_endpoint(&config), "https://api.minimax.io/v1/chat/completions");
        assert_eq!(resolve_model_list_endpoint(&config).unwrap(), "https://api.minimax.io/v1/models");
        assert!(config_requires_api_key(&config));

        let china =
            AiConfig { max_output_tokens: None, endpoint: "https://api.minimaxi.com/v1".to_string(), ..config.clone() };
        assert_eq!(resolve_endpoint(&china), "https://api.minimaxi.com/v1/chat/completions");
        assert_eq!(resolve_model_list_endpoint(&china).unwrap(), "https://api.minimaxi.com/v1/models");

        let no_key = AiConfig { max_output_tokens: None, api_key: String::new(), ..config.clone() };
        assert_eq!(validate_config(&no_key).unwrap_err(), "API key is required");

        let responses = AiConfig { max_output_tokens: None, api_style: AiApiStyle::Responses, ..config.clone() };
        assert_eq!(
            validate_config(&responses).unwrap_err(),
            "MiniMax currently supports the Chat Completions API style in DBX; select Completions and retry"
        );

        let provider_json = serde_json::to_string(&AiProvider::MiniMax).unwrap();
        assert_eq!(provider_json, r#""minimax""#);
        assert!(matches!(serde_json::from_str::<AiProvider>(&provider_json).unwrap(), AiProvider::MiniMax));
    }

    #[test]
    fn kimi_provider_uses_openai_compatible_endpoints_and_requires_an_api_key() {
        let config = AiConfig {
            max_output_tokens: None,
            provider: AiProvider::Kimi,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://api.moonshot.cn/v1".to_string(),
            model: "kimi-k2.5".to_string(),
            ..test_config(AiProvider::Kimi)
        };

        assert_eq!(resolve_endpoint(&config), "https://api.moonshot.cn/v1/chat/completions");
        assert_eq!(resolve_model_list_endpoint(&config).unwrap(), "https://api.moonshot.cn/v1/models");
        assert!(config_requires_api_key(&config));
        assert_eq!(
            validate_config(&AiConfig { api_key: String::new(), ..config.clone() }).unwrap_err(),
            "API key is required"
        );

        let provider_json = serde_json::to_string(&AiProvider::Kimi).unwrap();
        assert_eq!(provider_json, r#""kimi""#);
        assert!(matches!(serde_json::from_str::<AiProvider>(&provider_json).unwrap(), AiProvider::Kimi));
    }

    #[test]
    fn auto_adds_v1_to_openai_compatible_endpoints() {
        // Endpoint without /v1 — auto add
        let config = AiConfig {
            provider: AiProvider::OpenaiCompatible,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://api.example.com".to_string(),
            model: "test-model".to_string(),
            models: Vec::new(),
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
        };
        assert_eq!(resolve_endpoint(&config), "https://api.example.com/v1/chat/completions");
        assert_eq!(resolve_model_list_endpoint(&config).unwrap(), "https://api.example.com/v1/models");

        // Endpoint with /v1 already present — no change
        let config_v1 =
            AiConfig { max_output_tokens: None, endpoint: "https://api.example.com/v1".to_string(), ..config.clone() };
        assert_eq!(resolve_endpoint(&config_v1), "https://api.example.com/v1/chat/completions");
        assert_eq!(resolve_model_list_endpoint(&config_v1).unwrap(), "https://api.example.com/v1/models");

        // Endpoint with /v2 — no change
        let config_v2 =
            AiConfig { max_output_tokens: None, endpoint: "https://api.example.com/v2".to_string(), ..config.clone() };
        assert_eq!(resolve_endpoint(&config_v2), "https://api.example.com/v2/chat/completions");

        // An explicit OpenAI-style path follows the selected API style, so a
        // Responses payload can never be posted to the chat route (and vice
        // versa) — the misconfiguration behind the reported connection failure.
        let explicit_chat = AiConfig {
            max_output_tokens: None,
            endpoint: "https://api.example.com/v1/chat/completions".to_string(),
            ..config.clone()
        };
        assert_eq!(resolve_endpoint(&explicit_chat), "https://api.example.com/v1/chat/completions");
        let explicit_chat_responses = AiConfig { api_style: AiApiStyle::Responses, ..explicit_chat.clone() };
        assert_eq!(resolve_endpoint(&explicit_chat_responses), "https://api.example.com/v1/responses");

        let explicit_responses = AiConfig {
            max_output_tokens: None,
            api_style: AiApiStyle::Responses,
            endpoint: "https://api.example.com/v1/responses".to_string(),
            ..config.clone()
        };
        assert_eq!(resolve_endpoint(&explicit_responses), "https://api.example.com/v1/responses");
        let explicit_responses_completions =
            AiConfig { api_style: AiApiStyle::Completions, ..explicit_responses.clone() };
        assert_eq!(resolve_endpoint(&explicit_responses_completions), "https://api.example.com/v1/chat/completions");

        // `/messages` is not an OpenAI route, so it is kept verbatim.
        let explicit_messages = AiConfig {
            max_output_tokens: None,
            endpoint: "https://api.example.com/v1/messages".to_string(),
            ..config.clone()
        };
        assert_eq!(resolve_endpoint(&explicit_messages), "https://api.example.com/v1/messages");

        // Full path already specified — no change
        let config_full = AiConfig {
            max_output_tokens: None,
            endpoint: "https://api.openai.com/v1/chat/completions".to_string(),
            ..config.clone()
        };
        assert_eq!(resolve_endpoint(&config_full), "https://api.openai.com/v1/chat/completions");

        // Responses API style with /v1 missing
        let config_responses = AiConfig { max_output_tokens: None, api_style: AiApiStyle::Responses, ..config.clone() };
        assert_eq!(resolve_endpoint(&config_responses), "https://api.example.com/v1/responses");

        // Ollama preset already has /v1 — no change
        let ollama = AiConfig {
            max_output_tokens: None,
            provider: AiProvider::Ollama,
            endpoint: "http://localhost:11434/v1".to_string(),
            ..config.clone()
        };
        assert_eq!(resolve_endpoint(&ollama), "http://localhost:11434/v1/chat/completions");

        // Custom path without /v1 — left alone (CC-Switch strategy: only bare origin gets auto /v1)
        let custom_path =
            AiConfig { max_output_tokens: None, endpoint: "https://my-gateway.com/api".to_string(), ..config.clone() };
        assert_eq!(resolve_endpoint(&custom_path), "https://my-gateway.com/api/chat/completions");
        assert_eq!(resolve_model_list_endpoint(&custom_path).unwrap(), "https://my-gateway.com/api/models");

        // Bare host with port — add /v1
        let bare_with_port =
            AiConfig { max_output_tokens: None, endpoint: "http://localhost:8080".to_string(), ..config.clone() };
        assert_eq!(resolve_endpoint(&bare_with_port), "http://localhost:8080/v1/chat/completions");
    }

    #[test]
    fn official_openai_endpoint_tracks_api_style() {
        let config = AiConfig {
            provider: AiProvider::Openai,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://api.openai.com/v1/chat/completions".to_string(),
            model: "gpt-5.6-luna".to_string(),
            models: Vec::new(),
            api_style: AiApiStyle::Responses,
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
        };

        assert_eq!(resolve_endpoint(&config), "https://api.openai.com/v1/responses");

        let completions = AiConfig {
            max_output_tokens: None,
            endpoint: "https://api.openai.com/v1/responses".to_string(),
            api_style: AiApiStyle::Completions,
            custom_headers: Default::default(),
            ..config
        };
        assert_eq!(resolve_endpoint(&completions), "https://api.openai.com/v1/chat/completions");
    }

    #[test]
    fn claude_headers_support_api_key_and_bearer_auth() {
        let mut config = AiConfig {
            provider: AiProvider::Claude,
            api_key: " \tsecret\r\n".to_string(),
            auth_method: AiAuthMethod::ApiKey,
            endpoint: "https://api.anthropic.com/v1/messages".to_string(),
            model: "claude-sonnet-4-20250514".to_string(),
            models: Vec::new(),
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
        };

        let api_key_headers = claude_headers(&config).unwrap();
        assert_eq!(api_key_headers.get("x-api-key").unwrap(), "secret");
        assert!(api_key_headers.get(AUTHORIZATION).is_none());
        assert!(api_key_headers.get("anthropic-beta").is_none());

        let compatible_headers = maybe_bearer_headers(&config).unwrap();
        assert_eq!(compatible_headers.get(AUTHORIZATION).unwrap(), "Bearer secret");

        config.auth_method = AiAuthMethod::Bearer;
        let bearer_headers = claude_headers(&config).unwrap();
        assert_eq!(bearer_headers.get(AUTHORIZATION).unwrap(), "Bearer secret");
        assert!(bearer_headers.get("x-api-key").is_none());

        config.provider = AiProvider::Custom;
        config.api_key.clear();
        let unauthenticated_headers = claude_headers(&config).unwrap();
        assert!(unauthenticated_headers.get(AUTHORIZATION).is_none());
        assert!(unauthenticated_headers.get("x-api-key").is_none());
        assert_eq!(unauthenticated_headers.get("anthropic-version").unwrap(), "2023-06-01");
    }

    #[test]
    fn custom_ai_headers_are_merged_and_protect_http_framing() {
        let mut config = test_config(AiProvider::OpenaiCompatible);
        config.api_key = "provider-key".to_string();
        config.custom_headers = HashMap::from([
            ("X-GoModel-User-Path".to_string(), "/dbx-assistant".to_string()),
            ("Authorization".to_string(), "Bearer gateway-token".to_string()),
        ]);

        let headers = maybe_bearer_headers(&config).unwrap();
        assert_eq!(headers.get("x-gomodel-user-path").unwrap(), "/dbx-assistant");
        assert_eq!(headers.get(AUTHORIZATION).unwrap(), "Bearer gateway-token");
        assert_eq!(headers.get(CONTENT_TYPE).unwrap(), "application/json");

        config.custom_headers = HashMap::from([("Content-Length".to_string(), "0".to_string())]);
        assert!(maybe_bearer_headers(&config).unwrap_err().contains("reserved by DBX"));

        config.custom_headers =
            HashMap::from([("X-Tenant".to_string(), "one".to_string()), ("x-tenant".to_string(), "two".to_string())]);
        assert!(maybe_bearer_headers(&config).unwrap_err().contains("Duplicate AI custom header name"));

        config.custom_headers = HashMap::from([("bad header".to_string(), "value".to_string())]);
        assert!(maybe_bearer_headers(&config).unwrap_err().contains("Invalid AI custom header name"));

        config.custom_headers = HashMap::from([("X-Test".to_string(), "bad\r\nvalue".to_string())]);
        assert!(maybe_bearer_headers(&config).unwrap_err().contains("Invalid AI custom header value"));
    }

    #[test]
    fn claude_system_prompt_substitutes_default_when_empty() {
        // Empty or whitespace-only prompts must fall back to a non-empty value,
        // otherwise Anthropic rejects the request with
        // "system: text content blocks must be non-empty".
        assert_eq!(claude_system_prompt(""), CLAUDE_DEFAULT_SYSTEM);
        assert_eq!(claude_system_prompt("   \n\t"), CLAUDE_DEFAULT_SYSTEM);
        assert!(!CLAUDE_DEFAULT_SYSTEM.is_empty());

        // Real prompts pass through unchanged.
        assert_eq!(claude_system_prompt("Be concise."), "Be concise.");
    }

    #[test]
    fn parses_openai_and_claude_model_list_items() {
        let data = serde_json::json!({
            "data": [
                { "id": "gpt-4o-mini" },
                { "id": "claude-sonnet-4-20250514", "display_name": "Claude Sonnet 4" },
                { "id": "gpt-4o-mini" },
                { "display_name": "Missing ID" }
            ]
        });

        assert_eq!(
            parse_model_list_response(&data).unwrap(),
            vec![
                AiModelInfo::new("gpt-4o-mini", None),
                AiModelInfo::new("claude-sonnet-4-20250514", Some("Claude Sonnet 4".to_string())),
            ]
        );
    }

    #[test]
    fn parses_only_assistant_compatible_gemini_models() {
        let data = serde_json::json!({
            "models": [
                {
                    "name": "models/gemini-2.5-pro",
                    "displayName": "Gemini 2.5 Pro",
                    "supportedGenerationMethods": ["generateContent", "countTokens"]
                },
                {
                    "name": "models/gemini-embedding-001",
                    "supportedGenerationMethods": ["embedContent"]
                },
                {
                    "name": "models/gemini-3-pro-image-preview",
                    "supportedGenerationMethods": ["generateContent"]
                },
                {
                    "name": "models/future-chat-model"
                },
                {
                    "name": "models/gemini-2.5-pro",
                    "supportedGenerationMethods": ["generateContent"]
                }
            ]
        });

        assert_eq!(
            parse_gemini_model_list_response(&data).unwrap(),
            vec![
                AiModelInfo::new("gemini-2.5-pro", Some("Gemini 2.5 Pro".to_string())),
                AiModelInfo::new("future-chat-model", None),
            ]
        );
    }

    #[test]
    fn resolves_ollama_native_show_endpoint_from_openai_compatibility_url() {
        let config = AiConfig {
            provider: AiProvider::Ollama,
            api_key: String::new(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "http://localhost:11434/v1/chat/completions".to_string(),
            model: String::new(),
            models: Vec::new(),
            api_style: AiApiStyle::Completions,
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
        assert_eq!(resolve_ollama_show_endpoint(&config).unwrap(), "http://localhost:11434/api/show");

        let prefixed =
            AiConfig { max_output_tokens: None, endpoint: "https://example.com/ollama/v1".to_string(), ..config };
        assert_eq!(resolve_ollama_show_endpoint(&prefixed).unwrap(), "https://example.com/ollama/api/show");
    }

    #[tokio::test]
    async fn ollama_selected_model_tool_support_reads_show_capabilities() {
        let (endpoint, server) =
            spawn_json_capture_server("application/json", r#"{"capabilities":["completion","tools"]}"#).await;
        let config = AiConfig {
            provider: AiProvider::Ollama,
            api_key: String::new(),
            auth_method: AiAuthMethod::Bearer,
            endpoint,
            model: "qwen3:0.6b".to_string(),
            models: Vec::new(),
            api_style: AiApiStyle::Completions,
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

        assert_eq!(ollama_selected_model_tool_support(&config).await.unwrap(), Some(true));
        assert_eq!(server.await.unwrap().body["model"], "qwen3:0.6b");
    }

    #[tokio::test]
    async fn ollama_catalog_excludes_models_with_explicit_non_completion_capability() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut requested_models = Vec::new();
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut chunk = [0_u8; 4096];
                let header_end = loop {
                    if let Some(index) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                        break index + 4;
                    }
                    let read = socket.read(&mut chunk).await.unwrap();
                    assert!(read > 0, "request ended before headers were complete");
                    request.extend_from_slice(&chunk[..read]);
                };
                let headers = String::from_utf8(request[..header_end].to_vec()).unwrap();
                assert!(headers.starts_with("POST /api/show "));
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap();
                while request.len() < header_end + content_length {
                    let read = socket.read(&mut chunk).await.unwrap();
                    assert!(read > 0, "request ended before body was complete");
                    request.extend_from_slice(&chunk[..read]);
                }
                let body: serde_json::Value =
                    serde_json::from_slice(&request[header_end..header_end + content_length]).unwrap();
                let model = body["model"].as_str().unwrap().to_string();
                requested_models.push(model.clone());
                let response_body = match model.as_str() {
                    "qwen3:0.6b" => r#"{"capabilities":["completion","tools"]}"#,
                    "embeddinggemma:latest" => r#"{"capabilities":["embedding"]}"#,
                    "legacy-model" => r#"{"details":{"family":"legacy"}}"#,
                    other => panic!("unexpected model request: {other}"),
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                    response_body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            requested_models.sort();
            requested_models
        });

        let config = AiConfig {
            provider: AiProvider::Ollama,
            api_key: String::new(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: format!("http://{address}/v1"),
            model: String::new(),
            models: Vec::new(),
            api_style: AiApiStyle::Completions,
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
        let models = vec![
            AiModelInfo::new("qwen3:0.6b", None),
            AiModelInfo::new("embeddinggemma:latest", None),
            AiModelInfo::new("legacy-model", None),
        ];

        let filtered = retain_ollama_completion_models(&reqwest::Client::new(), &config, models).await;

        assert_eq!(filtered.into_iter().map(|model| model.id).collect::<Vec<_>>(), vec!["qwen3:0.6b", "legacy-model"]);
        assert_eq!(server.await.unwrap(), vec!["embeddinggemma:latest", "legacy-model", "qwen3:0.6b"]);
    }

    #[test]
    fn responses_api_clamps_tiny_output_token_requests() {
        let mut config = minimax_test_config("https://api.minimaxi.com/v1");
        assert_eq!(responses_max_output_tokens(Some(1), &config), 16);
        assert_eq!(responses_max_output_tokens(Some(16), &config), 16);
        assert_eq!(responses_max_output_tokens(Some(2400), &config), 2400);
        assert_eq!(responses_max_output_tokens(None, &config), 2048);

        config.max_output_tokens = Some(32_768);
        assert_eq!(responses_max_output_tokens(None, &config), 32_768);
        assert_eq!(responses_max_output_tokens(Some(2400), &config), 2400);
    }

    #[test]
    fn responses_stream_text_reads_current_delta_shapes() {
        assert_eq!(
            responses_stream_text(&serde_json::json!({
                "type": "response.output_text.delta",
                "delta": "SELECT"
            })),
            Some("SELECT")
        );
        assert_eq!(
            responses_stream_text(&serde_json::json!({
                "type": "response.output_text.done",
                "text": "SELECT 1;"
            })),
            None
        );
    }

    #[test]
    fn responses_token_usage_reads_stream_completed_response_usage() {
        let completed_usage = responses_token_usage(&serde_json::json!({
            "type": "response.completed",
            "response": {
                "usage": {
                    "input_tokens": 12,
                    "output_tokens": 34
                }
            }
        }))
        .unwrap();
        assert_eq!(completed_usage.input_tokens, 12);
        assert_eq!(completed_usage.output_tokens, 34);

        let top_level_usage = responses_token_usage(&serde_json::json!({
            "usage": {
                "input_tokens": 56,
                "output_tokens": 78
            }
        }))
        .unwrap();
        assert_eq!(top_level_usage.input_tokens, 56);
        assert_eq!(top_level_usage.output_tokens, 78);
    }

    #[test]
    fn responses_tools_use_responses_schema() {
        let input = build_responses_input_with_tools(
            "system",
            &[
                AiMessage {
                    role: "user".to_string(),
                    content: "inspect db".to_string(),
                    images: Vec::new(),
                    tool_call_id: None,
                    tool_calls: Vec::new(),
                },
                AiMessage {
                    role: "assistant".to_string(),
                    content: String::new(),
                    images: Vec::new(),
                    tool_call_id: None,
                    tool_calls: vec![ToolCallRef {
                        id: "call_1".to_string(),
                        name: "list_tables".to_string(),
                        arguments: serde_json::json!({"schema": "public"}),
                        provider_payload: None,
                    }],
                },
                AiMessage {
                    role: "tool".to_string(),
                    content: "users".to_string(),
                    images: Vec::new(),
                    tool_call_id: Some("call_1".to_string()),
                    tool_calls: Vec::new(),
                },
            ],
        );

        assert_eq!(input[0]["role"], "developer");
        assert_eq!(input[2]["type"], "function_call");
        assert_eq!(input[2]["call_id"], "call_1");
        assert_eq!(input[2]["arguments"], "{\"schema\":\"public\"}");
        assert_eq!(input[3]["type"], "function_call_output");
        assert_eq!(input[3]["call_id"], "call_1");

        let tool = crate::agent_events::ToolDefinition {
            name: "list_tables".into(),
            description: "List tables".into(),
            parameters: serde_json::json!({"type": "object"}),
            read_only: true,
            parallel_ok: true,
        };
        let tool_json = responses_function_tool(&tool);
        assert_eq!(tool_json["type"], "function");
        assert_eq!(tool_json["name"], "list_tables");
        assert!(tool_json.get("function").is_none());
    }

    #[test]
    fn agens_responses_variant_adds_replay_metadata_without_changing_default() {
        let messages = [AiMessage {
            role: "assistant".to_string(),
            content: String::new(),
            images: Vec::new(),
            tool_call_id: None,
            tool_calls: vec![ToolCallRef {
                id: "call_1".to_string(),
                name: "list_tables".to_string(),
                arguments: serde_json::json!({}),
                provider_payload: None,
            }],
        }];

        let standard = build_responses_input_with_tools("", &messages);
        assert!(standard[0].get("id").is_none());
        assert!(standard[0].get("status").is_none());

        let agens = build_responses_input_with_tools_variant("", &messages, true);
        assert_eq!(agens[0]["id"], "fc_call_1");
        assert_eq!(agens[0]["status"], "completed");
    }

    #[test]
    fn only_agens_endpoints_enable_compatibility_variant() {
        let agens: AiConfig = serde_json::from_value(serde_json::json!({
            "provider": "custom",
            "apiKey": "key",
            "endpoint": "https://api.agnes-ai.cn/v1",
            "model": "agnes-2.5-flash",
            "apiStyle": "responses",
        }))
        .unwrap();
        let other = AiConfig { endpoint: "https://api.openai.com/v1".to_string(), ..agens.clone() };

        assert!(is_agens_endpoint(&agens));
        assert!(!is_agens_endpoint(&other));

        // #8658: `apihub.agnes-ai.com` is one of the published Agens hosts and
        // must receive the same compatibility treatment as `api.agnes-ai.cn`.
        for endpoint in [
            "https://apihub.agnes-ai.com/v1",
            "https://apihub.agnes-ai.com/v1/responses",
            "https://api.agnes-ai.com/v1",
            "https://agnes-ai.com/v1",
            "https://API.AGNES-AI.CN/v1",
            "https://api.agnes-ai.cn.",
        ] {
            let config = AiConfig { endpoint: endpoint.to_string(), ..agens.clone() };
            assert!(is_agens_endpoint(&config), "{endpoint} must be treated as an Agens host");
        }

        // Host suffix matching must not be spoofed by look-alike hosts.
        for endpoint in [
            "https://agnes-ai.com.evil.example/v1",
            "https://notagnes-ai.com/v1",
            "https://apihub.agnes-ai.com.evil.example/v1",
        ] {
            let config = AiConfig { endpoint: endpoint.to_string(), ..agens.clone() };
            assert!(!is_agens_endpoint(&config), "{endpoint} must not be treated as an Agens host");
        }
    }

    #[test]
    fn responses_tool_done_item_can_supply_complete_function_call() {
        let mut accumulator = StreamingToolCallAccumulator::new();
        let mut item_indices = HashMap::new();
        let mut started_indices = HashSet::new();
        let mut argument_indices = HashSet::new();
        let mut next_index = 0;
        let event = serde_json::json!({
            "type": "response.output_item.done",
            "output_index": 0,
            "item": {
                "id": "fc_1",
                "type": "function_call",
                "call_id": "call_1",
                "name": "list_tables",
                "arguments": "{\"schema\":\"public\"}"
            }
        });
        let events = RefCell::new(Vec::new());
        if let Some(index) = emit_responses_function_call_item(
            &event,
            &mut item_indices,
            &mut started_indices,
            &mut argument_indices,
            &mut next_index,
            &|event| events.borrow_mut().push(event),
        ) {
            events.borrow_mut().push(StreamToolEvent::ToolCallComplete { index });
        }
        for event in events.into_inner() {
            accumulator.process(event, &|_| {});
        }

        let calls = accumulator.finalize();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "call_1");
        assert_eq!(calls[0].name, "list_tables");
        assert_eq!(calls[0].arguments["schema"], "public");
    }

    #[test]
    fn responses_tool_arguments_are_not_duplicated_when_done_follows_delta() {
        let mut accumulator = StreamingToolCallAccumulator::new();
        let mut item_indices = HashMap::new();
        let mut started_indices = HashSet::new();
        let mut argument_indices = HashSet::new();
        let mut next_index = 0;
        let added = serde_json::json!({
            "type": "response.output_item.added",
            "output_index": 0,
            "item": {
                "id": "fc_1",
                "type": "function_call",
                "call_id": "call_1",
                "name": "list_tables"
            }
        });
        let done = serde_json::json!({
            "type": "response.output_item.done",
            "output_index": 0,
            "item": {
                "id": "fc_1",
                "type": "function_call",
                "call_id": "call_1",
                "name": "list_tables",
                "arguments": "{\"schema\":\"public\"}"
            }
        });

        let events = RefCell::new(Vec::new());
        emit_responses_function_call_item(
            &added,
            &mut item_indices,
            &mut started_indices,
            &mut argument_indices,
            &mut next_index,
            &|event| events.borrow_mut().push(event),
        );
        for event in events.take() {
            accumulator.process(event, &|_| {});
        }

        let delta_index = item_indices.get("fc_1").copied().unwrap();
        argument_indices.insert(delta_index);
        accumulator.process(
            StreamToolEvent::ToolCallDelta { index: delta_index, fragment: "{\"schema\":\"public\"}".to_string() },
            &|_| {},
        );

        if let Some(index) = emit_responses_function_call_item(
            &done,
            &mut item_indices,
            &mut started_indices,
            &mut argument_indices,
            &mut next_index,
            &|event| events.borrow_mut().push(event),
        ) {
            events.borrow_mut().push(StreamToolEvent::ToolCallComplete { index });
        }
        for event in events.into_inner() {
            accumulator.process(event, &|_| {});
        }

        let calls = accumulator.finalize();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].arguments, serde_json::json!({"schema": "public"}));
    }

    #[test]
    fn detects_kimi_models_that_skip_extra_body_thinking_toggle() {
        assert!(is_kimi_model("kimi-k2.7-code"));
        assert!(is_kimi_model("kimi-k2.6"));
        assert!(is_kimi_model("kimi-k2.5"));
        assert!(is_kimi_model("kimi-k3"));
        assert!(is_kimi_model("K3"));
        assert!(is_kimi_model("kimi-for-coding"));
        assert!(is_kimi_model("kimi-for-coding-highspeed"));

        // Older K2 variants should not skip OpenAI-compatible thinking toggles.
        assert!(!is_kimi_model("kimi-k2"));
        assert!(!is_kimi_model("kimi-k2-thinking"));
        assert!(!is_kimi_model("kimi-k2-0711-preview"));
        assert!(!is_kimi_model("kimi-k2.4"));
    }

    #[test]
    fn uses_max_completion_tokens_for_openai_reasoning_chat_completions() {
        let mut config = AiConfig {
            provider: AiProvider::Openai,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://api.openai.com/v1/chat/completions".to_string(),
            model: "gpt-5.5".to_string(),
            models: Vec::new(),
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
        };

        let mut body = serde_json::json!({
            "model": &config.model,
            "messages": [{ "role": "user", "content": TEST_PROMPT }],
            "stream": true,
        });
        set_chat_completion_token_limit(&mut body, &config, Some(1024));

        assert_eq!(body.get("max_completion_tokens"), Some(&serde_json::json!(1024)));
        assert!(body.get("max_tokens").is_none());

        config.model = "gpt-4o".to_string();
        let mut body = serde_json::json!({
            "model": &config.model,
            "messages": [{ "role": "user", "content": TEST_PROMPT }],
            "stream": true,
        });
        set_chat_completion_token_limit(&mut body, &config, Some(1024));

        assert_eq!(body.get("max_tokens"), Some(&serde_json::json!(1024)));
        assert!(body.get("max_completion_tokens").is_none());

        config.endpoint = "http://localhost:11434/v1".to_string();
        config.model = "gpt-5-proxy".to_string();
        let mut body = serde_json::json!({
            "model": &config.model,
            "messages": [{ "role": "user", "content": TEST_PROMPT }],
            "stream": true,
        });
        set_chat_completion_token_limit(&mut body, &config, Some(1024));

        assert_eq!(body.get("max_completion_tokens"), Some(&serde_json::json!(1024)));
        assert!(body.get("max_tokens").is_none());

        config.provider = AiProvider::OpenaiCompatible;
        config.endpoint = "http://localhost:11434/v1".to_string();
        config.model = "gpt-5-local".to_string();
        let mut body = serde_json::json!({
            "model": &config.model,
            "messages": [{ "role": "user", "content": TEST_PROMPT }],
            "stream": true,
        });
        set_chat_completion_token_limit(&mut body, &config, Some(1024));

        assert_eq!(body.get("max_tokens"), Some(&serde_json::json!(1024)));
        assert!(body.get("max_completion_tokens").is_none());

        config.max_output_tokens = Some(32_768);
        let mut body = serde_json::json!({
            "model": &config.model,
            "messages": [{ "role": "user", "content": TEST_PROMPT }],
            "stream": true,
        });
        set_chat_completion_token_limit(&mut body, &config, None);
        assert_eq!(body.get("max_tokens"), Some(&serde_json::json!(32_768)));
    }

    #[test]
    fn parses_claude_effort_capability_object_in_strength_order() {
        let capability = parse_dynamic_effort_capability(
            &serde_json::json!({
                "capabilities": {
                    "effort": {
                        "max": { "supported": true },
                        "low": { "supported": true },
                        "medium": { "supported": false },
                        "high": { "supported": true },
                        "future": { "supported": true }
                    }
                }
            }),
            AiCapabilitySource::ProviderApi,
        )
        .unwrap();
        let AiEffortCapability::Enum { options, .. } = capability else {
            panic!("expected enum capability");
        };

        assert_eq!(
            options.iter().map(|option| option.id.as_str()).collect::<Vec<_>>(),
            ["low", "high", "max", "future"]
        );
    }

    #[tokio::test]
    async fn claude_effort_capability_propagates_model_api_errors() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0_u8; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = socket.read(&mut chunk).await.unwrap();
                assert!(read > 0, "request ended before headers were complete");
                request.extend_from_slice(&chunk[..read]);
            }
            let request = String::from_utf8(request).unwrap();
            assert!(request.starts_with("GET /v1/models/claude-opus-4-6 "));

            let response_body = r#"{"error":{"message":"invalid x-api-key"}}"#;
            let response = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                response_body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let endpoint = format!("http://{address}/v1/messages");
        let config = claude_http_test_request(endpoint).config;

        let error = resolve_model_effort_core(&config, "claude-opus-4-6").await.unwrap_err();

        assert_eq!(error, "invalid x-api-key");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn anthropic_compatible_lists_unknown_models_without_filtering() {
        let response_body = r#"{"data":[{"id":"vendor/future-model","display_name":"Future Model","capabilities":{"effort":{"low":{"supported":true},"high":{"supported":true}}}}]}"#;
        let (origin, server) = spawn_get_response_server("200 OK", response_body).await;
        let config = anthropic_compatible_test_request(format!("{origin}/v1/messages")).config;

        let models = list_models_core(&config).await.unwrap();

        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "vendor/future-model");
        assert_eq!(models[0].display_name.as_deref(), Some("Future Model"));
        assert!(matches!(
            models[0].effort_capability,
            Some(AiEffortCapability::FreeText { source: AiCapabilitySource::Custom, .. })
        ));
        let request = server.await.unwrap().to_ascii_lowercase();
        assert!(request.starts_with("get /v1/models "));
        assert!(request.contains("authorization: bearer secret"));
    }

    #[tokio::test]
    async fn anthropic_compatible_model_list_paginates_and_deduplicates() {
        let (origin, server) = spawn_paginated_model_server().await;
        let config = anthropic_compatible_test_request(format!("{origin}/v1/messages")).config;

        let models = list_models_core(&config).await.unwrap();

        assert_eq!(
            models.iter().map(|model| model.id.as_str()).collect::<Vec<_>>(),
            ["vendor/first", "vendor/shared", "vendor/second",]
        );
        let requests = server.await.unwrap();
        assert_eq!(requests.len(), 2);
        assert!(requests[0].starts_with("GET /v1/models "));
        assert!(requests[1].starts_with("GET /v1/models?after_id=cursor-1 "));
    }

    #[tokio::test]
    async fn anthropic_compatible_model_list_uses_free_text_effort() {
        let response_body = r#"{"data":[{"id":"vendor/future-model","display_name":"Future Model"}]}"#;
        let (origin, server) = spawn_get_response_server("200 OK", response_body).await;
        let config = anthropic_compatible_test_request(format!("{origin}/v1/messages")).config;

        let models = list_models_core(&config).await.unwrap();

        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "vendor/future-model");
        assert!(matches!(
            models[0].effort_capability,
            Some(AiEffortCapability::FreeText { source: AiCapabilitySource::Custom, .. })
        ));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn anthropic_compatible_reports_optional_model_discovery_as_unsupported() {
        let (origin, server) = spawn_get_response_server("404 Not Found", "<html>not found</html>").await;
        let mut config = anthropic_compatible_test_request(format!("{origin}/v1/messages")).config;
        config.model.clear();

        let error = test_connection_core(&config).await.unwrap_err();

        assert!(error.starts_with("[modelDiscoveryUnsupported]"));
        assert!(error.contains("/v1/models"));
        assert!(error.contains("enter a model ID manually"));
        let request = server.await.unwrap();
        assert!(request.starts_with("GET /v1/models "));
    }

    #[tokio::test]
    async fn anthropic_compatible_effort_is_free_text_without_model_detail_request() {
        let config = anthropic_compatible_test_request("http://127.0.0.1:1/v1/messages".to_string()).config;

        let capability = resolve_model_effort_core(&config, "vendor/model").await.unwrap();

        assert!(matches!(capability, AiEffortCapability::FreeText { source: AiCapabilitySource::Custom, .. }));
    }

    #[test]
    fn omits_extra_body_for_kimi_model_aliases() {
        let mut config = AiConfig {
            provider: AiProvider::OpenaiCompatible,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://api.moonshot.cn/v1".to_string(),
            model: "kimi-k2.5".to_string(),
            models: Vec::new(),
            api_style: AiApiStyle::Completions,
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
        for model in ["kimi-k2.5", "K3", "kimi-for-coding", "kimi-for-coding-highspeed"] {
            config.model = model.to_string();
            let mut body = serde_json::json!({
                "model": &config.model,
                "messages": [{ "role": "user", "content": TEST_PROMPT }],
                "max_tokens": 16,
                "stream": true,
            });

            apply_chat_completion_thinking_toggle(&mut body, &config);

            assert!(body.get("extra_body").is_none(), "{model}");
            assert!(body.get("reasoning_effort").is_none(), "{model}");
        }
    }

    #[test]
    fn omits_thinking_toggle_for_openai_requests() {
        let mut config = AiConfig {
            provider: AiProvider::Openai,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://api.openai.com/v1/chat/completions".to_string(),
            model: "gpt-5".to_string(),
            models: vec![],
            api_style: AiApiStyle::Completions,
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
        let mut body = serde_json::json!({ "model": &config.model });

        apply_chat_completion_thinking_toggle(&mut body, &config);

        assert!(body.get("extra_body").is_none());
        assert!(body.get("reasoning_effort").is_none());

        // Provider identity preserves OpenAI semantics when requests use a custom gateway.
        config.endpoint = "https://gateway.example.com/v1/chat/completions".to_string();
        apply_chat_completion_thinking_toggle(&mut body, &config);
        assert!(body.get("extra_body").is_none());

        // The official endpoint must also stay strict if a legacy config has a compatible provider value.
        config.provider = AiProvider::OpenaiCompatible;
        config.endpoint = "https://api.openai.com/v1/chat/completions".to_string();
        apply_chat_completion_thinking_toggle(&mut body, &config);
        assert!(body.get("extra_body").is_none());
    }

    #[test]
    fn keeps_extra_body_thinking_toggle_for_other_compatible_providers() {
        let config = AiConfig {
            provider: AiProvider::OpenaiCompatible,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://example.com/v1".to_string(),
            model: "qwen3".to_string(),
            models: vec![],
            api_style: AiApiStyle::Completions,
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
        let mut body = serde_json::json!({ "model": &config.model });

        apply_chat_completion_thinking_toggle(&mut body, &config);

        assert_eq!(
            body.get("extra_body"),
            Some(&serde_json::json!({
                "chat_template_kwargs": { "enable_thinking": false }
            }))
        );
        assert!(body.get("reasoning_effort").is_none());
    }

    #[test]
    fn minimax_uses_native_thinking_toggle() {
        let config = AiConfig {
            provider: AiProvider::MiniMax,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://api.minimax.io/v1".to_string(),
            model: "MiniMax-M3".to_string(),
            models: vec![],
            api_style: AiApiStyle::Completions,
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
        let mut body = serde_json::json!({ "model": &config.model });

        apply_chat_completion_thinking_toggle(&mut body, &config);

        assert_eq!(body["thinking"]["type"], "disabled");
        assert!(body.get("extra_body").is_none());
        assert!(body.get("reasoning_effort").is_none());
    }

    #[test]
    fn minimax_chat_completion_decorator_uses_official_fields() {
        let mut config = minimax_test_config("https://api.minimaxi.com/v1");
        config.enable_thinking = false;
        let mut body = serde_json::json!({ "model": &config.model });

        decorate_chat_completion_body(&mut body, &config, Some(1024));

        assert_eq!(body["reasoning_split"], true);
        assert_eq!(body["max_completion_tokens"], 1024);
        assert_eq!(body["thinking"]["type"], "disabled");
        assert!(body.get("max_tokens").is_none());
        assert!(body.get("extra_body").is_none());
    }

    #[tokio::test]
    async fn minimax_completion_request_sends_official_chat_fields() {
        let (capture_endpoint, server) =
            spawn_json_capture_server("application/json", r#"{"choices":[{"message":{"content":"ok"}}]}"#).await;
        let endpoint = capture_endpoint.trim_end_matches("/v1/messages").to_string();
        let mut request = minimax_test_request(endpoint);
        request.config.enable_thinking = false;
        let client = build_ai_http_client(&request.config, 10).unwrap();

        assert_eq!(call_openai_compatible(&client, request).await.unwrap(), "ok");

        let captured = server.await.unwrap();
        assert!(captured.headers.starts_with("POST /v1/chat/completions "));
        assert!(captured.headers.to_ascii_lowercase().contains("authorization: bearer minimax-test-key"));
        assert_eq!(captured.body["reasoning_split"], true);
        assert_eq!(captured.body["max_completion_tokens"], 64);
        assert_eq!(captured.body["thinking"]["type"], "disabled");
        assert!(captured.body.get("max_tokens").is_none());
    }

    #[tokio::test]
    async fn minimax_catalog_prefers_flash_without_changing_saved_models() {
        let (endpoint, server) = spawn_json_capture_server(
            "application/json",
            r#"{"data":[
            {"id":"MiniMax-M2.7"},{"id":"MiniMax-M3"},{"id":"MiniMax-M4"},{"id":"MiniMax-M3.1-Flash"}
        ]}"#,
        )
        .await;
        let mut config = minimax_test_config(endpoint.trim_end_matches("/messages"));
        config.model = "MiniMax-M2.7".to_string();
        let models = list_models_core(&config).await.unwrap();
        assert_eq!(
            models.iter().map(|model| model.id.as_str()).collect::<Vec<_>>(),
            ["MiniMax-M3.1-Flash", "MiniMax-M4", "MiniMax-M3"]
        );
        assert_eq!(config.model, "MiniMax-M2.7");
        assert!(server.await.unwrap().headers.starts_with("GET /v1/models "));
    }

    #[tokio::test]
    async fn minimax_completion_preserves_model_and_serializes_supported_effort() {
        for model in ["MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3", "MiniMax-M2.7", "private-model"] {
            for effort in [None, Some(AiEffortSelection::ProviderDefault)] {
                let (endpoint, server) =
                    spawn_json_capture_server("application/json", r#"{"choices":[{"message":{"content":"ok"}}]}"#)
                        .await;
                let mut request = minimax_test_request(endpoint.trim_end_matches("/messages"));
                request.config.model = model.to_string();
                request.config.enable_thinking = false;
                request.config.runtime_effort = effort.clone();
                assert_eq!(complete(&request).await.unwrap(), "ok");
                let captured = server.await.unwrap();
                assert_eq!(captured.body["model"], model);
                assert_eq!(captured.body["reasoning_split"], true);
                assert!(captured.body.get("reasoning_effort").is_none());
                if matches!(model, "MiniMax-M4" | "MiniMax-M3.1-Flash") || effort.is_some() {
                    assert!(captured.body.get("thinking").is_none());
                } else {
                    assert_eq!(captured.body["thinking"]["type"], "disabled");
                }
                assert!(captured.body.get("service_tier").is_none());
            }
        }
        for model in ["MiniMax-M4", "MiniMax-M3.1-Flash"] {
            for effort in ["low", "medium", "high", "xhigh", "max"] {
                let (endpoint, server) =
                    spawn_json_capture_server("application/json", r#"{"choices":[{"message":{"content":"ok"}}]}"#)
                        .await;
                let mut request = minimax_test_request(endpoint.trim_end_matches("/messages"));
                request.config.model = model.to_string();
                request.config.runtime_effort = Some(AiEffortSelection::Enum(effort.to_string()));
                assert_eq!(complete(&request).await.unwrap(), "ok");
                let captured = server.await.unwrap();
                assert_eq!(captured.body["reasoning_effort"], effort);
                assert!(captured.body.get("thinking").is_none());
            }
        }
    }

    #[test]
    fn minimax_tool_followup_replays_plain_reasoning_when_no_details_were_returned() {
        let mut config = minimax_test_config("https://api.minimaxi.com/v1");
        config.model = "MiniMax-M4".into();
        let mut state = MiniMaxStreamState::new(minimax_stream_semantics(&config));
        let mut displayed = String::new();
        for text in ["Check", " slot", " slot"] {
            if let Some(delta) = state
                .process_tool_event(&serde_json::json!({"choices": [{"delta": {"reasoning_content": text}}]}))
                .reasoning
            {
                displayed.push_str(&delta);
            }
        }
        assert_eq!(displayed, "Check slot slot");
        let message = AiMessage {
            role: "assistant".into(),
            content: String::new(),
            images: vec![],
            tool_call_id: None,
            tool_calls: vec![ToolCallRef {
                id: "call_1".into(),
                name: "lookup_color".into(),
                arguments: serde_json::json!({"slot": 23}),
                provider_payload: state.provider_payload(),
            }],
        };
        let messages = build_openai_chat_messages(&config, "system", std::slice::from_ref(&message));
        assert_eq!(messages[1]["reasoning_content"], "Check slot slot");
        assert_eq!(messages[1]["tool_calls"][0]["id"], "call_1");
        assert!(messages[1].get("reasoning_details").is_none());
        config.provider = AiProvider::OpenaiCompatible;
        let messages = build_openai_chat_messages(&config, "system", &[message]);
        assert!(messages[1].get("reasoning_content").is_none());
    }

    #[test]
    fn minimax_auto_tool_stream_deduplicates_cumulative_reasoning_content_for_replay() {
        let mut state = MiniMaxStreamState::default();
        let mut displayed = String::new();
        for snapshot in ["Inspect", "Inspect schema", "Inspect schema now"] {
            if let Some(delta) = state
                .process_tool_event(&serde_json::json!({"choices": [{"delta": {"reasoning_content": snapshot}}]}))
                .reasoning
            {
                displayed.push_str(&delta);
            }
        }
        assert_eq!(displayed, "Inspect schema now");
        assert_eq!(
            state.provider_payload(),
            Some(serde_json::json!({
                MINIMAX_REASONING_CONTENT_PAYLOAD_KEY: "Inspect schema now",
            }))
        );
    }

    #[tokio::test]
    async fn minimax_tool_stream_preserves_plain_reasoning_content_for_replay() {
        let response = concat!(
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"Inspect\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"Inspect slot 23\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"lookup_color\",\"arguments\":\"{\\\"slot\\\":23}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
            "data: [DONE]\n\n"
        );
        let (capture_endpoint, server) = spawn_json_capture_server("text/event-stream", response).await;
        let endpoint = capture_endpoint.trim_end_matches("/v1/messages").to_string();
        let mut request = minimax_test_request(endpoint);
        request.config.model = "MiniMax-M4".to_string();
        request.config.enable_thinking = false;
        request.config.runtime_effort = Some(AiEffortSelection::Enum("high".to_string()));
        request.messages.push(AiMessage {
            role: "assistant".to_string(),
            content: String::new(),
            images: vec![],
            tool_call_id: None,
            tool_calls: vec![ToolCallRef {
                id: "previous_call".to_string(),
                name: "lookup_color".to_string(),
                arguments: serde_json::json!({"slot": 23}),
                provider_payload: Some(serde_json::json!({
                    MINIMAX_REASONING_CONTENT_PAYLOAD_KEY: "Check slot 23"
                })),
            }],
        });
        request.messages.push(AiMessage {
            role: "tool".to_string(),
            content: "cobalt".to_string(),
            images: vec![],
            tool_call_id: Some("previous_call".to_string()),
            tool_calls: vec![],
        });
        let tools = [crate::agent_events::ToolDefinition {
            name: "lookup_color".into(),
            description: "Lookup color".into(),
            parameters: serde_json::json!({"type": "object", "properties": {"slot": {"type": "integer"}}}),
            read_only: true,
            parallel_ok: true,
        }];
        let chunks = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = chunks.clone();

        let (calls, _) = stream_with_tools(
            &request.config,
            &request,
            "minimax-m4-tool-test",
            &tools,
            &Notify::new(),
            move |chunk| observed.lock().unwrap().push(chunk),
        )
        .await
        .unwrap();

        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "call_1");
        assert_eq!(calls[0].name, "lookup_color");
        assert_eq!(calls[0].arguments, serde_json::json!({"slot": 23}));
        assert_eq!(
            calls[0].provider_payload,
            Some(serde_json::json!({
                MINIMAX_REASONING_CONTENT_PAYLOAD_KEY: "Inspect slot 23"
            }))
        );
        assert_eq!(
            chunks.lock().unwrap().iter().filter_map(|chunk| chunk.reasoning_delta.as_deref()).collect::<String>(),
            "Inspect slot 23"
        );

        let captured = server.await.unwrap();
        assert_eq!(captured.body["model"], "MiniMax-M4");
        assert_eq!(captured.body["reasoning_effort"], "high");
        assert!(captured.body.get("thinking").is_none());
        assert_eq!(captured.body["messages"][2]["reasoning_content"], "Check slot 23");
        assert!(captured.body["messages"][2].get("reasoning_details").is_none());
    }

    #[test]
    fn minimax_tool_history_prefers_reasoning_details_over_plain_reasoning_across_calls() {
        let details = serde_json::json!([{
            "type": "reasoning.text",
            "text": "Structured reasoning"
        }]);
        let message = AiMessage {
            role: "assistant".to_string(),
            content: String::new(),
            images: Vec::new(),
            tool_call_id: None,
            tool_calls: vec![
                ToolCallRef {
                    id: "call_1".to_string(),
                    name: "list_tables".to_string(),
                    arguments: serde_json::json!({}),
                    provider_payload: Some(serde_json::json!({
                        MINIMAX_REASONING_CONTENT_PAYLOAD_KEY: "Plain reasoning"
                    })),
                },
                ToolCallRef {
                    id: "call_2".to_string(),
                    name: "list_tables".to_string(),
                    arguments: serde_json::json!({}),
                    provider_payload: Some(serde_json::json!({
                        MINIMAX_REASONING_DETAILS_PAYLOAD_KEY: details
                    })),
                },
            ],
        };

        let config = minimax_test_config("https://api.minimaxi.com/v1");
        let messages = build_openai_chat_messages(&config, "system", &[message]);
        assert_eq!(messages[1]["reasoning_details"], details);
        assert!(messages[1].get("reasoning_content").is_none());
    }

    #[test]
    fn minimax_cumulative_text_normalizer_emits_only_new_suffixes() {
        let mut normalizer = MiniMaxTextAccumulator::default();

        assert_eq!(normalizer.push("Hel"), Some("Hel".to_string()));
        assert_eq!(normalizer.push("Hello"), Some("lo".to_string()));
        assert_eq!(normalizer.push("Hello"), None);
        assert_eq!(normalizer.push("Hell"), None);
        assert_eq!(normalizer.push("Hello world"), Some(" world".to_string()));
        assert_eq!(normalizer.push(""), None);
        assert_eq!(normalizer.replay_text(), "Hello world");
    }

    #[test]
    fn minimax_cumulative_text_normalizer_accepts_reset_or_incremental_chunks() {
        let mut normalizer = MiniMaxTextAccumulator::default();

        assert_eq!(normalizer.push("Hello"), Some("Hello".to_string()));
        assert_eq!(normalizer.push(" world"), Some(" world".to_string()));
        assert_eq!(normalizer.push("!"), Some("!".to_string()));
        assert_eq!(normalizer.replay_text(), "Hello world!");
    }

    #[test]
    fn minimax_stream_state_splits_cumulative_reasoning_and_content() {
        let mut state = MiniMaxStreamState::default();
        let first_details = serde_json::json!([{
            "type": "reasoning.text",
            "text": "Inspect"
        }]);
        let first = serde_json::json!({
            "choices": [{
                "delta": {
                    "content": "An",
                    "reasoning_details": first_details
                }
            }]
        });
        assert_eq!(
            state.process(&first),
            MiniMaxStreamDelta { text: Some("An".to_string()), reasoning: Some("Inspect".to_string()) }
        );

        let latest_details = serde_json::json!([{
            "type": "reasoning.text",
            "text": "Inspect schema"
        }]);
        let second = serde_json::json!({
            "choices": [{
                "delta": {
                    "content": "Answer",
                    "reasoning_details": latest_details
                }
            }]
        });
        assert_eq!(
            state.process(&second),
            MiniMaxStreamDelta { text: Some("swer".to_string()), reasoning: Some(" schema".to_string()) }
        );
        assert_eq!(
            state.provider_payload(),
            Some(serde_json::json!({
                MINIMAX_REASONING_DETAILS_PAYLOAD_KEY: latest_details,
            }))
        );
    }

    #[test]
    fn minimax_stream_state_reconstructs_incremental_reasoning_details_for_replay() {
        let mut state = MiniMaxStreamState::default();
        let first = serde_json::json!({
            "choices": [{
                "delta": {
                    "reasoning_content": "Inspect",
                    "reasoning_details": [{
                        "type": "reasoning.text",
                        "id": "reasoning-text-1",
                        "format": "MiniMax-response-v1",
                        "index": 0,
                        "text": "Inspect"
                    }]
                }
            }]
        });
        let second = serde_json::json!({
            "choices": [{
                "delta": {
                    "reasoning_content": " schema",
                    "reasoning_details": [{
                        "type": "reasoning.text",
                        "id": "reasoning-text-1",
                        "format": "MiniMax-response-v1",
                        "index": 0,
                        "text": " schema"
                    }]
                }
            }]
        });

        assert_eq!(state.process(&first).reasoning, Some("Inspect".to_string()));
        assert_eq!(state.process(&second).reasoning, Some(" schema".to_string()));
        assert_eq!(
            state.provider_payload(),
            Some(serde_json::json!({
                MINIMAX_REASONING_DETAILS_PAYLOAD_KEY: [{
                    "type": "reasoning.text",
                    "id": "reasoning-text-1",
                    "format": "MiniMax-response-v1",
                    "index": 0,
                    "text": "Inspect schema"
                }]
            }))
        );
    }

    #[test]
    fn minimax_china_stream_keeps_incremental_fragments_that_share_a_prefix() {
        let config = minimax_test_config("https://api.minimaxi.com/v1");
        let mut state = MiniMaxStreamState::new(minimax_stream_semantics(&config));
        let first = serde_json::json!({
            "choices": [{
                "delta": {
                    "content": "a",
                    "reasoning_details": [{
                        "type": "reasoning.text",
                        "id": "reasoning-text-1",
                        "index": 0,
                        "text": "a"
                    }]
                }
            }]
        });
        let second = serde_json::json!({
            "choices": [{
                "delta": {
                    "content": "and",
                    "reasoning_details": [{
                        "type": "reasoning.text",
                        "id": "reasoning-text-1",
                        "index": 0,
                        "text": "and"
                    }]
                }
            }]
        });

        assert_eq!(
            state.process(&first),
            MiniMaxStreamDelta { text: Some("a".to_string()), reasoning: Some("a".to_string()) }
        );
        assert_eq!(
            state.process(&second),
            MiniMaxStreamDelta { text: Some("and".to_string()), reasoning: Some("and".to_string()) }
        );
        assert_eq!(
            state.provider_payload(),
            Some(serde_json::json!({
                MINIMAX_REASONING_DETAILS_PAYLOAD_KEY: [{
                    "type": "reasoning.text",
                    "id": "reasoning-text-1",
                    "index": 0,
                    "text": "aand"
                }]
            }))
        );
    }

    #[test]
    fn minimax_stream_state_accepts_reasoning_content_without_details() {
        let mut state = MiniMaxStreamState::default();
        let content_only = serde_json::json!({
            "choices": [{
                "delta": {
                    "reasoning_content": "Fallback reasoning"
                }
            }]
        });
        let metadata_only_details = serde_json::json!({
            "choices": [{
                "delta": {
                    "reasoning_content": " continues",
                    "reasoning_details": [{
                        "type": "reasoning.text",
                        "id": "reasoning-text-1",
                        "index": 0
                    }]
                }
            }]
        });

        assert_eq!(state.process(&content_only).reasoning, Some("Fallback reasoning".to_string()));
        assert_eq!(state.process(&metadata_only_details).reasoning, Some(" continues".to_string()));
        assert_eq!(
            state.provider_payload(),
            Some(serde_json::json!({
                MINIMAX_REASONING_DETAILS_PAYLOAD_KEY: [{
                    "type": "reasoning.text",
                    "id": "reasoning-text-1",
                    "index": 0
                }]
            }))
        );
    }

    #[test]
    fn minimax_tool_history_replays_reasoning_details_once_for_parallel_calls() {
        let details = serde_json::json!([{
            "type": "reasoning.text",
            "text": "Need two lookups"
        }]);
        let payload = serde_json::json!({
            MINIMAX_REASONING_DETAILS_PAYLOAD_KEY: details,
        });
        let message = AiMessage {
            role: "assistant".to_string(),
            content: String::new(),
            images: Vec::new(),
            tool_call_id: None,
            tool_calls: vec![
                ToolCallRef {
                    id: "call_1".to_string(),
                    name: "list_tables".to_string(),
                    arguments: serde_json::json!({"schema": "public"}),
                    provider_payload: Some(payload),
                },
                ToolCallRef {
                    id: "call_2".to_string(),
                    name: "list_tables".to_string(),
                    arguments: serde_json::json!({"schema": "audit"}),
                    provider_payload: None,
                },
            ],
        };

        let config = minimax_test_config("https://api.minimax.io/v1");
        let messages = build_openai_chat_messages(&config, "system", std::slice::from_ref(&message));
        assert_eq!(messages[1]["reasoning_details"], details);
        assert_eq!(messages[1]["tool_calls"].as_array().unwrap().len(), 2);
        assert_eq!(messages[1]["tool_calls"][0]["function"]["arguments"], r#"{"schema":"public"}"#);

        let mut compatible = config;
        compatible.provider = AiProvider::OpenaiCompatible;
        let generic = build_openai_chat_messages(&compatible, "system", &[message]);
        assert!(generic[1].get("reasoning_details").is_none());
    }

    #[tokio::test]
    async fn minimax_connection_probe_accepts_split_reasoning() {
        let event = serde_json::json!({
            "choices": [{
                "delta": {
                    "reasoning_details": [{
                        "type": "reasoning.text",
                        "text": "Ready"
                    }]
                }
            }]
        });
        let stream = futures::stream::iter([Ok::<_, reqwest::Error>(bytes::Bytes::from(format!("data: {event}\n\n")))]);

        let (_, text) =
            measure_first_stream_chunk(stream, std::time::Instant::now(), false, false, true, &[]).await.unwrap();

        assert_eq!(text, "Ready");
    }

    #[tokio::test]
    async fn minimax_tool_stream_preserves_reasoning_details_for_replay() {
        let response = concat!(
            "data: {\"choices\":[{\"delta\":{\"reasoning_details\":[{\"type\":\"reasoning.text\",\"id\":\"reasoning-text-1\",\"index\":0,\"text\":\"Inspect\"}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning_details\":[{\"type\":\"reasoning.text\",\"id\":\"reasoning-text-1\",\"index\":0,\"text\":\" schema\"}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"list_tables\",\"arguments\":\"{\\\"schema\\\":\\\"public\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
            "data: [DONE]\n\n"
        );
        let (capture_endpoint, server) = spawn_json_capture_server("text/event-stream", response).await;
        let endpoint = capture_endpoint.trim_end_matches("/v1/messages").to_string();
        let mut request = minimax_test_request(endpoint);
        request.config.model = "MiniMax-M3.1-Flash".to_string();
        request.config.enable_thinking = false;
        request.config.runtime_effort = Some(AiEffortSelection::Enum("high".to_string()));
        request.messages[0]
            .images
            .push(AiInlineImage { media_type: "image/png".to_string(), data: "aGVsbG8=".to_string() });
        let details = serde_json::json!([{"type": "reasoning.text", "text": "Inspect tables"}]);
        request.messages.push(AiMessage {
            role: "assistant".to_string(),
            content: String::new(),
            images: vec![],
            tool_call_id: None,
            tool_calls: vec![ToolCallRef {
                id: "previous_call".to_string(),
                name: "list_tables".to_string(),
                arguments: serde_json::json!({"schema": "public"}),
                provider_payload: Some(serde_json::json!({MINIMAX_REASONING_DETAILS_PAYLOAD_KEY: details})),
            }],
        });
        request.messages.push(AiMessage {
            role: "tool".to_string(),
            content: "users".to_string(),
            images: vec![],
            tool_call_id: Some("previous_call".to_string()),
            tool_calls: vec![],
        });
        let tools = [crate::agent_events::ToolDefinition {
            name: "list_tables".into(),
            description: "List tables".into(),
            parameters: serde_json::json!({"type": "object", "properties": {"schema": {"type": "string"}}}),
            read_only: true,
            parallel_ok: true,
        }];
        let chunks = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = chunks.clone();

        let (calls, _) =
            stream_with_tools(&request.config, &request, "minimax-tool-test", &tools, &Notify::new(), move |chunk| {
                observed.lock().unwrap().push(chunk)
            })
            .await
            .unwrap();

        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "call_1");
        assert_eq!(calls[0].name, "list_tables");
        assert_eq!(calls[0].arguments, serde_json::json!({"schema": "public"}));
        assert_eq!(
            calls[0].provider_payload,
            Some(serde_json::json!({
                MINIMAX_REASONING_DETAILS_PAYLOAD_KEY: [{
                    "type": "reasoning.text",
                    "id": "reasoning-text-1",
                    "index": 0,
                    "text": "Inspect schema"
                }]
            }))
        );
        assert_eq!(
            chunks.lock().unwrap().iter().filter_map(|chunk| chunk.reasoning_delta.as_deref()).collect::<String>(),
            "Inspect schema"
        );

        let captured = server.await.unwrap();
        assert!(captured.headers.starts_with("POST /v1/chat/completions "));
        assert_eq!(captured.body["reasoning_split"], true);
        assert_eq!(captured.body["max_completion_tokens"], 64);
        assert_eq!(captured.body["model"], "MiniMax-M3.1-Flash");
        assert_eq!(captured.body["reasoning_effort"], "high");
        assert!(captured.body.get("thinking").is_none());
        assert_eq!(captured.body["tools"][0]["function"]["name"], "list_tables");
        assert_eq!(captured.body["messages"][1]["content"][1]["image_url"]["url"], "data:image/png;base64,aGVsbG8=");
        assert_eq!(captured.body["messages"][2]["reasoning_details"], details);
        assert_eq!(captured.body["messages"][2]["tool_calls"][0]["function"]["arguments"], r#"{"schema":"public"}"#);
        assert_eq!(captured.body["messages"][3]["tool_call_id"], "previous_call");
        assert_eq!(captured.body["messages"][3]["content"], "users");
    }

    #[test]
    fn runtime_provider_default_suppresses_legacy_thinking_toggle() {
        let mut config = AiConfig {
            provider: AiProvider::OpenaiCompatible,
            api_key: "key".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "https://example.com/v1".to_string(),
            model: "qwen3".to_string(),
            models: vec![],
            api_style: AiApiStyle::Completions,
            custom_headers: Default::default(),
            proxy_enabled: false,
            proxy_url: String::new(),
            skip_tls_verify: false,
            enable_thinking: false,
            reasoning_level: AiReasoningLevel::High,
            max_output_tokens: None,
            runtime_effort: Some(AiEffortSelection::ProviderDefault),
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
        let mut body = serde_json::json!({ "model": &config.model });

        apply_chat_completion_thinking_toggle(&mut body, &config);

        assert!(body.get("extra_body").is_none());
        assert!(body.get("reasoning_effort").is_none());

        config.runtime_effort = None;
        apply_chat_completion_thinking_toggle(&mut body, &config);
        assert!(body.get("extra_body").is_some());
    }

    #[tokio::test]
    async fn openai_tool_stream_finishes_without_done_marker_after_finish_reason() {
        use tokio::io::AsyncWriteExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (headers, body) = read_test_http_request(&mut socket).await;
            assert!(headers.starts_with("POST /v1/chat/completions "));
            assert!(!body.is_empty());
            let payload =
                concat!("data: {\"choices\":[{\"delta\":{\"content\":\"done\"},", "\"finish_reason\":\"stop\"}]}\n\n");
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n{:X}\r\n{}\r\n",
                payload.len(),
                payload
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            socket.flush().await.unwrap();
            let keep_alive = ": keep-alive\n\n";
            for _ in 0..20 {
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                let chunk = format!("{:X}\r\n{}\r\n", keep_alive.len(), keep_alive);
                if socket.write_all(chunk.as_bytes()).await.is_err() {
                    break;
                }
                if socket.flush().await.is_err() {
                    break;
                }
            }
        });

        let config = AiConfig {
            provider: AiProvider::OpenaiCompatible,
            api_key: "lm-studio".to_string(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: format!("http://{address}/v1"),
            model: "local-model".to_string(),
            models: Vec::new(),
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
        };
        let request = AiCompletionRequest {
            config: config.clone(),
            system_prompt: "Use tools when needed.".to_string(),
            messages: vec![AiMessage {
                role: "tool".to_string(),
                content: "query failed".to_string(),
                images: Vec::new(),
                tool_call_id: Some("call-1".to_string()),
                tool_calls: Vec::new(),
            }],
            task_contract: None,
            max_tokens: Some(64),
            prompt_cache_key: None,
        };
        let client = build_ai_http_client(&config, 10).unwrap();
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let captured = events.clone();

        let result = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            stream_openai_with_tools(&client, "lm-studio-test", &request, &[], &Notify::new(), &move |event| {
                captured.lock().unwrap().push(event);
            }),
        )
        .await
        .expect("stream should finish after the finish_reason grace period");

        result.expect("stream should succeed after the finish_reason grace period");
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|event| matches!(event, StreamToolEvent::Chunk(chunk) if chunk.delta == "done")));
        server.abort();
    }

    #[test]
    fn uses_reasoning_effort_to_disable_ollama_thinking() {
        let config = AiConfig {
            provider: AiProvider::Ollama,
            api_key: String::new(),
            auth_method: AiAuthMethod::Bearer,
            endpoint: "http://localhost:11434/v1".to_string(),
            model: "deepseek-r1:14b".to_string(),
            models: vec![],
            api_style: AiApiStyle::Completions,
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
        let mut body = serde_json::json!({
            "model": &config.model,
            "messages": [{ "role": "user", "content": TEST_PROMPT }],
        });

        apply_chat_completion_thinking_toggle(&mut body, &config);

        assert_eq!(body.get("reasoning_effort"), Some(&serde_json::json!("none")));
        assert!(body.get("extra_body").is_none());
    }

    #[test]
    fn parses_responses_text_from_current_and_nested_shapes() {
        assert_eq!(
            responses_text(&serde_json::json!({
                "output_text": "SELECT 1;"
            })),
            "SELECT 1;"
        );

        assert_eq!(
            responses_text(&serde_json::json!({
                "output": [{
                    "content": [{ "type": "output_text", "text": "SELECT 2;" }]
                }]
            })),
            "SELECT 2;"
        );
    }

    #[test]
    fn parses_openai_compatible_proxy_response_shapes() {
        assert_eq!(
            openai_response_text(&serde_json::json!({
                "choices": [{
                    "message": {
                        "content": [
                            { "type": "text", "text": "SELECT " },
                            { "type": "text", "text": "1;" }
                        ]
                    }
                }]
            })),
            "SELECT 1;"
        );

        assert_eq!(
            openai_stream_text(&serde_json::json!({
                "type": "response.output_text.delta",
                "delta": "SELECT 2;"
            }))
            .as_deref(),
            Some("SELECT 2;")
        );
    }

    #[test]
    fn parses_ollama_openai_reasoning_stream_chunks() {
        assert_eq!(
            openai_stream_reasoning(&serde_json::json!({
                "choices": [{ "delta": { "reasoning": "thinking..." } }]
            })),
            Some("thinking...")
        );
        assert_eq!(
            openai_stream_reasoning(&serde_json::json!({
                "choices": [{ "delta": { "thinking": "planning..." } }]
            })),
            Some("planning...")
        );
    }

    #[test]
    fn parses_gemini_text_and_provider_aliases() {
        let data = serde_json::json!({
            "candidates": [{
                "content": {
                    "parts": [
                        { "text": "SELECT " },
                        { "text": "1;" }
                    ]
                }
            }]
        });

        assert_eq!(gemini_text(&data), "SELECT 1;");

        let claude: AiConfig = serde_json::from_value(serde_json::json!({
            "provider": "anthropic",
            "apiKey": "key",
            "endpoint": "https://api.anthropic.com/v1/messages",
            "model": "claude-sonnet-4-20250514"
        }))
        .unwrap();

        assert!(matches!(claude.provider, AiProvider::Claude));
    }

    #[test]
    fn serializes_integer_effort_special_values_in_camel_case() {
        let capability = AiEffortCapability::Integer {
            min: 128,
            max: 32_768,
            step: 1,
            default: AiEffortSelection::Integer(-1),
            special_values: vec![AiEffortOption {
                id: "auto".to_string(),
                label: "Auto".to_string(),
                description: None,
                selection: AiEffortSelection::Integer(-1),
            }],
            source: AiCapabilitySource::OfficialRegistry,
        };

        let value = serde_json::to_value(&capability).unwrap();
        assert!(value.get("specialValues").is_some());
        assert!(value.get("special_values").is_none());
        assert_eq!(serde_json::from_value::<AiEffortCapability>(value).unwrap(), capability);
    }

    // ------------------------------------------------------------------
    // with_retry / with_stream_retry unit tests
    // ------------------------------------------------------------------

    #[tokio::test]
    async fn inline_cancel_wins_before_registration_and_before_provider_dispatch() {
        use super::{
            cancel_stream, inline_stream_id, register_stream, unregister_stream, Uuid, AGENT_CANCELLED_ERROR,
            AI_STREAMS,
        };
        for cancel_first in [false, true] {
            let id = format!("inline-sql:{}", Uuid::new_v4());
            if cancel_first {
                assert!(cancel_stream(&id).await);
                assert!(cancel_stream(&id).await);
            }
            let cancelled = register_stream(&id).await;
            if !cancel_first {
                assert!(cancel_stream(&id).await);
            }
            // Even validation of this unsupported provider must not run.
            let request = prompt_cache_test_request(test_config(AiProvider::CodexCli), None);
            assert_eq!(
                stream(&id, &request, &cancelled, |_| panic!("unexpected chunk")).await.unwrap_err(),
                AGENT_CANCELLED_ERROR
            );
            unregister_stream(&id).await;
            assert!(!AI_STREAMS.read().await.early_cancels.contains(&inline_stream_id(&id).unwrap()));
        }
        assert!(!cancel_stream(&Uuid::new_v4().to_string()).await);
    }

    fn retry_config(max_retries: Option<u32>) -> AiConfig {
        serde_json::from_value(serde_json::json!({
            "provider": "openai",
            "model": "gpt-4",
            "maxRetries": max_retries,
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn retry_succeeds_on_first_attempt() {
        let cfg = retry_config(Some(2));
        let result = with_retry(&cfg, || async { Ok::<&str, String>("ok") }).await;
        assert_eq!(result, Ok("ok"));
    }

    #[tokio::test]
    async fn retry_succeeds_after_transient_error() {
        let cfg = retry_config(Some(2));
        let mut calls = 0;
        let result = with_retry(&cfg, || {
            calls += 1;
            async move {
                if calls == 1 {
                    Err("rate limit exceeded (429)".to_string())
                } else {
                    Ok::<&str, String>("recovered")
                }
            }
        })
        .await;
        assert_eq!(result, Ok("recovered"));
        assert_eq!(calls, 2);
    }

    /// End-to-end proof for #8658: a **real** transport failure (connection
    /// refused) must be tagged, classified as retryable, and retried.
    /// `transport_failures_are_classified_and_retryable` covers classification in
    /// isolation; this test proves the retry actually happens.
    #[tokio::test]
    async fn retry_recovers_from_a_real_transport_failure() {
        let cfg = retry_config(Some(2));
        // Reserve a port, then drop the listener so the connection is refused.
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let client = reqwest::Client::new();
        let mut attempts = 0;
        let result = with_retry(&cfg, || {
            attempts += 1;
            let client = client.clone();
            async move {
                if attempts == 1 {
                    let error = client
                        .post(format!("http://127.0.0.1:{port}/v1/responses"))
                        .json(&serde_json::json!({ "model": "test" }))
                        .send()
                        .await
                        .map_err(|error| format_request_error("AI", error))
                        .unwrap_err();
                    assert!(error.starts_with("[network] AI request failed: "), "unexpected error: {error}");
                    Err(error)
                } else {
                    Ok::<&str, String>("recovered")
                }
            }
        })
        .await;

        assert_eq!(result, Ok("recovered"));
        assert_eq!(attempts, 2, "the transport failure must have been retried once");
    }

    #[tokio::test]
    async fn retry_exhausts_and_returns_last_error() {
        let cfg = retry_config(Some(1)); // max 1 → 2 attempts total
        let result = with_retry(&cfg, || async { Err::<(), _>("gateway timeout (504)".to_string()) }).await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("504"));
    }

    #[tokio::test]
    async fn retry_zero_means_no_retry() {
        let cfg = retry_config(Some(0));
        let mut calls = 0;
        let result = with_retry(&cfg, || {
            calls += 1;
            async move { Err::<(), _>("rate limit exceeded (429)".to_string()) }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(calls, 1, "maxRetries=0 should not retry");
    }

    #[tokio::test]
    async fn retry_stops_on_non_retryable_error() {
        let cfg = retry_config(Some(3));
        let mut calls = 0;
        let result = with_retry(&cfg, || {
            calls += 1;
            async move { Err::<(), _>("unauthorized (401)".to_string()) }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(calls, 1, "auth errors are not retryable");
    }

    #[tokio::test]
    async fn retry_honours_retry_after_from_error() {
        // Verify that a [retry-after:N] tag in the error forces the delay
        // to be at least N seconds.  We use a tight timing assertion: the
        // sleep call inside with_retry must take ≥ 1 second when the error
        // carries [retry-after:1].
        let cfg = retry_config(Some(2));
        let start = std::time::Instant::now();
        let mut calls = 0;
        let result = with_retry(&cfg, || {
            calls += 1;
            async move {
                if calls == 1 {
                    Err("[retry-after:1]rate limit exceeded (429)".to_string())
                } else {
                    Ok::<&str, String>("ok")
                }
            }
        })
        .await;
        let elapsed = start.elapsed();
        assert_eq!(result, Ok("ok"));
        assert_eq!(calls, 2);
        assert!(elapsed.as_millis() >= 800, "expected ≥1s Retry-After delay, got {}ms", elapsed.as_millis());
    }

    #[tokio::test]
    async fn stream_retry_succeeds_on_first_attempt() {
        let cfg = retry_config(Some(2));
        let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let result = with_stream_retry(&cfg, &emitted, None, || async { Ok::<&str, String>("ok") }).await;
        assert_eq!(result, Ok("ok"));
    }

    #[tokio::test]
    async fn stream_retry_does_not_retry_after_content_emitted() {
        let cfg = retry_config(Some(3));
        let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)); // content already out
        let mut calls = 0;
        let result = with_stream_retry(&cfg, &emitted, None, || {
            calls += 1;
            async move { Err::<(), _>("rate limit exceeded (429)".to_string()) }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(calls, 1, "should not retry once content has been emitted");
    }

    #[tokio::test]
    async fn stream_retry_retries_before_content_emitted() {
        let cfg = retry_config(Some(2));
        let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut calls = 0;
        let result = with_stream_retry(&cfg, &emitted, None, || {
            calls += 1;
            async move {
                if calls == 1 {
                    Err("gateway timeout (504)".to_string())
                } else {
                    Ok::<&str, String>("recovered")
                }
            }
        })
        .await;
        assert_eq!(result, Ok("recovered"));
        assert_eq!(calls, 2);
    }

    #[tokio::test]
    async fn stream_retry_cancels_during_backoff() {
        let cfg = retry_config(Some(2));
        let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancel = tokio::sync::Notify::new();

        // Cancel immediately — the retry loop should notice during its first
        // back-off sleep and return the cancellation error.
        cancel.notify_one();

        let mut calls = 0;
        let result = with_stream_retry(&cfg, &emitted, Some(&cancel), || {
            calls += 1;
            async move {
                if calls == 1 {
                    Err("rate limit exceeded (429)".to_string())
                } else {
                    Ok::<&str, String>("never")
                }
            }
        })
        .await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("cancelled"));
        assert_eq!(calls, 1);
    }

    // ------------------------------------------------------------------
    // Retry-After / classify_error helpers
    // ------------------------------------------------------------------

    #[test]
    fn test_parse_retry_after_from_error() {
        assert_eq!(parse_retry_after("[retry-after:5]rate limit exceeded"), Some(std::time::Duration::from_secs(5)));
        assert_eq!(parse_retry_after("[retry-after:120]gateway timeout"), Some(std::time::Duration::from_secs(120)));
        assert_eq!(parse_retry_after("rate limit exceeded"), None);
        assert_eq!(parse_retry_after("[retry-after:abc]error"), None);
        assert_eq!(parse_retry_after(""), None);
    }

    #[test]
    fn test_retry_after_secs_from_headers() {
        let mut headers = reqwest::header::HeaderMap::new();
        assert_eq!(retry_after_secs(&headers), None);

        headers.insert(reqwest::header::RETRY_AFTER, reqwest::header::HeaderValue::from_static("42"));
        assert_eq!(retry_after_secs(&headers), Some(42));

        let now = std::time::UNIX_EPOCH
            + std::time::Duration::from_secs(1_700_000_000)
            + std::time::Duration::from_millis(250);
        let future = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_001);
        assert_eq!(parse_retry_after_secs(&httpdate::fmt_http_date(future), now), Some(1));

        let past = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_699_999_999);
        assert_eq!(parse_retry_after_secs(&httpdate::fmt_http_date(past), now), Some(0));
        assert_eq!(parse_retry_after_secs("not-a-number", now), None);
    }

    #[test]
    fn test_maybe_tag_retry_after() {
        let mut headers = reqwest::header::HeaderMap::new();
        assert_eq!(maybe_tag_retry_after(&headers, "err".to_string()), "err");

        headers.insert(reqwest::header::RETRY_AFTER, reqwest::header::HeaderValue::from_static("30"));
        assert_eq!(maybe_tag_retry_after(&headers, "err".to_string()), "[retry-after:30]err");
    }

    #[test]
    fn test_is_retryable_error_covers_all_categories() {
        assert!(is_retryable_error("rate limit exceeded (429)"));
        assert!(is_retryable_error("gateway timeout (504)"));
        assert!(is_retryable_error("connection refused"));
        assert!(is_retryable_error("response body was empty"));
        assert!(!is_retryable_error("unauthorized (401)"));
        assert!(!is_retryable_error("model not found (404)"));
        assert!(!is_retryable_error("safety filter blocked"));
        assert!(!is_retryable_error("finishReason=MAX_TOKENS"));
    }

    /// `stream_error` embeds `HTTP <status>` in the diagnostic; verify that
    /// classification works on the patterns it produces, including the
    /// empty-body / non-JSON case that was previously classified as `unknown`.
    #[test]
    fn test_classify_error_from_stream_error_diagnostic() {
        // JSON parse succeeded, server error text included.
        assert_eq!(classify_error("HTTP 429: rate limit exceeded"), "rateLimit");
        assert_eq!(classify_error("HTTP 504: gateway timeout"), "timeout");
        assert_eq!(classify_error("HTTP 503: service unavailable"), "network");
        assert_eq!(classify_error("HTTP 502: bad gateway"), "network");
        // Empty body — the regression case: a bare 429 with no JSON payload.
        assert_eq!(classify_error("HTTP 429: empty response body"), "rateLimit");
        // Non-JSON body that still contains a rate-limit keyword.
        assert_eq!(classify_error("HTTP 429: <html>Too Many Requests</html>"), "rateLimit");
        // Auth failures must NOT be retryable.
        assert_eq!(classify_error("HTTP 401: unauthorized"), "auth");
        assert_eq!(classify_error("HTTP 403: forbidden"), "auth");
        assert!(!is_retryable_error("[auth] Claude API error (HTTP 401: unauthorized)"));
        assert!(!is_retryable_error("[auth] Claude API error (HTTP 403: forbidden)"));
    }

    /// Regression for #8658: a transport failure renders as
    /// `error sending request for url (…)`, which matched none of the network
    /// keywords, so it was classified `unknown` and never retried.
    #[test]
    fn transport_failures_are_classified_and_retryable() {
        // Untagged form, produced by builds before this change and by providers
        // that forward raw reqwest messages.
        let legacy = "AI request failed: error sending request for url (https://apihub.agnes-ai.com/v1/responses)";
        assert_eq!(classify_error(legacy), "network");
        assert!(is_retryable_error(legacy), "transport failure must be retryable: {legacy}");

        // Tagged form produced by `format_request_error`.
        let tagged = "[network] AI request failed: error sending request -> client error (Connect)";
        assert_eq!(classify_error(tagged), "network");
        assert!(is_retryable_error(tagged));

        // Other transport-level markers are retryable as well.
        assert_eq!(classify_error("unexpected eof while reading response"), "network");
        assert_eq!(classify_error("connection closed before message completed"), "network");
        assert_eq!(classify_error("broken pipe"), "network");

        // Non-transport failures keep their classification.
        assert_eq!(classify_error("AI request failed: invalid api key"), "auth");
        assert_eq!(classify_error("AI request failed: model not found"), "modelNotFound");
        assert!(!is_retryable_error("AI request failed: invalid api key"));

        // Mid-stream body truncation, surfaced to users as "Agent stream
        // stopped before completion". reqwest's Display is only
        // `error decoding response body`, so it used to be `unknown` and was
        // never retried.
        assert_eq!(classify_error("error decoding response body"), "network");
        assert!(is_retryable_error("error decoding response body"));
        assert_eq!(classify_error("error reading a body from connection"), "network");
        assert_eq!(classify_error("Agent stream stopped before completion: error decoding response body."), "network");
    }

    /// End-to-end proof that a mid-stream body truncation keeps its real cause
    /// and is classified as a retryable network failure.
    ///
    /// The server advertises a longer body than it sends and then closes, so the
    /// client only sees `error decoding response body`; the actionable cause
    /// lives on the error's source chain and must survive into the diagnostic.
    #[tokio::test]
    async fn truncated_stream_body_keeps_cause_chain_and_is_retryable() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            if let Ok((mut socket, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = std::io::Read::read(&mut socket, &mut buf);
                let _ = std::io::Write::write_all(
                    &mut socket,
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 5000\r\nConnection: close\r\n\r\n",
                );
                let _ = std::io::Write::write_all(&mut socket, b"data: {\"delta\":\"par");
                let _ = std::io::Write::flush(&mut socket);
                let _ = socket.shutdown(std::net::Shutdown::Both);
            }
        });

        let error = reqwest::Client::new()
            .get(format!("http://{addr}/v1/responses"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap_err();
        let message = format_response_body_error("AI", error);
        server.join().ok();

        assert!(message.starts_with("[network] AI response body failed: "), "unexpected shape: {message}");
        assert!(message.contains("error decoding response body"), "top-level cause lost: {message}");
        assert!(message.contains("error reading a body from connection"), "real cause lost: {message}");
        assert!(message.contains(" -> "), "cause chain missing: {message}");
        assert!(is_retryable_error(&message), "mid-stream truncation must be retryable: {message}");
    }

    /// An explicit `[category]` tag is authoritative because its producer
    /// inspected the underlying error instead of guessing from the text.
    #[test]
    fn explicit_category_prefixes_win_over_keyword_matching() {
        assert_eq!(explicit_error_category("[network] boom"), Some("network"));
        assert_eq!(explicit_error_category("  [timeout] boom"), Some("timeout"));
        assert_eq!(explicit_error_category("[retry-after:12][network] boom"), Some("network"));
        // Tags owned by other producers fall through to keyword matching.
        assert_eq!(explicit_error_category("[claudeCodeNotInstalled] boom"), None);
        assert_eq!(explicit_error_category("[modelDiscoveryUnsupported] boom"), None);
        assert_eq!(explicit_error_category("no tag"), None);

        // `maybe_tag_retry_after` prepends its own bracket group.
        assert_eq!(classify_error("[retry-after:30][auth] Claude API error (HTTP 401)"), "auth");
        assert!(!is_retryable_error("[retry-after:30][auth] Claude API error (HTTP 401)"));
    }

    #[test]
    fn redact_url_query_strips_credentials_and_keeps_surrounding_text() {
        assert_eq!(
            redact_url_query("error for url (https://example.com/v1/models?key=secret)"),
            "error for url (https://example.com/v1/models)"
        );
        assert_eq!(
            redact_url_query("http://127.0.0.1:9/x?token=abc then api.openai.com"),
            "http://127.0.0.1:9/x then api.openai.com"
        );
        assert_eq!(redact_url_query("https://example.com/v1#fragment"), "https://example.com/v1");
        // Text without a URL is returned unchanged, including bare question marks.
        assert_eq!(redact_url_query("why? because"), "why? because");

        // Credentials in the URL user-info must not survive either: the four
        // `[ai][test]` / `[ai][retry]` / `[ai][stream_retry]` log sites pass the
        // resolved endpoint straight into this function.
        assert_eq!(redact_url_query("https://user:password@gateway.example/v1"), "https://gateway.example/v1");
        assert_eq!(redact_url_query("https://token@gateway.example/v1/models"), "https://gateway.example/v1/models");
        assert_eq!(
            redact_url_query("https://user:password@gateway.example/v1/models?key=secret#top"),
            "https://gateway.example/v1/models"
        );
        // A `@` after the authority is a path character, not a credential.
        assert_eq!(redact_url_query("https://gateway.example/v1/@me"), "https://gateway.example/v1/@me");
        // Every URL in a longer diagnostic is redacted in place.
        assert_eq!(
            redact_url_query(
                "tried https://user:password@one.example/v1?key=secret then http://two.example:8080/v2#frag"
            ),
            "tried https://one.example/v1 then http://two.example:8080/v2"
        );
        // URL schemes are case-insensitive (RFC 3986 §3.1), so an upper-case scheme
        // must be redacted exactly like a lower-case one.
        assert_eq!(
            redact_url_query("HTTPS://user:password@gateway.example/v1/models?key=secret"),
            "HTTPS://gateway.example/v1/models"
        );
        assert_eq!(redact_url_query("HTTP://token@gateway.example/v1"), "HTTP://gateway.example/v1");
        // `resolve_endpoint` output is what the log sites actually redact, so a
        // credentialed endpoint must come out clean once resolved too.
        let credentialed = AiConfig {
            max_output_tokens: None,
            provider: AiProvider::OpenaiCompatible,
            endpoint: "https://user:password@gateway.example/v1".to_string(),
            ..test_config(AiProvider::OpenaiCompatible)
        };
        assert_eq!(redact_url_query(&resolve_endpoint(&credentialed)), "https://gateway.example/v1/chat/completions");
    }

    // ------------------------------------------------------------------
    // stream_error integration tests (real reqwest::Response)
    // ------------------------------------------------------------------

    /// Send a real HTTP request against a local server returning a specific
    /// error status, then run the response through `stream_error` and verify
    /// the output format, classification, and Retry-After encoding.
    async fn call_stream_error(
        status: u16,
        reason: &'static str,
        body: &'static str,
        retry_after_secs: Option<u64>,
    ) -> String {
        let (url, _server) = spawn_error_server_with_body(status, reason, body, retry_after_secs).await;
        let resp = reqwest::Client::new()
            .post(&url)
            .json(&serde_json::json!({"model": "test"}))
            .send()
            .await
            .expect("request to test server failed");
        stream_error(resp, "TestProvider", &[]).await
    }

    #[tokio::test]
    async fn stream_error_empty_body_429_is_retryable() {
        let err = call_stream_error(429, "Too Many Requests", "", None).await;
        // Expected format: [{classify}] {fallback} API error (HTTP {status}: {detail})
        assert!(err.contains("[rateLimit]"), "429 with empty body should classify as rateLimit, got: {err}");
        assert!(err.contains("HTTP 429: empty response body"), "got: {err}");
        assert!(is_retryable_error(&err), "stream_error 429 must be retryable, got: {err}");
    }

    #[tokio::test]
    async fn stream_error_empty_body_429_triggers_retry() {
        let (url, _server) = spawn_error_server_with_body(429, "Too Many Requests", "", None).await;

        let cfg = retry_config(Some(2));
        let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut calls = 0;

        let result = with_stream_retry(&cfg, &emitted, None, || {
            calls += 1;
            let url = url.clone();
            async move {
                if calls == 1 {
                    let resp = reqwest::Client::new()
                        .post(&url)
                        .json(&serde_json::json!({"model": "test"}))
                        .send()
                        .await
                        .expect("request failed");
                    Err(stream_error(resp, "TestProvider", &[]).await)
                } else {
                    Ok::<(), String>(())
                }
            }
        })
        .await;
        assert!(result.is_ok(), "should retry after stream_error 429, got: {result:?}");
        assert_eq!(calls, 2);
    }

    #[tokio::test]
    async fn stream_error_preserves_retry_after_from_headers() {
        let err = call_stream_error(429, "Too Many Requests", r#"{"error":{"message":"rate limit"}}"#, Some(5)).await;
        // The Retry-After: 5 header should be encoded as [retry-after:5] prefix.
        assert!(err.starts_with("[retry-after:5]"), "Retry-After should be prepended, got: {err}");
        assert!(err.contains("[rateLimit]"), "got: {err}");
        assert!(err.contains("rate limit"), "should include original error detail, got: {err}");
    }

    #[tokio::test]
    async fn stream_error_retry_after_extends_backoff() {
        // If the response says Retry-After: 1, the first retry must wait ≥ 800ms
        // (after jitter) rather than the default 500ms.
        let (url, _server) =
            spawn_error_server_with_body(429, "Too Many Requests", r#"{"error":{"message":"rate limit"}}"#, Some(1))
                .await;

        let cfg = retry_config(Some(2));
        let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let start = std::time::Instant::now();
        let mut calls = 0;

        let result = with_stream_retry(&cfg, &emitted, None, || {
            calls += 1;
            let url = url.clone();
            async move {
                if calls == 1 {
                    let resp = reqwest::Client::new()
                        .post(&url)
                        .json(&serde_json::json!({"model": "test"}))
                        .send()
                        .await
                        .expect("request failed");
                    Err(stream_error(resp, "TestProvider", &[]).await)
                } else {
                    Ok::<(), String>(())
                }
            }
        })
        .await;
        let elapsed = start.elapsed();
        assert!(result.is_ok());
        assert_eq!(calls, 2);
        assert!(elapsed.as_millis() >= 800, "Retry-After: 1 should force ≥1s delay, got {}ms", elapsed.as_millis());
    }

    #[tokio::test]
    async fn stream_error_non_json_429_body_is_retryable() {
        // Some proxies return HTML or plain text for 429.
        let err = call_stream_error(429, "Too Many Requests", "<html>Too Many Requests</html>", None).await;
        assert!(
            err.contains("[rateLimit]"),
            "non-JSON body containing 'rate' keyword should classify as rateLimit, got: {err}"
        );
        assert!(err.contains("<html>"), "raw body should be preserved in detail, got: {err}");
        assert!(is_retryable_error(&err));
    }

    #[tokio::test]
    async fn stream_error_401_is_not_retryable() {
        let err = call_stream_error(401, "Unauthorized", r#"{"error":{"message":"invalid api key"}}"#, None).await;
        assert!(err.contains("[auth]"), "got: {err}");
        assert!(err.contains("HTTP 401"), "got: {err}");
        assert!(!is_retryable_error(&err), "401 must not be retryable");
    }

    // ------------------------------------------------------------------
    // credential redaction (stream + non-stream + retry logs)
    // ------------------------------------------------------------------

    #[test]
    fn sensitive_values_collects_api_key_and_custom_header_values() {
        let config: AiConfig = serde_json::from_value(serde_json::json!({
            "provider": "openai",
            "model": "gpt-4",
            "apiKey": "short",
            "customHeaders": {
                "X-Gateway-Token": "gateway-token-1234",
                "Authorization": "Bearer gateway-token-1234",
                "X-Api-Key": "tiny",
                "X-Short": "abc",
            },
        }))
        .unwrap();

        let secrets = sensitive_values(&config);
        assert!(secrets.iter().any(|value| value == "short"), "got: {secrets:?}");
        assert!(secrets.iter().any(|value| value == "gateway-token-1234"), "got: {secrets:?}");
        assert!(secrets.iter().any(|value| value == "Bearer gateway-token-1234"), "got: {secrets:?}");
        assert!(secrets.iter().any(|value| value == "tiny"), "got: {secrets:?}");
        // Values below the minimum length are ignored so ordinary prose is not mangled.
        assert!(!secrets.iter().any(|value| value == "abc"), "got: {secrets:?}");
    }

    #[test]
    fn redact_secrets_removes_bare_custom_authorization_credentials() {
        let config: AiConfig = serde_json::from_value(serde_json::json!({
            "provider": "openai",
            "model": "gpt-4",
            "apiKey": "short",
            "customHeaders": { "Authorization": "Bearer gateway-token-1234" },
        }))
        .unwrap();

        let detail = redact_secrets("upstream rejected token gateway-token-1234", &sensitive_values(&config));
        assert!(!detail.contains("gateway-token-1234"), "credential leaked: {detail}");
        assert!(detail.contains("***"), "redaction marker missing: {detail}");
    }

    #[test]
    fn redact_secrets_scrubs_keys_headers_and_credentialed_urls() {
        let secrets = vec!["sk-super-secret-key".to_string(), "gateway-token-1234".to_string()];
        let body = serde_json::json!({
            "error": {
                "message": "invalid key sk-super-secret-key; Authorization: Bearer gateway-token-1234; see https://gw.example.com/v1?key=sk-super-secret-key"
            }
        });

        let detail = redacted_http_detail(&body, "fallback".to_string(), &secrets);
        assert!(!detail.contains("sk-super-secret-key"), "api key leaked: {detail}");
        assert!(!detail.contains("gateway-token-1234"), "custom header value leaked: {detail}");
        assert!(!detail.contains("key=sk-super-secret-key"), "credentialed URL query leaked: {detail}");
        assert!(detail.contains("***"), "redaction marker missing: {detail}");

        // Detail length is bounded so a proxy HTML page cannot flood the log.
        let huge = serde_json::json!({ "error": { "message": "y".repeat(4000) } });
        let bounded = redacted_http_detail(&huge, "fallback".to_string(), &[]);
        assert!(
            bounded.chars().count() <= super::MAX_ERROR_DETAIL_CHARS + 3,
            "detail must be bounded, got {} chars",
            bounded.chars().count()
        );
    }

    #[tokio::test]
    async fn stream_error_redacts_credentials_echoed_by_upstream() {
        // An upstream that echoes the request (proxy / misconfigured gateway) must
        // not turn the error body into a credential leak in the retry log.
        let body = r#"{"error":{"message":"invalid key sk-live-secret-9999 for https://api.example.com/v1?key=sk-live-secret-9999"}}"#;
        let (url, _server) = spawn_error_server_with_body(401, "Unauthorized", body, None).await;
        let resp = reqwest::Client::new().post(&url).send().await.expect("request to test server failed");

        let secrets = vec!["sk-live-secret-9999".to_string()];
        let err = stream_error(resp, "TestProvider", &secrets).await;

        assert!(!err.contains("sk-live-secret-9999"), "credential leaked in stream error: {err}");
        assert!(err.contains("***"), "redaction marker missing: {err}");
        assert!(err.contains("HTTP 401"), "status must be preserved: {err}");
        assert!(!is_retryable_error(&err), "401 must not be retryable");
    }

    // ------------------------------------------------------------------
    // merge_global_max_retries unit tests
    // ------------------------------------------------------------------

    fn test_config(provider: AiProvider) -> AiConfig {
        serde_json::from_value(serde_json::json!({
            "provider": serde_json::to_string(&provider).unwrap().trim_matches('"'),
            "model": "test-model",
        }))
        .unwrap()
    }

    fn prompt_cache_test_request(config: AiConfig, key: Option<&str>) -> AiCompletionRequest {
        AiCompletionRequest {
            config,
            system_prompt: "Be concise.".to_string(),
            messages: Vec::new(),
            task_contract: None,
            max_tokens: Some(64),
            prompt_cache_key: key.map(str::to_string),
        }
    }

    #[test]
    fn prompt_cache_key_is_injected_only_for_openai_responses() {
        let body = |config: AiConfig, key: Option<&str>| {
            let mut body = serde_json::json!({ "model": "test-model" });
            super::apply_prompt_cache_key(&mut body, &prompt_cache_test_request(config, key));
            body
        };
        let key_of = |value: &serde_json::Value| value.get("prompt_cache_key").cloned();

        let mut responses = test_config(AiProvider::Openai);
        responses.api_style = AiApiStyle::Responses;
        assert_eq!(key_of(&body(responses, Some("conv-42"))), Some(serde_json::Value::from("conv-42")));

        // The field is documented only for OpenAI's Responses API. Chat
        // completions, other providers, and empty keys must stay untouched.
        let mut completions = test_config(AiProvider::Openai);
        completions.api_style = AiApiStyle::Completions;
        assert_eq!(key_of(&body(completions, Some("conv-42"))), None);

        let mut compatible = test_config(AiProvider::OpenaiCompatible);
        compatible.api_style = AiApiStyle::Responses;
        assert_eq!(key_of(&body(compatible, Some("conv-42"))), None);

        let mut responses = test_config(AiProvider::Openai);
        responses.api_style = AiApiStyle::Responses;
        assert_eq!(key_of(&body(responses.clone(), Some(""))), None);
        assert_eq!(key_of(&body(responses, None)), None);
    }

    #[test]
    fn merge_global_max_retries_sets_for_api_providers() {
        for provider in &[
            AiProvider::Claude,
            AiProvider::AnthropicCompatible,
            AiProvider::Openai,
            AiProvider::OpenaiCompatible,
            AiProvider::Custom,
            AiProvider::Gemini,
            AiProvider::Deepseek,
            AiProvider::Kimi,
            AiProvider::Qwen,
            AiProvider::Ollama,
            AiProvider::MiniMax,
        ] {
            let mut config = test_config(provider.clone());
            config.max_retries = None;
            merge_global_max_retries(&mut config, 3);
            assert_eq!(config.max_retries, Some(3), "merge should set max_retries for {provider:?}");
        }
    }

    #[test]
    fn merge_global_max_retries_skips_cli_providers() {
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
            let mut config = test_config(provider.clone());
            config.max_retries = None;
            merge_global_max_retries(&mut config, 0);
            assert_eq!(config.max_retries, None, "merge must not touch CLI provider {provider:?}");
        }
    }

    // ------------------------------------------------------------------
    // End-to-end: max_retries=0 prevents retry even against a real server
    // ------------------------------------------------------------------

    /// Spawn a TCP server that returns 429 for every connection and counts them.
    /// Returns (url, count, handle).  Abort the handle after the test.
    async fn spawn_counting_429_server(
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicU32>, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let url = format!("http://{addr}/v1/messages");
        let count = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let count2 = count.clone();

        let handle = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                count2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut buf = vec![0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let resp = b"HTTP/1.1 429 Too Many Requests\r\n\
                    Content-Type: application/json\r\n\
                    Content-Length: 0\r\n\
                    Connection: close\r\n\r\n";
                let _ = socket.write_all(resp).await;
            }
        });

        (url, count, handle)
    }

    #[tokio::test]
    async fn test_connection_core_no_retry_when_max_retries_zero() {
        let (url, count, server) = spawn_counting_429_server().await;

        let mut config: AiConfig = serde_json::from_value(serde_json::json!({
            "provider": "claude",
            "apiKey": "sk-test",
            "model": "claude-sonnet-4",
            "endpoint": url,
        }))
        .unwrap();
        config.max_retries = Some(0);

        let result = test_connection_core(&config).await;
        assert!(result.is_err(), "429 should fail, got: {result:?}");

        server.abort();
        let requests = count.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(requests, 1, "max_retries=0 should mean exactly 1 request, got {requests}");
    }

    // ------------------------------------------------------------------
    // #8658 verification: what the connection test does with the two failure
    // shapes shown in the report (transport failure / stream without text).
    // ------------------------------------------------------------------

    /// Spawns a TCP server that plays one scripted reply per connection.
    ///
    /// `None` drops the connection without any HTTP reply (a transport
    /// failure); `Some(body)` answers `200 text/event-stream` with that body and
    /// then closes the socket (EOF). The last script entry is reused for any
    /// further connection. Returns `(base_url, request_count, request_lines,
    /// handle)`; `request_lines` holds the request line of every connection
    /// (`POST /v1/responses HTTP/1.1`), so a test can assert which route the
    /// payload was actually sent to.
    async fn spawn_scripted_stream_server(
        replies: Vec<Option<String>>,
    ) -> (
        String,
        std::sync::Arc<std::sync::atomic::AtomicU32>,
        std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        tokio::task::JoinHandle<()>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let url = format!("http://{addr}");
        let count = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let count2 = count.clone();
        let request_lines = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let request_lines2 = request_lines.clone();

        let handle = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let index = count2.fetch_add(1, std::sync::atomic::Ordering::SeqCst) as usize;
                let mut buf = vec![0u8; 8192];
                let read = socket.read(&mut buf).await.unwrap_or(0);
                let request_line = String::from_utf8_lossy(&buf[..read]).lines().next().unwrap_or_default().to_string();
                if let Ok(mut seen) = request_lines2.lock() {
                    seen.push(request_line);
                }
                if let Some(Some(body)) = replies.get(index).or_else(|| replies.last()) {
                    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(body.as_bytes()).await;
                }
                let _ = socket.shutdown().await;
            }
        });

        (url, count, request_lines, handle)
    }

    /// The five events the Agens gateway streamed before it closed the stream
    /// in the report, with the last one carrying the visible text delta in the
    /// standard Responses streaming shape.
    const RESPONSES_STREAM_WITH_TEXT: &str = concat!(
        "data: {\"type\":\"response.created\"}\n\n",
        "data: {\"type\":\"response.in_progress\"}\n\n",
        "data: {\"type\":\"response.output_item.added\",\"output_index\":0}\n\n",
        "data: {\"type\":\"response.content_part.added\",\"output_index\":0}\n\n",
        "data: {\"type\":\"response.output_text.delta\",\"output_index\":0,\"delta\":\"OK\"}\n\n",
    );

    /// Same event count, but no event carries any text field at all — the shape
    /// the report shows (`5 data event(s) and 5 JSON event(s)`, then EOF).
    const RESPONSES_STREAM_WITHOUT_TEXT: &str = concat!(
        "data: {\"type\":\"response.created\"}\n\n",
        "data: {\"type\":\"response.in_progress\"}\n\n",
        "data: {\"type\":\"response.output_item.added\",\"output_index\":0}\n\n",
        "data: {\"type\":\"response.content_part.added\",\"output_index\":0}\n\n",
        "data: {\"type\":\"response.completed\",\"output_index\":0}\n\n",
    );

    /// Control shape: Chat Completions streaming delta, which the probe already
    /// understands.
    const CHAT_STREAM_WITH_TEXT: &str = "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}\n\ndata: [DONE]\n\n";

    fn responses_test_config(url: &str, max_retries: u32) -> AiConfig {
        serde_json::from_value(serde_json::json!({
            "provider": "openai",
            "apiKey": "sk-test",
            "model": "agnes-2.5-flash",
            "endpoint": url,
            "apiStyle": "responses",
            "maxRetries": max_retries,
        }))
        .unwrap()
    }

    /// `apiStyle=responses` + a normal Responses streaming reply must be a
    /// successful connection test.
    #[tokio::test]
    async fn test_connection_core_accepts_responses_stream_text_delta() {
        let (url, count, _request_lines, server) =
            spawn_scripted_stream_server(vec![Some(RESPONSES_STREAM_WITH_TEXT.to_string())]).await;
        let config = responses_test_config(&url, 0);

        let result = test_connection_core(&config).await;
        let requests = count.load(std::sync::atomic::Ordering::SeqCst);
        server.abort();

        assert!(result.is_ok(), "a Responses stream carrying text must connect (requests={requests}): {result:?}");
    }

    /// Control: the Chat Completions delta shape is recognised today.
    #[tokio::test]
    async fn test_connection_core_accepts_chat_stream_text_delta() {
        let (url, count, _request_lines, server) =
            spawn_scripted_stream_server(vec![Some(CHAT_STREAM_WITH_TEXT.to_string())]).await;
        let config = responses_test_config(&url, 0);

        let result = test_connection_core(&config).await;
        let requests = count.load(std::sync::atomic::Ordering::SeqCst);
        server.abort();

        assert!(result.is_ok(), "the Chat delta shape must connect (requests={requests}): {result:?}");
    }

    /// Regression for the reported misconfiguration: a provider whose endpoint was
    /// saved as `/chat/completions` while `apiStyle=responses` must still POST the
    /// Responses payload to `/responses`. The old resolution kept the chat path,
    /// so the gateway answered in a shape the probe could not read.
    #[tokio::test]
    async fn test_connection_core_sends_responses_payload_to_the_responses_route() {
        let (url, _count, request_lines, server) =
            spawn_scripted_stream_server(vec![Some(RESPONSES_STREAM_WITH_TEXT.to_string())]).await;
        let config: AiConfig = serde_json::from_value(serde_json::json!({
            "provider": "openai-compatible",
            "apiKey": "sk-test",
            "model": "agnes-2.5-flash",
            "endpoint": format!("{url}/v1/chat/completions"),
            "apiStyle": "responses",
            "maxRetries": 0,
        }))
        .unwrap();

        let result = test_connection_core(&config).await;
        server.abort();

        let seen = request_lines.lock().map(|guard| guard.clone()).unwrap_or_default();
        assert_eq!(seen.len(), 1, "expected exactly one request, saw {seen:?}");
        assert!(
            seen[0].starts_with("POST /v1/responses "),
            "a Responses payload must not be sent to the chat route: {:?}",
            seen[0]
        );
        assert!(result.is_ok(), "the Responses stream must connect: {result:?}");
    }

    /// Built-in `openai` pointed at a keyless custom / self-hosted endpoint must
    /// be testable directly during configuration and return OK (#17136).
    #[tokio::test]
    async fn test_connection_core_accepts_keyless_custom_openai_endpoint() {
        let (url, count, _request_lines, server) =
            spawn_scripted_stream_server(vec![Some(CHAT_STREAM_WITH_TEXT.to_string())]).await;
        let config: AiConfig = serde_json::from_value(serde_json::json!({
            "provider": "openai",
            "apiKey": "",
            "model": "qwen-local",
            "endpoint": format!("{url}/v1/chat/completions"),
            "apiStyle": "completions",
            "maxRetries": 0,
        }))
        .unwrap();

        let result = test_connection_core(&config).await;
        let requests = count.load(std::sync::atomic::Ordering::SeqCst);
        server.abort();

        let ok = result.expect("keyless custom OpenAI endpoint must connect when server responds OK");
        assert!(ok.success);
        assert!(ok.message.starts_with("OK"), "unexpected message: {}", ok.message);
        assert_eq!(requests, 1);
    }

    /// A dropped connection must be retried and must recover on the next
    /// attempt (mode A of the report).
    #[tokio::test]
    async fn test_connection_core_recovers_from_dropped_connection() {
        let (url, count, _request_lines, server) =
            spawn_scripted_stream_server(vec![None, Some(CHAT_STREAM_WITH_TEXT.to_string())]).await;
        let config = responses_test_config(&url, 2);

        let result = test_connection_core(&config).await;
        let requests = count.load(std::sync::atomic::Ordering::SeqCst);
        server.abort();

        assert!(result.is_ok(), "the retry must recover from one dropped connection: {result:?}");
        assert_eq!(requests, 2, "expected exactly 2 attempts, got {requests}");
    }

    /// A stream that never yields visible text is retried but still fails —
    /// retrying cannot repair a persistently text-less stream (mode B).
    #[tokio::test]
    async fn test_connection_core_retries_but_cannot_repair_text_less_stream() {
        let (url, count, _request_lines, server) =
            spawn_scripted_stream_server(vec![Some(RESPONSES_STREAM_WITHOUT_TEXT.to_string())]).await;
        let config = responses_test_config(&url, 2);

        let result = test_connection_core(&config).await;
        let requests = count.load(std::sync::atomic::Ordering::SeqCst);
        server.abort();

        let error = result.expect_err("a text-less stream cannot succeed");
        assert!(error.contains("without text"), "unexpected error: {error}");
        assert!(error.contains("[emptyResponse]"), "unexpected category: {error}");
        assert_eq!(requests, 3, "expected 1 attempt + 2 retries, got {requests}");
    }

    #[test]
    fn parse_dynamic_effort_capability_reads_reasoning_levels_and_objects() {
        let model = serde_json::json!({
            "id": "gateway-model",
            "supported_reasoning_levels": [
                { "effort": "low" },
                "medium",
                { "effort": "high" },
                "bad\nvalue",
                "high"
            ]
        });
        let cap = parse_dynamic_effort_capability(&model, AiCapabilitySource::ProviderApi)
            .expect("expected reasoning levels capability");
        match cap {
            AiEffortCapability::Enum { options, .. } => {
                let ids: Vec<&str> = options.iter().map(|o| o.id.as_str()).collect();
                assert_eq!(ids, vec!["low", "medium", "high"]);
            }
            other => panic!("expected Enum capability, got {other:?}"),
        }
    }
}
