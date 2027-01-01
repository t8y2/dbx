//! The bookmarks of saved queries and SQL files, which stay when their tabs close.

use serde::Deserialize;
use serde_json::Value;

use crate::session::Session;

#[derive(Deserialize)]
pub(crate) struct Document {
    /// "saved:<id>" or "file:<path>".
    key: String,
}

#[derive(Deserialize)]
pub(crate) struct Marks {
    key: String,
    bookmarks: Value,
}

impl Session {
    pub(crate) fn load_bookmarks(&self, request: Document) -> Result<Option<Value>, String> {
        self.run(move |state| async move { state.storage.load_sql_document_bookmarks(&request.key).await })
    }

    /// An older record than the one that is there is not written.
    pub(crate) fn save_bookmarks(&self, request: Marks) -> Result<Value, String> {
        self.run(move |state| async move {
            state.storage.save_sql_document_bookmarks(&request.key, &request.bookmarks).await?;
            Ok(Value::Null)
        })
    }
}
