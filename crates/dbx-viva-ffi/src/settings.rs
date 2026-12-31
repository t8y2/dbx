//! The appearance settings the interface shares with the other DBX clients.

use dbx_core::persistence::storage::{AppAppearanceSettings, AppAppearanceSettingsPatch};
use serde::Deserialize;

use crate::session::Session;

/// A method without parameters takes an empty object.
#[derive(Deserialize)]
pub(crate) struct Nothing {}

impl Session {
    pub(crate) fn appearance(&self) -> Result<AppAppearanceSettings, String> {
        self.run(|state| async move { state.storage.load_app_appearance_settings().await })
    }

    pub(crate) fn update_appearance(&self, patch: AppAppearanceSettingsPatch) -> Result<(), String> {
        self.run(move |state| async move { state.storage.update_app_appearance_settings(&patch).await })
    }
}
