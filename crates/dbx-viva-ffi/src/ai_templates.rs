//! What the user wants the assistant to keep to in some situation, by name.

use dbx_core::prompt_template::PromptTemplate;
use serde::Deserialize;

use crate::session::Session;
use crate::settings::Nothing;

/// A template as the user wrote it. Without an ID it is new.
#[derive(Deserialize)]
pub(crate) struct Written {
    #[serde(default)]
    id: String,
    name: String,
    content: String,
}

#[derive(Deserialize)]
pub(crate) struct TemplateId {
    id: String,
}

impl Session {
    pub(crate) fn ai_templates(&self, _: Nothing) -> Result<Vec<PromptTemplate>, String> {
        self.run(|state| async move { state.storage.load_prompt_templates().await })
    }

    pub(crate) fn save_ai_template(&self, written: Written) -> Result<PromptTemplate, String> {
        self.run(|state| async move {
            let id = if written.id.is_empty() { uuid::Uuid::new_v4().to_string() } else { written.id };
            state.storage.save_prompt_template(&id, &written.name, &written.content).await
        })
    }

    pub(crate) fn delete_ai_template(&self, template: TemplateId) -> Result<(), String> {
        self.run(|state| async move { state.storage.delete_prompt_template(&template.id).await })
    }
}
