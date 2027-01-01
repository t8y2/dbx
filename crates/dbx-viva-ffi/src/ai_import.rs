//! Settings of AI providers from CC-SWITCH and Magpie, which the plugin "cc-switch" reads.
//! The application sees what there is to import, and no keys.

use std::collections::HashMap;
use std::env;
use std::path::PathBuf;

use dbx_core::ai::AiConfigItem;
use dbx_core::cc_switch::{
    CC_SWITCH_IMPORT_METHOD, CC_SWITCH_PLUGIN_CAPABILITY, CC_SWITCH_PLUGIN_ID, CcSwitchImportResult,
    CcSwitchImportSkipped, MAGPIE_IMPORT_METHOD,
};
use dbx_core::connection::AppState;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::ai_context;
use crate::session::Session;

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum Source {
    CcSwitch,
    Magpie,
}

#[derive(Deserialize)]
pub(crate) struct ImportSource {
    source: Source,
}

#[derive(Deserialize)]
pub(crate) struct Import {
    source: Source,
    /// The model each chosen entry begins with.
    chosen: HashMap<String, String>,
}

/// What `importable` of js/web-ai.ts says of an entry.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Draft {
    config: AiConfigItem,
    default_model: String,
    selectable: bool,
    models: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    id: String,
    name: String,
    provider: Value,
    endpoint: String,
    default_model: String,
    /// It is not there yet.
    selectable: bool,
    models: Vec<String>,
}

#[derive(Serialize)]
pub(crate) struct Importable {
    entries: Vec<Entry>,
    skipped: Vec<CcSwitchImportSkipped>,
}

/// Where the programs have their settings: cc_switch.rs of src-tauri.
fn places(source: Source) -> Result<(&'static str, Value), String> {
    let home = env::var_os("HOME").or_else(|| env::var_os("USERPROFILE")).map(PathBuf::from);
    let home = home.ok_or(match source {
        Source::CcSwitch => "ccSwitchHomeDirectoryFailed:",
        Source::Magpie => "magpieConfigDirectoryFailed:",
    })?;
    if source == Source::CcSwitch {
        let directory = home.join(".cc-switch");
        let files =
            json!({"databasePath": directory.join("cc-switch.db"), "settingsPath": directory.join("settings.json")});
        return Ok((CC_SWITCH_IMPORT_METHOD, files));
    }
    let configured = env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).filter(|path| path.is_absolute());
    let file = configured.unwrap_or_else(|| home.join(".config")).join("magpie").join("providers.json");
    Ok((MAGPIE_IMPORT_METHOD, json!({"configPath": file})))
}

async fn read(state: &AppState, source: Source) -> Result<(Vec<Draft>, Vec<CcSwitchImportSkipped>), String> {
    let (plugin, capability) = (CC_SWITCH_PLUGIN_ID, CC_SWITCH_PLUGIN_CAPABILITY);
    if state.plugins.find_capability_for_plugin(plugin, capability)?.is_none() {
        return Err("ccSwitchPluginNotInstalled".into());
    }
    let (method, files) = places(source)?;
    let found: CcSwitchImportResult =
        state.plugins.invoke_capability_for_plugin(plugin, capability, method, files).await?;
    let drafts = ai_context::importable(json!({
        "existing": state.storage.load_ai_configs().await?,
        "imported": found.configs,
        "source": if source == Source::Magpie { "Magpie" } else { "CC-SWITCH" },
    }))?;
    Ok((drafts, found.skipped))
}

impl Session {
    pub(crate) fn ai_importable(&self, request: ImportSource) -> Result<Importable, String> {
        self.run(|state| async move {
            let (drafts, skipped) = read(&state, request.source).await?;
            let entry = |draft: Draft| {
                let config = draft.config;
                Ok(Entry {
                    id: config.id,
                    name: config.name,
                    provider: serde_json::to_value(&config.config.provider).map_err(|error| error.to_string())?,
                    endpoint: config.config.endpoint,
                    default_model: draft.default_model,
                    selectable: draft.selectable,
                    models: draft.models,
                })
            };
            Ok(Importable { entries: drafts.into_iter().map(entry).collect::<Result<_, String>>()?, skipped })
        })
    }

    /// Store the chosen entries and return how many there were.
    pub(crate) fn import_ai(&self, mut request: Import) -> Result<usize, String> {
        self.run(|state| async move {
            let (drafts, _) = read(&state, request.source).await?;
            let mut first = state.storage.load_ai_configs().await?.is_empty();
            let mut stored = 0;
            for Draft { mut config, .. } in drafts.into_iter().filter(|draft| draft.selectable) {
                let Some(model) = request.chosen.remove(&config.id) else { continue };
                config.config.model = model;
                config.id = uuid::Uuid::new_v4().to_string();
                config.is_default = std::mem::take(&mut first);
                state.storage.save_ai_config_item(&config).await?;
                stored += 1;
            }
            Ok(stored)
        })
    }
}
