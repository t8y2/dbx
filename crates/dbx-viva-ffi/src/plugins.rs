//! The plugins: what is installed, what the repositories offer, and installing. Packages,
//! signatures and the store are of dbx-core, and the desktop client uses the same store.

use std::collections::HashMap;
use std::path::PathBuf;

use dbx_core::ai::plugin_tools::{PluginToolPreview, effective_ai_tool_plugin_ids, preview_plugin_tools};
use dbx_core::connection::AppState;
use dbx_core::models::connection::DatabaseType;
use dbx_core::plugins::{
    InstalledPlugin, InstalledPluginInfo, PluginInstallPolicy, PluginInstallProvenance, PluginMarketplace,
    PluginMarketplaceArtifact, PluginMarketplaceInstallRequest, PluginMarketplacePlugin, PluginMarketplaceVersion,
    PluginPackageInstaller, PluginRepository, PluginRepositoryCatalogResult, PluginRepositoryKind, PluginTrustStore,
    PluginTrustedKey,
};
use dbx_core::query::plugin_data::{PluginDataGrant, list_plugin_data_grants, set_plugin_data_grant};
use semver::Version;
use serde::{Deserialize, Serialize};

use crate::session::Session;
use crate::settings::Nothing;
use crate::tasks::Task;

const UNIVERSAL: &str = "universal";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Installed {
    #[serde(flatten)]
    info: InstalledPluginInfo,
    /// The assistant may use its tools.
    ai_tools: bool,
    /// The author made it for the assistant or for MCP clients.
    provides_tools: bool,
    /// The saved connections that need it.
    connections: Vec<String>,
}

/// A plugin of a repository: MarketplacePluginListing of pluginMarketplace.ts.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Listing {
    #[serde(flatten)]
    plugin: PluginMarketplacePlugin,
    repository: PluginRepository,
    homepage_of_repository: Option<String>,
    target: String,
    status: Status,
    /// Its package has a program for this computer, and not only pages.
    native: bool,
    installed: Option<String>,
    released: Option<String>,
    first_released: Option<String>,
    /// What of DBX it needs that this one does not have.
    requirement: Option<String>,
    change: Option<SourceChange>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Status {
    Install,
    Installed,
    Update,
    Unsupported,
    RequiresNewerDbx,
    Incompatible,
}

/// Where an installed plugin came from and where its update would: each pair is the old one
/// and the new one.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceChange {
    repository: (Option<String>, String),
    publisher: (Option<String>, String),
    signing_key: (Option<String>, String),
}

#[derive(Serialize)]
pub(crate) struct Offers {
    plugins: Vec<Listing>,
    /// Why a repository could not be read, by its name.
    problems: Vec<(String, String)>,
}

fn artifact<'a>(version: &'a PluginMarketplaceVersion, target: &str) -> Option<&'a PluginMarketplaceArtifact> {
    let of = |target: &str| version.artifacts.iter().find(|artifact| artifact.target == target);
    of(target).or_else(|| of(UNIVERSAL))
}

fn is_newer(offered: &str, installed: &str) -> bool {
    match (Version::parse(offered), Version::parse(installed)) {
        (Ok(offered), Ok(installed)) => offered.cmp_precedence(&installed).is_gt(),
        _ => offered > installed,
    }
}

fn source_change(
    was: &PluginInstallProvenance,
    repository: &PluginRepository,
    plugin: &PluginMarketplacePlugin,
    artifact: &PluginMarketplaceArtifact,
) -> Option<SourceChange> {
    let differs = |old: &Option<String>, new: &str| {
        old.as_deref().is_some_and(|old| !old.is_empty() && !new.is_empty() && old != new)
    };
    let changed = differs(&was.repository_id, &repository.id)
        || differs(&was.publisher, &plugin.publisher)
        || differs(&was.signing_key_id, &artifact.signing_key_id);
    changed.then(|| SourceChange {
        repository: (was.repository_id.clone(), repository.id.clone()),
        publisher: (was.publisher.clone(), plugin.publisher.clone()),
        signing_key: (was.signing_key_id.clone(), artifact.signing_key_id.clone()),
    })
}

fn listing(
    result: &PluginRepositoryCatalogResult,
    homepage: &Option<String>,
    mut plugin: PluginMarketplacePlugin,
    installed: Option<&InstalledPlugin>,
    locale: &str,
) -> Listing {
    let language = locale.split('-').next().unwrap_or_default();
    let localized = [locale, language].into_iter().find_map(|wanted| {
        plugin.localizations.iter().find(|(name, _)| name.replace('_', "-").eq_ignore_ascii_case(wanted))
    });
    if let Some((_, text)) = localized {
        let (name, description) = (text.name.clone(), text.description.clone());
        plugin.name = name.filter(|name| !name.trim().is_empty()).unwrap_or(plugin.name);
        plugin.description = description.filter(|text| !text.trim().is_empty()).unwrap_or(plugin.description);
    }
    let trusted = matches!(result.repository.kind, PluginRepositoryKind::Official | PluginRepositoryKind::Enterprise);
    plugin.verified &= trusted;

    let latest = plugin.versions.iter().find(|version| version.version == plugin.latest_version);
    let offered = latest.and_then(|version| artifact(version, &result.target));
    let status = match (offered, installed) {
        (None, _) => Status::Unsupported,
        (Some(_), None) => Status::Install,
        (Some(_), Some(installed)) if is_newer(&plugin.latest_version, &installed.manifest.version) => Status::Update,
        _ => Status::Installed,
    };
    let refused = latest
        .and_then(|version| version.compatibility.as_ref())
        .filter(|compatibility| !compatibility.compatible && matches!(status, Status::Install | Status::Update));
    let (status, requirement) = match refused {
        Some(refused) => (
            if refused.upgrade_required == Some(false) { Status::Incompatible } else { Status::RequiresNewerDbx },
            match refused.blocked_by.as_deref() {
                Some("hostApi") => refused.host_api.as_ref().map(|version| format!("Host API {version}")),
                _ => refused.dbx.clone(),
            },
        ),
        None => (status, None),
    };
    let change = offered.zip(installed.and_then(|installed| installed.provenance.as_ref()));
    Listing {
        native: offered.is_some_and(|artifact| artifact.target != UNIVERSAL),
        released: latest.and_then(|version| version.released_at.clone()),
        first_released: plugin.versions.iter().filter_map(|version| version.released_at.clone()).min(),
        change: change.and_then(|(artifact, was)| source_change(was, &result.repository, &plugin, artifact)),
        installed: installed.map(|installed| installed.manifest.version.clone()),
        homepage_of_repository: homepage.clone(),
        repository: result.repository.clone(),
        target: result.target.clone(),
        plugin,
        status,
        requirement,
    }
}

#[derive(Deserialize)]
pub(crate) struct Locale {
    locale: String,
}

#[derive(Deserialize)]
pub(crate) struct PluginId {
    pub(crate) id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Switched {
    id: String,
    enabled: bool,
}

#[derive(Deserialize)]
pub(crate) struct Grant {
    id: String,
    connection: String,
    granted: bool,
}

/// A package to install, from one of these places.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallRequest {
    #[serde(default)]
    offer: Option<PluginMarketplaceInstallRequest>,
    #[serde(default)]
    path: Option<PathBuf>,
    #[serde(default)]
    url: Option<String>,
    /// Only for a package that is no offer.
    #[serde(default)]
    allow_unsigned: bool,
}

#[derive(Serialize)]
#[serde(untagged)]
enum InstallNews {
    Loaded { downloaded: u64, total: Option<u64> },
    Done { id: String, name: String, version: String },
}

fn marketplace(state: &AppState) -> Result<PluginMarketplace, String> {
    let (root, version) = (state.plugins.root_dir().to_path_buf(), state.plugins.app_version().to_string());
    Ok(PluginMarketplace::new(root, version)?.with_lifecycle(state.plugins.lifecycle()))
}

fn installer(state: &AppState) -> Result<PluginPackageInstaller, String> {
    let (root, version) = (state.plugins.root_dir().to_path_buf(), state.plugins.app_version().to_string());
    Ok(PluginPackageInstaller::new(root, version)?.with_lifecycle(state.plugins.lifecycle()))
}

/// End what still runs of the version before. See `stop_replaced_plugin_runtime` of src-tauri.
async fn stop_replaced(state: &AppState, plugin: &InstalledPlugin) -> Result<(), String> {
    let id = &plugin.manifest.id;
    state.remove_plugin_connection_pools(id).await;
    for driver in &plugin.manifest.drivers {
        state.remove_external_driver_pools(driver.database_type.as_deref().unwrap_or(&driver.id)).await;
    }
    state.plugin_host.stop(id).await
}

/// The names of the saved connections of a plugin.
async fn connections(state: &AppState) -> Result<HashMap<String, Vec<String>>, String> {
    let mut named: HashMap<String, Vec<String>> = HashMap::new();
    for connection in state.storage.load_connections().await? {
        if let Some(plugin) = connection.plugin_id.filter(|_| connection.db_type == DatabaseType::Plugin) {
            named.entry(plugin).or_default().push(connection.name);
        }
    }
    Ok(named)
}

async fn install(state: &AppState, task: &Task, request: InstallRequest) -> Result<(), String> {
    let policy =
        if request.allow_unsigned { PluginInstallPolicy::LocalDevelopment } else { PluginInstallPolicy::LocalSigned };
    let result = if let Some(offer) = request.offer {
        marketplace(state)?.install(offer).await?
    } else if let Some(url) = request.url {
        let progress = |downloaded, total| task.report(&InstallNews::Loaded { downloaded, total });
        marketplace(state)?.install_url_package(&url, policy, progress).await?
    } else {
        installer(state)?.install_file(&request.path.unwrap_or_default(), policy)?
    };
    stop_replaced(state, &result.plugin).await?;
    let manifest = result.plugin.manifest;
    task.tell(&InstallNews::Done { id: manifest.id, name: manifest.name, version: manifest.version });
    Ok(())
}

impl Session {
    pub(crate) fn plugins(&self, _: Nothing) -> Result<Vec<Installed>, String> {
        self.run(|state| async move {
            let enabled = effective_ai_tool_plugin_ids(&state).await;
            let mut connections = connections(&state).await?;
            let installed = state.plugins.list_installed()?;
            Ok(installed
                .iter()
                .map(|plugin| Installed {
                    ai_tools: enabled.contains(&plugin.manifest.id),
                    provides_tools: plugin.manifest.provides_mcp_tools(),
                    connections: connections.remove(&plugin.manifest.id).unwrap_or_default(),
                    info: plugin.info(),
                })
                .collect())
        })
    }

    pub(crate) fn plugin_offers(&self, wanted: Locale) -> Result<Offers, String> {
        self.run(|state| async move {
            let results = marketplace(&state)?.fetch_catalogs().await;
            let installed = state.plugins.list_installed()?;
            let installed: HashMap<_, _> =
                installed.iter().map(|plugin| (plugin.manifest.id.as_str(), plugin)).collect();
            let mut offers = Offers { plugins: Vec::new(), problems: Vec::new() };
            for mut result in results {
                if let Some(error) = result.error.take() {
                    offers.problems.push((result.repository.name.clone(), error));
                }
                let Some(catalog) = result.catalog.take() else { continue };
                let homepage = catalog.repository.homepage;
                offers.plugins.extend(catalog.plugins.into_iter().map(|plugin| {
                    let installed = installed.get(plugin.id.as_str()).copied();
                    listing(&result, &homepage, plugin, installed, &wanted.locale)
                }));
            }
            Ok(offers)
        })
    }

    pub(crate) fn install_plugin(&self, request: InstallRequest) -> Result<String, String> {
        self.start(move |state, task| async move { install(&state, &task, request).await })
    }

    /// Go back to the version before. Returns the one it is then.
    pub(crate) fn roll_back_plugin(&self, plugin: PluginId) -> Result<String, String> {
        self.run(|state| async move {
            let result = installer(&state)?.rollback(&plugin.id)?;
            stop_replaced(&state, &result.plugin).await?;
            Ok(result.plugin.manifest.version)
        })
    }

    /// Remove a plugin and what the user allowed it. See `uninstall_plugin` of src-tauri.
    pub(crate) fn uninstall_plugin(&self, plugin: PluginId) -> Result<(), String> {
        self.run(|state| async move {
            let id = plugin.id;
            if let Some(used) = connections(&state).await?.remove(&id) {
                let used = used.join(", ");
                return Err(format!("Cannot uninstall plugin '{id}' while these connections still use it: {used}"));
            }
            if let Some(plugin) = state.plugins.find_plugin(&id)? {
                stop_replaced(&state, &plugin).await?;
            }
            state.plugin_host.uninstall_plugin(&id).await?;
            state.storage.forget_plugin_permissions(&id).await
        })
    }

    pub(crate) fn plugin_repositories(&self, _: Nothing) -> Result<Vec<PluginRepository>, String> {
        marketplace(&self.state)?.repositories().list()
    }

    pub(crate) fn save_plugin_repository(&self, repository: PluginRepository) -> Result<(), String> {
        marketplace(&self.state)?.repositories().save(repository).map(drop)
    }

    pub(crate) fn remove_plugin_repository(&self, repository: PluginId) -> Result<(), String> {
        marketplace(&self.state)?.repositories().remove(&repository.id).map(drop)
    }

    pub(crate) fn plugin_keys(&self, _: Nothing) -> Result<Vec<PluginTrustedKey>, String> {
        PluginTrustStore::list_base64_keys(self.state.plugins.root_dir())
    }

    pub(crate) fn save_plugin_key(&self, key: PluginKey) -> Result<(), String> {
        PluginTrustStore::save_base64_key(self.state.plugins.root_dir(), &key.key_id, &key.public_key)
    }

    pub(crate) fn remove_plugin_key(&self, key: PluginId) -> Result<(), String> {
        PluginTrustStore::remove_key(self.state.plugins.root_dir(), &key.id)
    }

    /// What the assistant would get of a plugin.
    pub(crate) fn plugin_tools(&self, plugin: PluginId) -> Result<PluginToolPreview, String> {
        self.run(|state| async move { preview_plugin_tools(&state, None, &plugin.id).await })
    }

    /// The connections whose data a plugin may read.
    pub(crate) fn plugin_grants(&self, plugin: PluginId) -> Result<Vec<PluginDataGrant>, String> {
        self.run(|state| async move { list_plugin_data_grants(&state, &plugin.id).await })
    }

    pub(crate) fn grant_plugin(&self, grant: Grant) -> Result<Vec<PluginDataGrant>, String> {
        self.run(
            |state| async move { set_plugin_data_grant(&state, &grant.id, &grant.connection, grant.granted).await },
        )
    }

    pub(crate) fn allow_plugin_tools(&self, switched: Switched) -> Result<(), String> {
        self.run(|state| async move {
            state.storage.set_ai_plugin_tool_plugin_enabled(&switched.id, switched.enabled).await.map(drop)
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginKey {
    key_id: String,
    public_key: String,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn offered(change: serde_json::Value) -> PluginMarketplacePlugin {
        let mut plugin = json!({
            "id": "a", "name": "A", "description": "English", "publisher": "me", "verified": true, "latestVersion": "1.10.0",
            "localizations": {"zh-CN": {"name": "甲", "description": " "}},
            "versions": [
                {"version": "1.10.0", "releasedAt": "2026-02-01", "artifacts": [
                    {"target": "universal", "url": "u", "sha256": "s", "signingKeyId": "k"},
                    {"target": "linux-x64", "url": "l", "sha256": "s", "signingKeyId": "k"}]},
                {"version": "1.9.0", "releasedAt": "2026-01-01"}],
        });
        plugin.as_object_mut().unwrap().extend(change.as_object().cloned().unwrap());
        serde_json::from_value(plugin).unwrap()
    }

    fn result(kind: &str, target: &str) -> PluginRepositoryCatalogResult {
        let repository = json!({"id": "r", "name": "R", "kind": kind});
        PluginRepositoryCatalogResult {
            repository: serde_json::from_value(repository).unwrap(),
            target: target.into(),
            catalog: None,
            error: None,
        }
    }

    fn installed(version: &str, provenance: Option<PluginInstallProvenance>) -> InstalledPlugin {
        let manifest = json!({"manifest_version": 1, "id": "a", "name": "A", "version": version});
        InstalledPlugin::new(serde_json::from_value(manifest).unwrap(), PathBuf::new(), "1.0.0")
            .with_provenance(provenance)
    }

    #[test]
    fn an_offer_says_what_can_be_done_with_it() {
        let official = result("official", "linux-x64");
        let new = listing(&official, &None, offered(json!({})), None, "zh-CN");
        assert_eq!((new.status, new.native, new.plugin.verified), (Status::Install, true, true));
        assert_eq!((new.plugin.name.as_str(), new.plugin.description.as_str()), ("甲", "English"));
        assert_eq!(new.first_released.as_deref(), Some("2026-01-01"));
        let status =
            |version: &str| listing(&official, &None, offered(json!({})), Some(&installed(version, None)), "en").status;
        assert_eq!(
            (status("1.9.0"), status("1.10.0"), status("2.0.0")),
            (Status::Update, Status::Installed, Status::Installed)
        );

        let custom = listing(&result("custom", "darwin-arm64"), &None, offered(json!({})), None, "en");
        assert_eq!((custom.native, custom.plugin.verified), (false, false));
        let gone = offered(json!({"versions": [{"version": "1.10.0"}]}));
        assert_eq!(listing(&official, &None, gone, None, "en").status, Status::Unsupported);
    }

    #[test]
    fn an_offer_for_another_dbx_is_refused_with_the_reason() {
        let refused = |compatibility: serde_json::Value| {
            let mut plugin = offered(json!({}));
            plugin.versions[0].compatibility = serde_json::from_value(compatibility).unwrap();
            let listing = listing(&result("official", "linux-x64"), &None, plugin, None, "en");
            (listing.status, listing.requirement)
        };
        let newer =
            refused(json!({"compatible": false, "dbx": ">=9.0.0", "blockedBy": "dbx", "upgradeRequired": true}));
        assert_eq!(newer, (Status::RequiresNewerDbx, Some(">=9.0.0".into())));
        let older =
            refused(json!({"compatible": false, "hostApi": "0", "blockedBy": "hostApi", "upgradeRequired": false}));
        assert_eq!(older, (Status::Incompatible, Some("Host API 0".into())));
    }

    #[test]
    fn an_update_from_elsewhere_is_told() {
        let was = |repository: &str, key: &str| {
            let provenance = json!({"repositoryId": repository, "publisher": "me", "signingKeyId": key});
            let plugin = installed("1.0.0", Some(serde_json::from_value(provenance).unwrap()));
            listing(&result("official", "linux-x64"), &None, offered(json!({})), Some(&plugin), "en").change
        };
        assert_eq!(was("r", "k"), None);
        assert_eq!(was("other", "k").unwrap().repository, (Some("other".into()), "r".into()));
        assert!(was("r", "other").is_some());
    }
}
