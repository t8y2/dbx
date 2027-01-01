//! The models for the pages of plugins (pluginAiCompletion.ts), and the chats they open. A page
//! learns the names of the settings and models, and never an address or a key.

use std::cell::{Cell, RefCell};
use std::sync::Arc;

use dbx_core::ai::{self, AiCompletionRequest, AiConfigItem, AiEffortSelection, AiInlineImage, AiMessage};
use dbx_core::connection::AppState;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::ai::{config_item, with_retries, without_secrets};
use crate::ai_context;
use crate::plugin_pages::declared;
use crate::session::Session;
use crate::tasks::Task;

const GONE: &str = "AI configuration or model is no longer available. Refresh the model list.";
const FAILED: &str = "AI generation failed. Check the selected model in DBX AI settings.";
const LONGEST_PROMPT: usize = 100_000;
const LONGEST_NAME: usize = 256;
const MOST_TOKENS: u32 = 2048;
const LONGEST_ANSWER: usize = 16_000;
const MOST_MODELS: usize = 2000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Model<'a> {
    config_id: &'a str,
    name: &'a str,
    model: &'a str,
    is_default: bool,
}

async fn configs(state: &AppState) -> Result<Vec<AiConfigItem>, String> {
    let all = state.storage.load_ai_configs().await.map_err(|_| "Could not load AI configurations.")?;
    // A command would run an agent with tools, and this is for text.
    Ok(all.into_iter().filter(|item| !ai::is_cli_provider(&item.config.provider)).collect())
}

/// The settings a page named, with the model it named.
async fn chosen(state: &AppState, id: &str, model: &str) -> Result<AiConfigItem, String> {
    let model = model.trim();
    let item = config_item(state, id).await.ok().flatten();
    let mut item = item.filter(|item| !ai::is_cli_provider(&item.config.provider)).ok_or(GONE)?;
    if model.is_empty() || model.len() > LONGEST_NAME {
        return Err(GONE.into());
    }
    item.config.model = model.into();
    item.config.runtime_effort = None;
    with_retries(state, &mut item.config).await;
    Ok(item)
}

/// What a page asks about the models. None is for a method that is not about them.
pub(crate) async fn ask(state: &AppState, method: &str, params: &Value) -> Option<Result<Value, String>> {
    let named = |name: &str| params[name].as_str().unwrap_or_default();
    let found = match method {
        "host.ai.listProviders" => configs(state).await.map(|all| {
            all.iter().map(|item| json!({"configId": item.id, "name": item.name})).collect::<Vec<_>>().into()
        }),
        "host.ai.listModels" => configs(state).await.map(|all| {
            let mut found = Vec::new();
            for item in &all {
                let mut names = vec![item.config.model.as_str()];
                names.extend(item.config.models.iter().map(|model| model.name.as_str()));
                let mut seen = std::collections::HashSet::new();
                names.retain(|name| !name.is_empty() && seen.insert(*name));
                found.extend(names.into_iter().map(|model| {
                    let is_default = item.is_default && model == item.config.model;
                    json!(Model { config_id: &item.id, name: &item.name, model, is_default })
                }));
            }
            found.into()
        }),
        "host.ai.discoverModels" => {
            let found = async {
                let item = configs(state).await?.into_iter().find(|item| item.id == named("configId"));
                let mut item = item.ok_or("AI configuration is no longer available.")?;
                with_retries(state, &mut item.config).await;
                let models = ai::list_models_core(&item.config).await.map_err(
                    |_| "Could not fetch models. Enter a model ID manually or check the provider in DBX settings.",
                )?;
                let models = models.iter().take(MOST_MODELS).map(|model| {
                    let is_default = model.id == item.config.model;
                    json!(Model { config_id: &item.id, name: &item.name, model: &model.id, is_default })
                });
                Ok(models.collect::<Vec<_>>().into())
            };
            found.await
        }
        "host.ai.getEffortCapability" => {
            let found = async {
                let item = chosen(state, named("configId"), named("model")).await?;
                let effort = ai::resolve_model_effort_core(&item.config, &item.config.model).await;
                Ok(json!(effort.map_err(|_| "Could not resolve reasoning effort for the selected model.")?))
            };
            found.await
        }
        _ => return None,
    };
    Some(found)
}

/// A text that a page wants, and that the user has agreed to ask for.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Wanted {
    plugin: String,
    config_id: String,
    model: String,
    prompt: String,
    #[serde(default)]
    task: Option<String>,
    #[serde(default)]
    reasoning_effort: Option<AiEffortSelection>,
}

async fn generate(state: Arc<AppState>, task: Arc<Task>, wanted: Wanted) -> Result<(), String> {
    declared(&state, &wanted.plugin, "host.ai")?;
    if wanted.prompt.trim().is_empty() || wanted.prompt.chars().count() > LONGEST_PROMPT {
        return Err("Invalid AI prompt".into());
    }
    let mut config = chosen(&state, &wanted.config_id, &wanted.model).await?.config;
    if let Some(effort) = &wanted.reasoning_effort {
        let can = ai::resolve_model_effort_core(&config, &config.model).await;
        let can = can.map_err(|_| "Could not resolve reasoning effort for the selected model.")?;
        if !ai_context::fits_effort(&json!(can), &json!(effort))? {
            return Err("The selected reasoning effort is not supported by this model.".into());
        }
    }
    config.runtime_effort = wanted.reasoning_effort;
    config.max_output_tokens = Some(MOST_TOKENS);
    let request = AiCompletionRequest {
        config,
        system_prompt: ai_context::plugin_prompt(wanted.task)?,
        messages: vec![said("user", wanted.prompt)],
        task_contract: None,
        max_tokens: Some(MOST_TOKENS),
        prompt_cache_key: None,
    };
    let text = RefCell::new(String::new());
    let session = uuid::Uuid::new_v4().to_string();
    let stop = ai::register_stream(&session).await;
    let run = ai::stream(&session, &request, &stop, |chunk| {
        if !chunk.delta.is_empty() {
            text.borrow_mut().push_str(&chunk.delta);
            task.tell(&json!({"delta": chunk.delta}));
        }
    });
    let result = task.until_cancelled(run, async || _ = ai::cancel_stream(&session).await).await;
    ai::unregister_stream(&session).await;
    if task.cancellation.is_cancelled() {
        return Ok(());
    }
    // What a provider says can have its address in it, or a key.
    result.map_err(|_| FAILED)?;
    let text = text.into_inner();
    match text.trim() {
        "" => Err("AI returned an empty response.".into()),
        text if text.chars().count() > LONGEST_ANSWER => Err("AI response exceeded 16000 characters.".into()),
        text => {
            task.tell(&json!({"text": text}));
            Ok(())
        }
    }
}

fn said(role: &str, content: String) -> AiMessage {
    AiMessage { role: role.into(), content, images: Vec::new(), tool_call_id: None, tool_calls: Vec::new() }
}

/// What is asked about the data that a plugin handed to a chat. The model has no tools.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Talk {
    system_prompt: String,
    messages: Vec<AiMessage>,
    max_tokens: Option<u32>,
}

impl Talk {
    #[cfg(test)]
    fn messages(&self) -> &[AiMessage] {
        &self.messages
    }

    /// Put pictures to the question, which is what comes last.
    pub(crate) fn attach(&mut self, images: Vec<AiInlineImage>) {
        if let Some(asked) = self.messages.last_mut() {
            asked.images = images;
        }
    }
}

/// Reply in such a chat, with the events of the agent loop.
pub(crate) async fn talk(task: &Task, config: ai::AiConfig, talk: Talk) -> Result<(), String> {
    let clean = without_secrets(&config);
    let request = AiCompletionRequest {
        config,
        system_prompt: talk.system_prompt,
        messages: talk.messages,
        task_contract: None,
        max_tokens: talk.max_tokens,
        prompt_cache_key: None,
    };
    let session = uuid::Uuid::new_v4().to_string();
    let stop = ai::register_stream(&session).await;
    let ended = Cell::new(false);
    let run = ai::stream(&session, &request, &stop, |chunk| {
        if let Some(delta) = chunk.reasoning_delta.filter(|delta| !delta.is_empty()) {
            task.tell(&json!({"type": "reasoning_delta", "delta": delta}));
        }
        if !chunk.delta.is_empty() {
            task.tell(&json!({"type": "text_delta", "delta": chunk.delta}));
        }
        ended.set(ended.get() || chunk.done);
    });
    let result = task.until_cancelled(run, async || _ = ai::cancel_stream(&session).await).await;
    ai::unregister_stream(&session).await;
    result.map_err(clean)?;
    if !ended.get() && !task.cancellation.is_cancelled() {
        return Err("AI stream ended before completion".into());
    }
    Ok(())
}

/// The questions a page proposes for the assistant: those of its manifest, or its own.
#[derive(Deserialize)]
pub(crate) struct AdviceOf {
    plugin: String,
    contribution: String,
    context: Value,
    /// What the page set; null for those of the manifest.
    update: Value,
}

impl Session {
    pub(crate) fn plugin_generate(&self, wanted: Wanted) -> Result<String, String> {
        self.start(move |state, task| async move { generate(state, task, wanted).await })
    }

    pub(crate) fn plugin_advice(&self, of: AdviceOf) -> Result<Value, String> {
        declared(&self.state, &of.plugin, "host.ai")?;
        let plugin = self.state.plugins.find_plugin(&of.plugin)?.ok_or("The plugin is no longer installed")?;
        let contributions = json!(plugin.manifest.contributions);
        let parts = contributions.as_array().into_iter().flatten();
        let defaults =
            parts.filter(|part| part["id"] == json!(of.contribution)).map(|part| &part["ai"]["recommendations"]);
        let defaults = defaults.into_iter().find(|advice| !advice.is_null());
        ai_context::plugin_advice(json!({"defaults": defaults, "update": of.update, "context": of.context}))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use crate::ai_context::{fits_effort, plugin_advice, plugin_opening, plugin_prompt, plugin_talk};

    #[test]
    fn a_plugin_opens_a_chat_about_its_data() {
        let plugin = json!({"id": "a", "name": "A"});
        let wanted = json!({"title": " Queue ", "prompt": "Why? 为什么", "context": {"depth": 42}, "send": true});
        let opening = plugin_opening(json!({"plugin": plugin, "wanted": wanted})).unwrap();
        assert_eq!((&opening["context"]["title"], &opening["send"]), (&json!("Queue"), &json!(true)));
        for (field, bad) in
            [("title", json!("")), ("prompt", json!(1)), ("context", Value::Null), ("mode", json!("root"))]
        {
            let mut wanted = wanted.clone();
            wanted[field] = bad;
            assert!(plugin_opening(json!({"plugin": plugin, "wanted": wanted})).is_err(), "{field}");
        }

        let asked = json!({"config": {}, "pluginContext": opening["context"], "messages": [{"role": "user", "content": "before"}],
            "text": "now", "selections": null, "files": null, "instructions": "Be brief", "templates": null});
        let talk = plugin_talk(asked).unwrap();
        let talk = talk.messages().iter().map(|message| message.content.as_str()).collect::<String>();
        assert!(talk.contains(r#""depth": 42"#) && talk.contains("before") && talk.contains("now"), "{talk}");
    }

    #[test]
    fn advice_has_the_values_of_the_page_in_it() {
        let item =
            |label: &str| json!({"id": label, "label": label, "prompt": "Explain {{queue}} of {{connectionId}}"});
        let update = json!({"context": {"queue": "orders", "connectionId": "mine"}, "items": [item("Look at {{queue}}"), item("{{missing}}")]});
        let advice =
            plugin_advice(json!({"defaults": [item("Default")], "update": update, "context": {"connectionId": "c"}}))
                .unwrap();
        // A page cannot send the chat to another connection than its own.
        assert_eq!(
            advice["items"],
            json!([{"id": "Look at {{queue}}", "label": "Look at orders", "prompt": "Explain orders of c"}])
        );
        let advice = plugin_advice(
            json!({"defaults": [item("Default")], "update": null, "context": {"queue": "q", "connectionId": "c"}}),
        );
        assert_eq!(advice.unwrap()["items"][0]["prompt"], "Explain q of c");
    }

    #[test]
    fn a_page_chooses_among_the_known_tasks_and_efforts() {
        assert!(plugin_prompt(Some("rewrite".into())).unwrap().contains("rewritten text"));
        assert_eq!(plugin_prompt(Some("evil".into())).unwrap_err(), "Invalid AI task");
        let can = json!({"kind": "boolean"});
        assert_eq!(fits_effort(&can, &json!({"kind": "boolean", "value": true})), Ok(true));
        assert_eq!(fits_effort(&can, &json!({"kind": "integer", "value": 3})), Ok(false));
    }
}
