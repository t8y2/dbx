//! The settings the interface shares with the other DBX clients.

use dbx_core::persistence::storage::{AppAppearanceSettings, AppAppearanceSettingsPatch, Storage};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::Mutex;

use crate::session::Session;

/// A method without parameters takes an empty object.
#[derive(Deserialize)]
pub(crate) struct Nothing {}

/// The settings of the settings page that are not about appearance.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preferences {
    /// The settings the user changed, in any client, by their names in settingsStore.ts.
    editor: Map<String, Value>,
    history_retention: u32,
    mcp_history_retention: u32,
}

/// The settings to change; the others stay as they are stored.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreferencesPatch {
    #[serde(default)]
    editor: Map<String, Value>,
    #[serde(default)]
    history_retention: Option<u32>,
    #[serde(default)]
    mcp_history_retention: Option<u32>,
}

/// Two changes at once must not undo each other.
pub(crate) static EDITOR_SETTINGS: Mutex<()> = Mutex::const_new(());

pub(crate) async fn change_editor_settings(
    storage: &Storage,
    change: impl FnOnce(&mut Map<String, Value>),
) -> Result<(), String> {
    let _guard = EDITOR_SETTINGS.lock().await;
    let stored = storage.load_editor_settings().await?;
    let mut settings = stored.and_then(|settings| settings.as_object().cloned()).unwrap_or_else(first_settings);
    change(&mut settings);
    storage.save_editor_settings(&Value::Object(settings)).await
}

impl Session {
    pub(crate) fn appearance(&self) -> Result<AppAppearanceSettings, String> {
        self.run(|state| async move { state.storage.load_app_appearance_settings().await })
    }

    pub(crate) fn update_appearance(&self, patch: AppAppearanceSettingsPatch) -> Result<(), String> {
        self.run(move |state| async move { state.storage.update_app_appearance_settings(&patch).await })
    }

    pub(crate) fn preferences(&self) -> Result<Preferences, String> {
        self.run(|state| async move {
            let editor = state.storage.load_editor_settings().await?;
            Ok(Preferences {
                editor: editor.and_then(|settings| settings.as_object().cloned()).unwrap_or_default(),
                history_retention: state.storage.load_history_retention_limit().await?,
                mcp_history_retention: state.storage.load_mcp_history_retention_limit().await?,
            })
        })
    }

    pub(crate) fn update_preferences(&self, patch: PreferencesPatch) -> Result<(), String> {
        self.run(move |state| async move {
            if !patch.editor.is_empty() {
                change_editor_settings(&state.storage, |settings| settings.extend(patch.editor)).await?;
            }
            if let Some(limit) = patch.history_retention {
                dbx_core::history::validate_history_retention_limit(limit)?;
                state.storage.save_history_retention_limit(limit).await?;
            }
            if let Some(limit) = patch.mcp_history_retention {
                dbx_core::history::validate_history_retention_limit(limit)?;
                state.storage.save_mcp_history_retention_limit(limit).await?;
            }
            Ok(())
        })
    }
}

/// Settings before any were stored. The other clients change this one in settings that do
/// not have its version, as if an old DBX had stored them.
fn first_settings() -> Map<String, Value> {
    Map::from_iter([("sidebarBrowseObjectsOnDatabaseActivationMigrationVersion".into(), 1.into())])
}
