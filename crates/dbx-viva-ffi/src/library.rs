//! The saved queries, in the storage the other DBX clients share.

use dbx_core::saved_sql::{SavedSqlFile, SavedSqlFolder, SavedSqlLibrary};
use serde::Deserialize;

use crate::session::Session;

/// Folders and files to store. Those with a known ID replace what is stored; a file whose
/// `sqlLoaded` is false keeps its SQL.
#[derive(Deserialize)]
pub(crate) struct LibraryChange {
    #[serde(default)]
    folders: Vec<SavedSqlFolder>,
    #[serde(default)]
    files: Vec<SavedSqlFile>,
}

#[derive(Deserialize)]
pub(crate) struct Removal {
    id: String,
}

impl Session {
    pub(crate) fn library(&self) -> Result<SavedSqlLibrary, String> {
        self.run(|state| async move { state.storage.load_saved_sql_library().await })
    }

    pub(crate) fn save_library(&self, change: LibraryChange) -> Result<(), String> {
        self.run(move |state| async move {
            for folder in &change.folders {
                state.storage.save_saved_sql_folder(folder).await?;
            }
            for file in &change.files {
                state.storage.save_saved_sql_file(file).await?;
            }
            Ok(())
        })
    }

    pub(crate) fn delete_saved_file(&self, removal: Removal) -> Result<(), String> {
        self.run(move |state| async move { state.storage.delete_saved_sql_file(&removal.id).await })
    }

    /// Delete a folder with what is in it.
    pub(crate) fn delete_saved_folder(&self, removal: Removal) -> Result<(), String> {
        self.run(move |state| async move { state.storage.delete_saved_sql_folder(&removal.id).await })
    }
}
