//! The AI assistant: its settings and its replies. Keys stay here. The application learns
//! only whether there is one, and hands in a new one when the user types it.

use std::sync::Arc;

use dbx_core::agent_events::AgentEvent;
use dbx_core::agent_loop::{AgentLoopContext, run_agent_loop};
use dbx_core::agent_tools::confirmed_write_sql_permissions;
use dbx_core::ai::{
    self, AiChatSelectionState, AiConfig, AiConfigItem, AiEffortCapability, AiEffortSelection, AiInlineImage,
    AiModelInfo,
};
use dbx_core::connection::AppState;
use dbx_core::production_safety::is_production_database;
use dbx_core::tool_approval;
use dbx_core::web_search::{WebSearchService, WebSearchStatus};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::ai_context::{self, Proposal};
use crate::session::{Session, configured};
use crate::settings::Nothing;
use crate::tasks::Task;
use crate::{plugin_ai, plugin_connections};

/// What the stored settings have that the user must not see: split_ai_config_secrets of
/// dbx-core keeps these fields encrypted.
const CLI_ENVIRONMENTS: &str = "CliEnv";
const HIDDEN: &str = "***";
const DELETED: &str = "The AI settings were deleted";

/// The settings of a provider as the application may have them.
fn shown(item: &AiConfigItem) -> Result<Value, String> {
    let mut value = serde_json::to_value(item).map_err(|error| error.to_string())?;
    let fields = value.as_object_mut().ok_or("The AI settings are no object")?;
    fields.retain(|name, _| !name.ends_with(CLI_ENVIRONMENTS) && name != "apiKey");
    fields.insert("hasKey".into(), (!item.config.api_key.is_empty()).into());
    let headers: Map<String, Value> =
        item.config.custom_headers.keys().map(|name| (name.clone(), Value::Null)).collect();
    fields.insert("customHeaders".into(), headers.into());
    fields.insert("proxyUrl".into(), shown_proxy(&item.config.proxy_url).into());
    Ok(value)
}

/// An address without the password in it.
fn shown_proxy(address: &str) -> String {
    match url::Url::parse(address) {
        Ok(mut url) if url.password().is_some() => {
            let _ = url.set_password(Some(HIDDEN));
            url.into()
        }
        _ => address.into(),
    }
}

/// The settings of a provider with what the user changed. What the application was not
/// shown, and so cannot send back, stays as it is stored.
fn changed(stored: Option<&AiConfigItem>, mut change: Map<String, Value>) -> Result<AiConfigItem, String> {
    let mut fields = match stored {
        Some(item) => serde_json::to_value(item).map_err(|error| error.to_string())?.as_object().cloned(),
        None => None,
    }
    .unwrap_or_default();
    let before = stored.map(|item| &item.config);
    if let Some(headers) = change.get_mut("customHeaders").and_then(Value::as_object_mut) {
        for (name, value) in headers.iter_mut().filter(|(_, value)| value.is_null()) {
            *value = before.and_then(|config| config.custom_headers.get(name)).cloned().unwrap_or_default().into();
        }
    }
    if change
        .get("proxyUrl")
        .and_then(Value::as_str)
        .zip(before)
        .is_some_and(|(new, old)| new == shown_proxy(&old.proxy_url))
    {
        change.remove("proxyUrl");
    }
    change.remove("hasKey");
    if change.get("apiKey").is_some_and(Value::is_null) {
        change.remove("apiKey");
    }
    fields.extend(change);
    fields.entry("apiKey").or_insert_with(|| "".into());
    serde_json::from_value(fields.into()).map_err(|error| error.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiSettings {
    configs: Vec<Value>,
    selection: AiChatSelectionState,
    max_agent_turns: u32,
    max_retries: u32,
    instructions: String,
    web_search: WebSearchStatus,
}

/// The settings to change; the others stay as they are stored.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiSettingsPatch {
    #[serde(default)]
    selection: Map<String, Value>,
    #[serde(default)]
    max_agent_turns: Option<u32>,
    #[serde(default)]
    max_retries: Option<u32>,
    #[serde(default)]
    instructions: Option<String>,
}

/// The settings of a provider while the user changes them. Without an ID they are new.
#[derive(Deserialize)]
pub(crate) struct AiConfigChange {
    #[serde(default)]
    id: String,
    change: Map<String, Value>,
}

#[derive(Deserialize)]
pub(crate) struct AiConfigId {
    id: String,
}

#[derive(Deserialize)]
pub(crate) struct AiModel {
    id: String,
    model: String,
}

#[derive(Serialize)]
pub(crate) struct AiTest {
    success: bool,
    message: String,
}

pub(crate) async fn config_item(state: &AppState, id: &str) -> Result<Option<AiConfigItem>, String> {
    Ok(state.storage.load_ai_configs().await?.into_iter().find(|item| item.id == id))
}

/// The settings as they would be with a change, ready for a request.
async fn draft(state: &AppState, request: AiConfigChange) -> Result<AiConfig, String> {
    let stored = config_item(state, &request.id).await?;
    let mut change = request.change;
    change.entry("id").or_insert_with(|| request.id.into());
    change.entry("name").or_insert_with(|| "".into());
    let mut config = changed(stored.as_ref(), change)?.config;
    with_retries(state, &mut config).await;
    Ok(config)
}

pub(crate) async fn with_retries(state: &AppState, config: &mut AiConfig) {
    ai::merge_global_max_retries(config, state.storage.load_max_retries().await.unwrap_or(ai::DEFAULT_MAX_RETRIES));
}

/// What a provider said, without the keys it may have repeated.
pub(crate) fn without_secrets(config: &AiConfig) -> impl Fn(String) -> String + use<> {
    let secrets = ai::sensitive_values(config);
    move |text| ai::redact_secrets(&text, &secrets)
}

impl Session {
    pub(crate) fn ai_settings(&self, _: Nothing) -> Result<AiSettings, String> {
        self.run(|state| async move {
            let storage = &state.storage;
            Ok(AiSettings {
                configs: storage.load_ai_configs().await?.iter().map(shown).collect::<Result<_, _>>()?,
                selection: storage.load_ai_chat_selection().await?.unwrap_or_default(),
                max_agent_turns: storage.load_max_agent_turns().await?,
                max_retries: storage.load_max_retries().await?,
                instructions: storage.load_ai_global_custom_instructions().await?,
                web_search: storage.load_web_search_status().await?,
            })
        })
    }

    pub(crate) fn update_ai_settings(&self, patch: AiSettingsPatch) -> Result<(), String> {
        self.run(move |state| async move {
            let storage = &state.storage;
            if !patch.selection.is_empty() {
                let stored = storage.load_ai_chat_selection().await?.unwrap_or_default();
                let mut fields = serde_json::to_value(stored).map_err(|error| error.to_string())?;
                fields.as_object_mut().into_iter().for_each(|fields| fields.extend(patch.selection.clone()));
                let selection = serde_json::from_value(fields).map_err(|error| error.to_string())?;
                storage.save_ai_chat_selection(&selection).await?;
            }
            if let Some(turns) = patch.max_agent_turns {
                storage.save_max_agent_turns(turns).await?;
            }
            if let Some(retries) = patch.max_retries {
                storage.save_max_retries(retries).await?;
            }
            if let Some(instructions) = patch.instructions {
                storage.save_ai_global_custom_instructions(&instructions).await?;
            }
            Ok(())
        })
    }

    /// Store the settings of a provider and return their ID.
    pub(crate) fn save_ai_config(&self, request: AiConfigChange) -> Result<String, String> {
        self.run(|state| async move {
            let stored = config_item(&state, &request.id).await?;
            let first = state.storage.load_ai_configs().await?.is_empty();
            let id = if stored.is_some() { request.id } else { uuid::Uuid::new_v4().to_string() };
            let mut change = request.change;
            change.insert("id".into(), id.clone().into());
            if first {
                change.insert("isDefault".into(), true.into());
            }
            state.storage.save_ai_config_item(&changed(stored.as_ref(), change)?).await?;
            Ok(id)
        })
    }

    pub(crate) fn delete_ai_config(&self, request: AiConfigId) -> Result<(), String> {
        self.run(|state| async move { state.storage.delete_ai_config(&request.id).await })
    }

    pub(crate) fn set_default_ai_config(&self, request: AiConfigId) -> Result<(), String> {
        self.run(|state| async move { state.storage.set_default_ai_config(&request.id).await })
    }

    pub(crate) fn test_ai_config(&self, request: AiConfigChange) -> Result<AiTest, String> {
        self.run(|state| async move {
            let config = draft(&state, request).await?;
            let clean = without_secrets(&config);
            let result = ai::test_connection_core(&config).await.map_err(&clean)?;
            Ok(AiTest { success: result.success, message: clean(result.message) })
        })
    }

    pub(crate) fn ai_models(&self, request: AiConfigChange) -> Result<Vec<AiModelInfo>, String> {
        self.run(|state| async move {
            let config = draft(&state, request).await?;
            ai::list_models_core(&config).await.map_err(without_secrets(&config))
        })
    }

    /// How hard a model can be told to think.
    pub(crate) fn ai_effort(&self, model: AiModel) -> Result<AiEffortCapability, String> {
        self.run(|state| async move {
            let mut config = config_item(&state, &model.id).await?.ok_or(DELETED)?.config;
            with_retries(&state, &mut config).await;
            ai::resolve_model_effort_core(&config, &model.model).await.map_err(without_secrets(&config))
        })
    }

    pub(crate) fn ai_proposal(&self, reply: Reply) -> Result<Option<Proposal>, String> {
        ai_context::proposal(reply.content, reply.kind)
    }

    /// Start on a reply. The updates of the task are the events of the agent loop.
    /// It is false when nobody waits for the answer any more.
    pub(crate) fn answer_tool(&self, answer: ToolAnswer) -> Result<bool, String> {
        Ok(tool_approval::resolve_tool_approval(&answer.session, &answer.approval, answer.allowed))
    }

    pub(crate) fn ask_ai(&self, question: Question) -> Result<String, String> {
        self.start(move |state, task| async move { reply(state, task, question).await })
    }
}

/// The user's answer to a tool that may change something.
#[derive(Deserialize)]
pub(crate) struct ToolAnswer {
    session: String,
    approval: String,
    allowed: bool,
}

#[derive(Deserialize)]
pub(crate) struct Reply {
    content: String,
    #[serde(default)]
    kind: Option<String>,
}

/// What the user asks, and where the chat is. See `prepare` in js/web-ai.ts for the rest.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Question {
    config_id: String,
    model: String,
    #[serde(default)]
    effort: Option<AiEffortSelection>,
    connection_id: String,
    mode: String,
    /// The statement that changes something and that the user has agreed to, for this once.
    #[serde(default)]
    confirmed_sql: Option<String>,
    #[serde(default)]
    images: Vec<AiInlineImage>,
    #[serde(default)]
    web_search: bool,
    /// The connections of plugins whose tools it may use.
    #[serde(default)]
    plugin_connections: Vec<String>,
    /// What a plugin handed over, when the chat is about that.
    #[serde(default)]
    plugin_context: Option<Value>,
    #[serde(flatten)]
    rest: Map<String, Value>,
}

async fn reply(state: Arc<AppState>, task: Arc<Task>, question: Question) -> Result<(), String> {
    let item = config_item(&state, &question.config_id).await?.ok_or(DELETED)?;
    let mut config = item.config;
    if ai::is_cli_provider(&config.provider) {
        return Err("AI providers that are a command are not supported by this client.".into());
    }
    config.model = question.model;
    config.runtime_effort = question.effort;
    with_retries(&state, &mut config).await;
    let clean = without_secrets(&config);

    let agent = question.mode == "agent";
    for id in &question.plugin_connections {
        // One that cannot be opened has no tools, and the reply goes on without them.
        let _ = plugin_connections::revive(&state, id).await;
    }
    let mut wanted = question.rest;
    if let Some(context) = question.plugin_context {
        wanted.insert("pluginContext".into(), context);
        if !agent {
            wanted.insert("config".into(), json!({"maxOutputTokens": config.max_output_tokens}));
            wanted.insert("instructions".into(), state.storage.load_ai_global_custom_instructions().await?.into());
            let mut talk = ai_context::plugin_talk(wanted.into())?;
            talk.attach(question.images);
            return plugin_ai::talk(&task, config, talk).await;
        }
    }
    let connection = configured(&state, &question.connection_id).await?;
    wanted.insert("mode".into(), question.mode.into());
    wanted.insert("confirmed".into(), question.confirmed_sql.is_some().into());
    // The script needs to know that there are pictures, and not what is on them.
    let empty: Vec<_> =
        question.images.iter().map(|image| json!({"mediaType": image.media_type, "data": ""})).collect();
    wanted.insert("images".into(), empty.into());
    wanted.insert("instructions".into(), state.storage.load_ai_global_custom_instructions().await?.into());
    wanted.insert(
        "config".into(),
        json!({
            "provider": config.provider,
            "maxOutputTokens": config.max_output_tokens,
            "enableThinking": config.enable_thinking,
        }),
    );
    let mut request = tokio::select! {
        request = ai_context::prepare(&state, &task, &config, &connection, wanted) => request?,
        () = task.cancellation.cancelled() => return Ok(()),
    };

    if let Some(asked) = request.messages.last_mut().filter(|_| !question.images.is_empty()) {
        asked.images = question.images;
    }

    let confirmed = question.confirmed_sql;
    if confirmed.is_some() && connection.read_only && !state.write_unlock_windows.is_active(&connection.id).await {
        return Err("This connection is read-only.".into());
    }

    let web_search = if question.web_search {
        let config = state.storage.load_web_search_config().await?;
        Some(Arc::new(WebSearchService::new(&config).map_err(|error| error.to_string())?))
    } else {
        None
    };

    let session = uuid::Uuid::new_v4().to_string();
    let stop = ai::register_stream(&session).await;
    task.tell(&json!({"type": "session", "session": session})); // for the answers to what a tool asks
    let context = AgentLoopContext {
        state: Arc::clone(&state),
        connection_id: question.connection_id,
        selected_databases: request.selected_databases,
        plugin_connection_ids: question.plugin_connections,
        schema: request.schema,
        db_type: request.database_type,
        cli_mcp_server_command: None,
        sql_permissions: confirmed_write_sql_permissions(
            is_production_database(&connection, &request.database),
            confirmed.is_some(),
            confirmed,
        ),
        database: request.database,
        max_agent_turns: state.storage.load_max_agent_turns().await?,
        prompt_cache_key: None,
        session_id: Some(session.clone()),
        host_runtime: Some(tokio::runtime::Handle::current()),
        allow_skills: false,
        web_search,
    };
    let told = Arc::clone(&task);
    let run = run_agent_loop(
        &config,
        &request.system_prompt,
        &request.messages,
        &context,
        move |event: AgentEvent| told.tell(&event),
        &stop,
        Some(request.max_tokens),
        Some(&request.task_contract),
        agent,
    );
    let result = task
        .until_cancelled(run, async || {
            ai::cancel_stream(&session).await;
        })
        .await;
    ai::unregister_stream(&session).await;
    result.map(drop).map_err(clean)
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{AiConfigItem, changed, shown};

    fn stored() -> AiConfigItem {
        serde_json::from_value(json!({
            "id": "a", "name": "Mine", "isDefault": true, "provider": "openai-compatible", "apiKey": "sk-secret",
            "endpoint": "https://models.test/v1", "model": "large", "customHeaders": {"X-Token": "header-secret"},
            "proxyUrl": "http://me:proxy-secret@proxy.test:80/", "codexCliEnv": {"KEY": "env-secret"},
        }))
        .unwrap()
    }

    #[test]
    fn secrets_are_not_shown() {
        let shown = shown(&stored()).unwrap();
        assert!(!shown.to_string().contains("secret"), "{shown}");
        assert_eq!(shown["hasKey"], true);
        assert_eq!(shown["customHeaders"], json!({"X-Token": null}));
    }

    #[test]
    fn what_was_not_shown_stays_as_it_is_stored() {
        let stored = stored();
        let mut change = shown(&stored).unwrap().as_object().cloned().unwrap();
        change.insert("model".into(), "small".into());
        let same = changed(Some(&stored), change.clone()).unwrap().config;
        assert_eq!((same.model.as_str(), same.api_key.as_str()), ("small", "sk-secret"));
        assert_eq!(same.custom_headers["X-Token"], "header-secret");
        assert_eq!(same.proxy_url, stored.config.proxy_url);
        assert_eq!(same.codex_cli_env["KEY"], "env-secret");

        change.extend([("apiKey".to_string(), Value::from("")), ("customHeaders".into(), json!({"X-New": "1"}))]);
        let other = changed(Some(&stored), change).unwrap().config;
        assert_eq!(other.api_key, "");
        assert_eq!(other.custom_headers.len(), 1);
    }
}
