//! The chats with the assistant, in the store that the desktop client uses too.

use chrono::{SecondsFormat, Utc};
use dbx_core::ai::AiConversation;
use dbx_core::connection::AppState;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ai_context;
use crate::session::Session;

/// A chat in the list, without what was said.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatEntry {
    id: String,
    title: String,
    connection_id: String,
    connection_name: String,
    pinned: bool,
    updated_at: String,
}

#[derive(Deserialize)]
pub(crate) struct ChatSearch {
    query: String,
}

#[derive(Deserialize)]
pub(crate) struct ChatId {
    id: String,
}

#[derive(Deserialize)]
pub(crate) struct ChatTitle {
    id: String,
    title: String,
}

#[derive(Deserialize)]
pub(crate) struct ChatPin {
    id: String,
    pinned: bool,
}

/// The time as JavaScript writes it, as the store orders the chats by this text.
fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// The chats with text in them, where the web client looks for it: aiConversationSearch.ts.
/// One that belongs to a plugin needs the plugin and is left out.
fn matching(chats: Vec<AiConversation>, query: &str) -> Vec<ChatEntry> {
    let query = query.trim().to_lowercase();
    let has = |text: &str| text.to_lowercase().contains(&query);
    chats
        .into_iter()
        .filter(|chat| chat.plugin_context.is_none())
        .filter(|chat| {
            has(&chat.title)
                || has(&chat.connection_name)
                || has(&chat.database)
                || chat.messages.iter().any(|message| has(&message.content))
        })
        .map(|chat| ChatEntry {
            id: chat.id,
            title: chat.title,
            connection_id: chat.connection_id,
            connection_name: chat.connection_name,
            pinned: chat.pinned,
            updated_at: chat.updated_at,
        })
        .collect()
}

async fn stored(state: &AppState, id: &str) -> Result<AiConversation, String> {
    let chats = state.storage.load_ai_conversations().await?;
    chats.into_iter().find(|chat| chat.id == id).ok_or_else(|| "The conversation was deleted".into())
}

impl Session {
    pub(crate) fn ai_chats(&self, search: ChatSearch) -> Result<Vec<ChatEntry>, String> {
        self.run(|state| async move { Ok(matching(state.storage.load_ai_conversations().await?, &search.query)) })
    }

    pub(crate) fn ai_chat(&self, chat: ChatId) -> Result<AiConversation, String> {
        self.run(|state| async move { stored(&state, &chat.id).await })
    }

    /// Store a chat as it is now. Whether it is pinned stays as it was.
    pub(crate) fn save_ai_chat(&self, mut chat: AiConversation) -> Result<(), String> {
        self.run(|state| async move {
            chat.updated_at = now();
            state.storage.save_ai_conversation(&chat).await
        })
    }

    pub(crate) fn rename_ai_chat(&self, change: ChatTitle) -> Result<(), String> {
        self.run(|state| async move {
            let mut chat = stored(&state, &change.id).await?;
            chat.title = change.title;
            chat.updated_at = now();
            state.storage.save_ai_conversation(&chat).await
        })
    }

    pub(crate) fn pin_ai_chat(&self, change: ChatPin) -> Result<bool, String> {
        self.run(|state| async move {
            let since = change.pinned.then(now);
            state.storage.save_ai_conversation_pin(&change.id, change.pinned, since).await
        })
    }

    pub(crate) fn delete_ai_chat(&self, chat: ChatId) -> Result<(), String> {
        self.run(|state| async move { state.storage.delete_ai_conversation(&chat.id).await })
    }

    /// A chat, or one reply, as a document: what `exportChat` in js/web-ai.ts makes of it.
    pub(crate) fn export_ai_chat(&self, chat: Value) -> Result<Value, String> {
        ai_context::exported(chat)
    }
}

#[cfg(test)]
mod tests {
    use dbx_core::ai::AiConversation;
    use serde_json::json;

    use super::matching;

    fn chat(id: &str, title: &str, said: &str) -> AiConversation {
        serde_json::from_value(json!({
            "id": id, "title": title, "connectionName": "Shop", "database": "orders", "createdAt": "", "updatedAt": "",
            "messages": [{"role": "user", "content": said}],
        }))
        .unwrap()
    }

    #[test]
    fn a_search_looks_at_what_was_said() {
        let found = |query: &str| {
            let chats = vec![chat("a", "First", "how many Pilgrims"), chat("b", "Second", "nothing")];
            matching(chats, query).into_iter().map(|chat| chat.id).collect::<Vec<_>>()
        };
        assert_eq!(found(" pilgrims "), ["a"]);
        assert_eq!(found("SECOND"), ["b"]);
        assert_eq!(found("shop"), ["a", "b"]);
        assert_eq!(found(""), ["a", "b"]);
        assert!(found("missing").is_empty());
    }

    #[test]
    fn a_chat_of_a_plugin_is_left_out() {
        let mut plugin = chat("a", "First", "hello");
        plugin.plugin_context = Some(json!({"pluginId": "x"}));
        assert!(matching(vec![plugin], "").is_empty());
    }
}
