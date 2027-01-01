//! Snapshots of the connections, the saved SQL and the settings: uploaded to a service or
//! written to a file, and taken from there. Both happen only when the user asks for it.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use dbx_core::cloud_sync::{self, *};
use dbx_core::connection::AppState;
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::persistence::storage::Storage;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::connections::{forget, store};
use crate::session::{Session, dbx_version};
use crate::settings::EDITOR_SETTINGS;

/// Where a snapshot is. What is secret in it can be left out when it is saved.
#[derive(Clone, Deserialize)]
#[serde(tag = "kind", content = "at", rename_all = "lowercase")]
pub(crate) enum Place {
    WebDav(WebDavConfig),
    S3(S3Config),
    Snippet(SnippetSyncConfig),
    File(PathBuf),
}

/// The passwords of one action, when the user typed them instead of using saved ones.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Passphrases {
    /// For the credentials in the snapshot.
    secrets: Option<String>,
    /// For all of a snippet.
    snippet: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct At {
    place: Place,
    #[serde(default)]
    passphrases: Passphrases,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedSecrets {
    /// The password, the secret key or the token of the service is saved.
    access: bool,
    snippet_passphrase: bool,
    snippet_id: Option<String>,
    with_secrets: bool,
    secrets_passphrase: bool,
}

/// What to save and forget. Nothing changes what is not named.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SecretsChange {
    place: Place,
    #[serde(default)]
    access: Option<String>,
    #[serde(default)]
    forget_access: bool,
    #[serde(default)]
    snippet_passphrase: Option<String>,
    #[serde(default)]
    forget_snippet_passphrase: bool,
    #[serde(default)]
    with_secrets: Option<bool>,
    #[serde(default)]
    secrets_passphrase: Option<String>,
    #[serde(default)]
    forget_secrets_passphrase: bool,
}

#[derive(Deserialize)]
pub(crate) struct Upload {
    #[serde(flatten)]
    at: At,
    selection: SyncSelection,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Uploaded {
    bytes: u64,
    snippet_id: Option<String>,
}

/// What a snapshot has, and what taking it would do here.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Fetched {
    id: Uuid,
    bytes: u64,
    catalog: SyncSnapshotCatalog,
    effects: Effects,
}

/// By the field of the selection, what happens to each of its items.
type Effects = BTreeMap<&'static str, BTreeMap<String, Effect>>;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Effect {
    New,
    Replaced,
    Same,
}

/// The snapshot the user is looking at: what is applied is this, and not what the service
/// has by then.
pub(crate) struct Held {
    id: Uuid,
    snapshot: SyncSnapshot,
}

#[derive(Deserialize)]
pub(crate) struct Apply {
    id: Uuid,
    selection: SyncSelection,
    #[serde(default)]
    passphrases: Passphrases,
    /// Use the saved password for the credentials when none is given.
    #[serde(default)]
    saved: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Applied {
    /// The directory with the data as it was before.
    copy: PathBuf,
    secrets_present: bool,
    secrets_applied: bool,
}

#[derive(Deserialize)]
pub(crate) struct CopyName {
    name: String,
}

const COPIES: &str = "viva-sync-copies";
const KEPT_COPIES: usize = 5;

impl Session {
    pub(crate) fn sync_secrets(&self, at: At) -> Result<SavedSecrets, String> {
        self.run(|state| async move {
            let storage = &state.storage;
            let shared = webdav_sync_secrets_status(storage).await?;
            let mut saved = SavedSecrets {
                access: false,
                snippet_passphrase: false,
                snippet_id: None,
                with_secrets: shared.enabled,
                secrets_passphrase: shared.has_saved_passphrase,
            };
            match &at.place {
                Place::WebDav(config) => {
                    saved.access = webdav_saved_password_status(storage, config).await?.has_saved_password
                }
                Place::S3(config) => saved.access = s3_saved_secret_status(storage, config).await?.has_saved_secret,
                Place::Snippet(config) => {
                    saved.access = snippet_saved_token_status(storage, config).await?.has_saved_token;
                    saved.snippet_passphrase =
                        snippet_saved_passphrase_status(storage, config).await?.has_saved_passphrase;
                    let settings =
                        snippet_sync_settings_for_instance(storage, config.provider, config.instance_url.as_deref());
                    saved.snippet_id = settings.await?.snippet_id;
                }
                Place::File(_) => {}
            }
            Ok(saved)
        })
    }

    pub(crate) fn change_sync_secrets(&self, change: SecretsChange) -> Result<(), String> {
        self.run(|state| async move {
            let storage = &state.storage;
            if let Some(access) = &change.access {
                match &change.place {
                    Place::WebDav(config) => save_webdav_password(storage, config, access).await?,
                    Place::S3(config) => save_s3_secret(storage, config, access).await?,
                    Place::Snippet(config) => save_snippet_token(storage, config, access).await?,
                    Place::File(_) => {}
                }
            } else if change.forget_access {
                match &change.place {
                    Place::WebDav(config) => forget_webdav_password(storage, config).await?,
                    Place::S3(config) => forget_s3_secret(storage, config).await?,
                    Place::Snippet(config) => forget_snippet_token(storage, config).await?,
                    Place::File(_) => {}
                }
            }
            if let Place::Snippet(config) = &change.place {
                if let Some(passphrase) = &change.snippet_passphrase {
                    save_snippet_passphrase(storage, config, passphrase).await?;
                } else if change.forget_snippet_passphrase {
                    forget_snippet_passphrase(storage, config).await?;
                }
                let (id, instance) = (config.snippet_id.as_deref(), config.instance_url.as_deref());
                save_snippet_sync_id_for_instance(storage, config.provider, instance, id).await?;
            }
            if let Some(enabled) = change.with_secrets {
                save_webdav_sync_secrets_preference(storage, enabled, change.secrets_passphrase.as_deref()).await?;
            }
            if change.forget_secrets_passphrase {
                forget_webdav_sync_secrets_passphrase(storage).await?;
            }
            Ok(())
        })
    }

    pub(crate) fn test_sync(&self, at: At) -> Result<(), String> {
        self.run(|state| async move {
            match with_access(&state.storage, at.place).await? {
                Place::WebDav(config) => WebDavClient::new(config).test().await,
                Place::S3(config) => S3Client::new(config)?.test().await,
                Place::Snippet(config) => SnippetSyncClient::new(config)?.test().await,
                Place::File(_) => Ok(()),
            }
        })
    }

    pub(crate) fn local_catalog(&self) -> Result<SyncSnapshotCatalog, String> {
        self.run(|state| async move {
            let editor = state.storage.load_editor_settings().await?;
            describe_local_sync_state(&state.storage, editor, Some(&state.plugins)).await
        })
    }

    pub(crate) fn upload_snapshot(&self, upload: Upload) -> Result<Uploaded, String> {
        self.run(|state| async move {
            let storage = &state.storage;
            let At { place, passphrases } = upload.at;
            let with_secrets = upload.selection.include_secrets;
            let typed = passphrases.secrets.as_deref().filter(|_| with_secrets);
            let secrets = match &place {
                Place::WebDav(_) | Place::S3(_) if with_secrets => resolve_file_sync_passphrase(storage, typed).await?,
                _ => typed.map(str::to_string),
            };
            let editor = storage.load_editor_settings().await?;
            let options = SyncExportOptions {
                include_secrets: with_secrets,
                sync_passphrase: secrets.as_deref(),
                include_ai_secrets: with_secrets,
                include_tunnel_secrets: with_secrets,
                include_plugin_secrets: with_secrets,
            };
            let (selection, plugins) = (Some(&upload.selection), Some(&state.plugins));
            let snapshot =
                build_sync_snapshot_with_selection(storage, dbx_version(), editor, options, selection, plugins).await?;
            match with_access(storage, place).await? {
                Place::WebDav(config) => {
                    let sent = WebDavClient::new(config).put_snapshot(&snapshot).await?;
                    Ok(Uploaded { bytes: sent.bytes as u64, snippet_id: None })
                }
                Place::S3(config) => {
                    let sent = S3Client::new(config)?.put_snapshot(&snapshot).await?;
                    Ok(Uploaded { bytes: sent.bytes as u64, snippet_id: None })
                }
                Place::Snippet(config) => {
                    let whole = resolve_snippet_passphrase(storage, &config, passphrases.snippet.as_deref()).await?;
                    let (provider, instance) = (config.provider, config.instance_url.clone());
                    let sent = SnippetSyncClient::new(config)?
                        .put_snapshot_guarded(&snapshot, whole.as_deref(), secrets.as_deref(), None, false)
                        .await?;
                    let id = Some(sent.snippet_id.as_str());
                    save_snippet_sync_id_for_instance(storage, provider, instance.as_deref(), id).await?;
                    Ok(Uploaded { bytes: sent.bytes as u64, snippet_id: Some(sent.snippet_id) })
                }
                Place::File(path) => {
                    let bytes = in_background(move || write_local_backup(&path, &snapshot)).await?;
                    Ok(Uploaded { bytes, snippet_id: None })
                }
            }
        })
    }

    /// Read a snapshot and say what it would change. Nothing is changed yet.
    pub(crate) fn fetch_snapshot(&self, at: At) -> Result<Fetched, String> {
        let (fetched, held) = self.run(|state| async move {
            let storage = &state.storage;
            let At { place, passphrases } = at;
            let typed = passphrases.secrets.as_deref();
            let (snapshot, bytes, secrets) = match with_access(storage, place).await? {
                Place::WebDav(config) => {
                    let (snapshot, read) = WebDavClient::new(config).get_snapshot().await?;
                    (snapshot, read.bytes as u64, resolve_file_sync_passphrase(storage, typed).await?)
                }
                Place::S3(config) => {
                    let (snapshot, read) = S3Client::new(config)?.get_snapshot().await?;
                    (snapshot, read.bytes as u64, resolve_file_sync_passphrase(storage, typed).await?)
                }
                Place::Snippet(config) => {
                    let whole = resolve_snippet_passphrase(storage, &config, passphrases.snippet.as_deref()).await?;
                    let (snapshot, read) = SnippetSyncClient::new(config)?.get_snapshot(whole.as_deref()).await?;
                    (snapshot, read.bytes as u64, passphrases.secrets)
                }
                Place::File(path) => {
                    let size = std::fs::metadata(&path).map_err(|error| error.to_string())?.len();
                    (in_background(move || read_local_backup(&path)).await?, size, passphrases.secrets)
                }
            };
            let secrets = secrets.filter(|_| snapshot.encrypted_secrets.is_some());
            let catalog = cloud_sync::describe_sync_snapshot(&snapshot, secrets.as_deref())?;
            let effects = effects(&state, &snapshot, &catalog).await?;
            let id = Uuid::new_v4();
            Ok((Fetched { id, bytes, catalog, effects }, Held { id, snapshot }))
        })?;
        *self.held.lock().unwrap() = Some(held);
        Ok(fetched)
    }

    /// Take what is selected from the snapshot that was fetched, after a copy of the data as
    /// it is now was made. Without a copy nothing is changed.
    pub(crate) fn apply_snapshot(&self, apply: Apply) -> Result<Applied, String> {
        let snapshot = match &*self.held.lock().unwrap() {
            Some(held) if held.id == apply.id => held.snapshot.clone(),
            _ => return Err("The snapshot is no longer at hand. Download it again.".to_string()),
        };
        let applied = self.run(|state| async move {
            let storage = &state.storage;
            let restore_secrets = apply.selection.include_secrets;
            let secrets = match apply.passphrases.secrets.filter(|_| restore_secrets) {
                None if apply.saved && restore_secrets => resolve_file_sync_passphrase(storage, None).await?,
                typed => typed,
            };
            let _guard = EDITOR_SETTINGS.lock().await;
            let copy = keep_copy(&state).await?;
            let options = ApplySnapshotOptions { secrets_passphrase: secrets.as_deref(), restore_secrets };
            let (selection, plugins) = (Some(&apply.selection), Some(&state.plugins));
            let before = storage.load_connections().await?;
            let done = apply_sync_snapshot_with_selection(storage, &snapshot, options, selection, plugins).await?;
            store(&state, &changed(&before, storage.load_connections().await?)).await?;
            forget_old_copies(&storage.data_dir().join(COPIES));
            Ok(Applied { copy, secrets_present: done.encrypted_secrets_present, secrets_applied: done.secrets_applied })
        })?;
        *self.held.lock().unwrap() = None;
        Ok(applied)
    }

    /// The names of the copies, which are when they were made, from the last one on.
    pub(crate) fn sync_copies(&self) -> Result<Vec<String>, String> {
        Ok(copies_in(&self.state.storage.data_dir().join(COPIES)))
    }

    /// Put all data of a copy in the place of what is here now, of which another copy is made.
    pub(crate) fn restore_copy(&self, copy: CopyName) -> Result<PathBuf, String> {
        self.run(|state| async move {
            let storage = &state.storage;
            let copies = storage.data_dir().join(COPIES);
            if !copies_in(&copies).contains(&copy.name) {
                return Err(format!("There is no copy {}", copy.name));
            }
            let chosen = copies.join(&copy.name);
            let _guard = EDITOR_SETTINGS.lock().await;
            let kept = keep_copy(&state).await?;
            let before = storage.load_connections().await?;
            storage.restore_from(&chosen.join("dbx.db")).await?;
            for plugin in std::fs::read_dir(chosen.join("plugins")).into_iter().flatten().flatten() {
                let id = plugin.file_name().to_string_lossy().into_owned();
                let to = state.plugins.plugin_data_dir(&id).join("ui-storage.json");
                std::fs::copy(plugin.path().join("ui-storage.json"), to).map_err(|error| error.to_string())?;
            }
            let now = storage.load_connections().await?;
            for gone in before.iter().filter(|config| now.iter().all(|one| one.id != config.id)) {
                forget(&state, &gone.id).await?;
            }
            store(&state, &changed(&before, now)).await?;
            forget_old_copies(&copies);
            Ok(kept)
        })
    }
}

/// The place with its saved password, key or token where the user typed none.
async fn with_access(storage: &Storage, mut place: Place) -> Result<Place, String> {
    match &mut place {
        Place::WebDav(config) => resolve_webdav_password(storage, config).await?,
        Place::S3(config) => resolve_s3_secret(storage, config).await?,
        Place::Snippet(config) => resolve_snippet_token(storage, config).await?,
        Place::File(_) => {}
    }
    Ok(place)
}

async fn in_background<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string())?
}

async fn effects(state: &AppState, snapshot: &SyncSnapshot, catalog: &SyncSnapshotCatalog) -> Result<Effects, String> {
    let storage = &state.storage;
    let editor = storage.load_editor_settings().await?;
    let options = SyncExportOptions::default();
    let here = build_sync_snapshot_with_selection(storage, dbx_version(), editor.clone(), options, None, None).await?;
    let owned = describe_local_sync_state(storage, editor, Some(&state.plugins)).await?;
    let mut all = Effects::new();
    let id = |item: &Value| item.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
    all.insert("connections", compared(&snapshot.connections, &here.connections, id)?);
    let (theirs, ours) = (snapshot.tunnel_profiles.as_deref(), here.tunnel_profiles.as_deref());
    all.insert("tunnelProfiles", compared(theirs.unwrap_or_default(), ours.unwrap_or_default(), id)?);
    all.insert("savedSqlFolders", compared(&snapshot.saved_sql.folders, &here.saved_sql.folders, id)?);
    all.insert("savedSqlFiles", compared(&snapshot.saved_sql.files, &here.saved_sql.files, id)?);
    let fields = |settings: &Value| settings.as_object().cloned().unwrap_or_default();
    let desktop = |settings| serde_json::to_value(settings).map_err(|error| error.to_string());
    let (theirs, ours) = (desktop(&snapshot.desktop_settings)?, desktop(&here.desktop_settings)?);
    all.insert("desktopSettings", compared_fields(&catalog.desktop_settings, &fields(&theirs), &fields(&ours)));
    let (theirs, ours) = (snapshot.editor_settings.clone(), here.editor_settings.clone());
    let (theirs, ours) = (theirs.unwrap_or_default(), ours.unwrap_or_default());
    all.insert("editorSettings", compared_fields(&catalog.editor_settings, &fields(&theirs), &fields(&ours)));
    // What is encrypted is not compared. It takes the place of what has the same name.
    all.insert("connectionSecrets", covering(catalog.connection_secrets.iter().cloned(), owned.connection_secrets));
    all.insert("tunnelSecrets", covering(catalog.tunnel_secrets.iter().cloned(), owned.tunnel_secrets));
    let ids = |items: &[SyncCatalogItem]| items.iter().map(|item| item.id.clone()).collect::<Vec<_>>();
    all.insert("aiConfigs", covering(ids(&catalog.ai_configs), ids(&owned.ai_configs)));
    let keys = |items: &[PluginUiStorageItemRef]| {
        items.iter().map(|item| format!("{}/{}", item.plugin_id, item.key)).collect::<Vec<_>>()
    };
    all.insert("pluginUiStorage", covering(keys(&catalog.plugin_ui_storage), keys(&owned.plugin_ui_storage)));
    let one = |same: bool| BTreeMap::from([(String::new(), if same { Effect::Same } else { Effect::Replaced })]);
    all.insert("sidebarLayout", one(snapshot.sidebar_layout == here.sidebar_layout));
    all.insert("pinnedTreeNodeIds", one(snapshot.pinned_tree_node_ids == here.pinned_tree_node_ids));
    Ok(all)
}

/// When something was changed is no change of it.
const TIMES: [&str; 4] = ["created_at", "updated_at", "createdAt", "updatedAt"];

fn compared<T: Serialize>(
    theirs: &[T],
    ours: &[T],
    id: impl Fn(&Value) -> String,
) -> Result<BTreeMap<String, Effect>, String> {
    let values = |items: &[T]| -> Result<Vec<(String, Value)>, String> {
        let read = |item| {
            let mut value = serde_json::to_value(item).map_err(|error| error.to_string())?;
            if let Some(fields) = value.as_object_mut() {
                fields.retain(|name, _| !TIMES.contains(&name.as_str()));
            }
            Ok((id(&value), value))
        };
        items.iter().map(read).collect()
    };
    let here: HashMap<_, _> = values(ours)?.into_iter().collect();
    let effect = |id: &String, value: &Value| match here.get(id) {
        None => Effect::New,
        Some(own) if own == value => Effect::Same,
        Some(_) => Effect::Replaced,
    };
    Ok(values(theirs)?.into_iter().map(|(id, value)| (id.clone(), effect(&id, &value))).collect())
}

fn compared_fields(
    offered: &[SyncCatalogItem],
    theirs: &Map<String, Value>,
    ours: &Map<String, Value>,
) -> BTreeMap<String, Effect> {
    let effect = |name: &String| if theirs.get(name) == ours.get(name) { Effect::Same } else { Effect::Replaced };
    offered.iter().map(|item| (item.id.clone(), effect(&item.id))).collect()
}

fn covering(theirs: impl IntoIterator<Item = String>, ours: Vec<String>) -> BTreeMap<String, Effect> {
    let ours: HashSet<_> = ours.into_iter().collect();
    let effect = |id: &String| if ours.contains(id) { Effect::Replaced } else { Effect::New };
    theirs.into_iter().map(|id| (id.clone(), effect(&id))).collect()
}

/// The connections that are not as they were.
fn changed(before: &[ConnectionConfig], now: Vec<ConnectionConfig>) -> Vec<ConnectionConfig> {
    let fields = |config: &ConnectionConfig| serde_json::to_value(config).ok();
    let same =
        |config: &ConnectionConfig| before.iter().any(|one| one.id == config.id && fields(one) == fields(config));
    now.into_iter().filter(|config| !same(config)).collect()
}

/// Copy the database of DBX and the settings of the plugins. The saved passwords in a
/// copy stay encrypted with the key of this computer.
async fn keep_copy(state: &AppState) -> Result<PathBuf, String> {
    let copies = state.storage.data_dir().join(COPIES);
    let copy = copies.join(chrono::Local::now().format("%Y-%m-%d_%H-%M-%S%.3f").to_string());
    let failed = |error: String| format!("Cannot keep a copy of the local data, so nothing was changed: {error}");
    make_private(&copy).map_err(|error| failed(error.to_string()))?;
    state.storage.copy_to(&copy.join("dbx.db")).await.map_err(failed)?;
    for plugin in state.plugins.list_installed().map_err(failed)? {
        let settings = state.plugins.plugin_data_dir(&plugin.manifest.id).join("ui-storage.json");
        if settings.is_file() {
            let to = copy.join("plugins").join(&plugin.manifest.id);
            let copied = make_private(&to).and_then(|()| std::fs::copy(&settings, to.join("ui-storage.json")));
            copied.map_err(|error| failed(error.to_string()))?;
        }
    }
    Ok(copy)
}

fn make_private(directory: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(directory)
}

fn copies_in(directory: &Path) -> Vec<String> {
    let entries = std::fs::read_dir(directory).into_iter().flatten().flatten();
    let mut names: Vec<_> = entries
        .filter(|entry| entry.path().is_dir())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names.reverse();
    names
}

fn forget_old_copies(directory: &Path) {
    for old in copies_in(directory).iter().skip(KEPT_COPIES) {
        let _ = std::fs::remove_dir_all(directory.join(old));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn what_a_snapshot_does_to_each_item() {
        let id = |item: &Value| item["id"].as_str().unwrap().to_string();
        let ours = [json!({"id": "a", "name": "A", "updatedAt": 1}), json!({"id": "b", "name": "B"})];
        let theirs = [
            json!({"id": "a", "name": "A", "updatedAt": 2}),
            json!({"id": "b", "name": "C"}),
            json!({"id": "c", "name": "C"}),
        ];
        let effects = compared(&theirs, &ours, id).unwrap();
        assert_eq!(effects["a"], Effect::Same);
        assert_eq!(effects["b"], Effect::Replaced);
        assert_eq!(effects["c"], Effect::New);
    }

    #[test]
    fn only_the_last_copies_are_kept() {
        let copies = std::env::temp_dir().join(format!("dbx-viva-copies-{}", Uuid::new_v4()));
        for day in 1..=7 {
            make_private(&copies.join(format!("2027-01-0{day}"))).unwrap();
        }
        forget_old_copies(&copies);
        assert!(!copies.join("2027-01-02").exists());
        assert!(copies.join("2027-01-03").exists());
        std::fs::remove_dir_all(copies).unwrap();
    }
}
