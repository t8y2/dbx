//! Saved connections, as the web server's `/connection` routes keep them. A draft from
//! the interface has the fields its form edits, by their stored names; everything else a
//! connection has stays as it was saved.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use dbx_core::connection::{
    AppState, connection_configs_pool_equivalent, connection_configs_session_credentials_compatible,
};
use dbx_core::database_manifest::{DatabaseCapability, DatabaseManifestEntry, entries};
use dbx_core::models::connection::{ConnectionConfig, ConnectionTestResult, DatabaseType, TransportLayerConfig};
use dbx_core::nacos::config::take_transient_passwords;
use dbx_core::query::mysql_data_charset_policy;
use dbx_core::runtime_config::TEST_PROBE_ID_PREFIX;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::sync::RwLockWriteGuard;
use uuid::Uuid;

use crate::session::{Session, Target, configured};
use crate::settings::EDITOR_SETTINGS;
use crate::timeouts::TIMEOUTS;
use crate::tree::has_trait;

/// Session credentials are kept per login on the web. A desktop has one user, whom the
/// core names with an empty owner.
pub(crate) const OWNER: &str = "";

#[derive(Deserialize)]
pub(crate) struct ConnectionId {
    id: String,
}

#[derive(Deserialize)]
pub(crate) struct DefaultDatabase {
    id: String,
    database: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct DefaultSchema {
    id: String,
    schema: Option<String>,
}

/// Which databases and schemas of a connection are shown. None shows the usual ones.
#[derive(Deserialize)]
pub(crate) struct VisibleObjects {
    id: String,
    databases: Option<Vec<String>>,
    patterns: Option<Vec<String>>,
    schemas: Option<HashMap<String, Vec<String>>>,
}

/// What a list of connections shows. It has no secrets.
#[derive(Serialize)]
pub(crate) struct ConnectionSummary {
    pub(crate) id: String,
    name: String,
    db_type: DatabaseType,
    driver_profile: Option<String>,
    driver_label: Option<String>,
    plugin_id: Option<String>,
    plugin_connection_provider: Option<String>,
    plugin_connection_type: Option<String>,
    default_schema: Option<String>,
    host: String,
    port: u16,
    database: Option<String>,
    color: Option<String>,
    note: String,
    username: String,
    read_only: bool,
    /// Its text is decoded from another character set, which cannot be written back.
    decoded: bool,
    is_production: bool,
    production_databases: String,
    production_badge_scope: Option<String>,
    /// How the keys of a Redis connection are shown, as JSON.
    redis: Option<String>,
    /// What only a connection to Consul has, as JSON.
    consul: Option<String>,
    /// What only a connection to Nacos has, as JSON.
    nacos: Option<String>,
    /// What kind of message queue it is, as JSON.
    mq: Option<String>,
    /// Which databases and schemas are shown, in one word that changes when they do.
    shown: String,
    /// The users of the server are not in the tree.
    hides_users: bool,
    hides_links: bool,
    /// All tables of a database are listed at once, and not a page of them.
    loads_all: bool,
    /// What is written over its results, as JSON.
    watermark: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct ConnectionDraft {
    config: Map<String, Value>,
    /// The time limits that follow the global ones, or none to leave that as it is.
    #[serde(default)]
    follows: Option<Vec<String>>,
    /// The global time limits the user changed along with the connection.
    #[serde(default)]
    globals: BTreeMap<String, u64>,
}

/// A saved connection for its form.
#[derive(Serialize)]
pub(crate) struct SavedDraft {
    /// None for a new connection.
    config: Option<ConnectionConfig>,
    follows: Vec<&'static str>,
    globals: BTreeMap<&'static str, u64>,
    /// The database types whose tables are read page by page, which can all be read at once.
    paged: Vec<&'static DatabaseType>,
    /// The database types that have documentation notes, which a file keeps.
    documented: Vec<&'static DatabaseType>,
}

/// Those with schemas, as the dialog of the web client has it.
fn documented_types() -> Vec<&'static DatabaseType> {
    let schema_aware = |kind: &&DatabaseType| {
        let name = serde_json::to_value(kind).unwrap_or_default();
        has_trait(name.as_str().unwrap_or_default(), "schemaAware")
    };
    entries().iter().map(|entry| &entry.db_type).filter(schema_aware).collect()
}

/// Those the web client has the switch for: supportsAutomaticTableLoading of ConnectionDialog.vue.
fn paged_types() -> Vec<&'static DatabaseType> {
    use DatabaseType::*;
    // What these have is directly below the connection, or is no table.
    let direct = [
        Redis,
        Etcd,
        ZooKeeper,
        Consul,
        MongoDb,
        DynamoDb,
        Elasticsearch,
        Easysearch,
        Meilisearch,
        Solr,
        Milvus,
        Qdrant,
        Weaviate,
        ChromaDb,
        MessageQueue,
        Mqtt,
        Nacos,
        Plugin,
        Nebula,
    ];
    let browsed = |entry: &&DatabaseManifestEntry| entry.capability(DatabaseCapability::MetadataBrowse);
    entries().iter().filter(browsed).map(|entry| &entry.db_type).filter(|kind| !direct.contains(kind)).collect()
}

#[derive(Deserialize)]
pub(crate) struct DraftOf {
    #[serde(default)]
    id: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct DatabaseChoice {
    name: String,
    /// It belongs to the server and is hidden unless it is chosen.
    system: bool,
}

/// Whether the MySQL character set mode is on, which is read-only without an exception.
pub(crate) fn decodes(config: &ConnectionConfig) -> bool {
    config.db_type == DatabaseType::Mysql && mysql_data_charset_policy::enabled(config).unwrap_or(true)
}

impl From<&ConnectionConfig> for ConnectionSummary {
    fn from(config: &ConnectionConfig) -> Self {
        Self {
            id: config.id.clone(),
            name: config.name.clone(),
            driver_profile: config.driver_profile.clone(),
            driver_label: config.driver_label.clone(),
            plugin_id: config.plugin_id.clone(),
            plugin_connection_provider: config.plugin_connection_provider.clone(),
            plugin_connection_type: config.plugin_connection_type.clone(),
            default_schema: config.default_schema.clone(),
            db_type: config.db_type,
            host: config.host.clone(),
            port: config.port,
            database: config.database.clone(),
            color: config.color.clone(),
            note: config.note.clone(),
            username: config.username.clone(),
            read_only: config.read_only,
            decoded: decodes(config),
            is_production: config.is_production,
            production_databases: config.production_databases.join("\n"),
            production_badge_scope: config
                .production_badge_scope
                .and_then(|scope| serde_json::to_value(scope).ok()?.as_str().map(str::to_owned)),
            redis: crate::redis::look(config),
            consul: crate::consul::look(config),
            nacos: crate::nacos::look(config),
            mq: crate::mq::look(config),
            shown: json!([
                config.visible_databases,
                config.visible_database_patterns,
                // A map of its own order would change the word without a change.
                config.visible_schemas.iter().flatten().collect::<BTreeMap<_, _>>(),
                config.show_system_schemas,
                config.show_user_admin,
                config.show_database_links,
                config.sidebar_auto_load_all_tables,
            ])
            .to_string(),
            hides_users: config.show_user_admin == Some(false),
            hides_links: config.show_database_links == Some(false),
            loads_all: config.sidebar_auto_load_all_tables,
            watermark: config.watermark.as_ref().and_then(|watermark| serde_json::to_string(watermark).ok()),
        }
    }
}

impl ConnectionDraft {
    pub(crate) fn id(&self) -> &str {
        self.config.get("id").and_then(Value::as_str).unwrap_or_default()
    }

    /// Put the draft over the connection it edits, or over the web client's defaults for
    /// a new one.
    fn apply(self, saved: Option<&ConnectionConfig>) -> Result<ConnectionConfig, String> {
        let mut fields = match saved {
            Some(saved) => object(serde_json::to_value(saved).map_err(|error| error.to_string())?),
            None => object(json!({
                "name": "", "url_params": "", "host": "", "port": 0, "username": "", "password": "", "database": null,
                "production_badge_scope": "database",
            })),
        };
        fields.extend(self.config);
        let mut config: ConnectionConfig =
            serde_json::from_value(Value::Object(fields)).map_err(|error| error.to_string())?;
        // Surrounding spaces can be part of a password or a file name, and are a slip
        // of the clipboard anywhere else.
        let h2_file = config.db_type == DatabaseType::H2 && config.port == 0;
        // Only a plugin knows what its fields mean.
        let plugin = config.db_type == DatabaseType::Plugin;
        if !is_file(config.db_type) && !h2_file && !plugin {
            config.host = config.host.trim().into();
        }
        config.name = config.name.trim().into();
        if !plugin {
            config.username = visible(config.username.trim());
            config.password = visible(&config.password);
            config.database = config.database.map(|database| database.trim().to_string());
        }
        config.database = config.database.filter(|database| !database.is_empty());
        config.url_params = config.url_params.filter(|params| !params.is_empty());
        config.init_script = config.init_script.filter(|script| !script.trim().is_empty());
        for text in [&mut config.connection_string, &mut config.jdbc_driver_class, &mut config.oracle_connection_type] {
            *text = text.take().filter(|text| !text.is_empty());
        }
        if config.db_type != DatabaseType::Oracle {
            config.oracle_connection_type = None;
            config.sysdba = false;
        }
        config.production_databases = distinct(&config.production_databases);
        config.visible_databases = config.visible_databases.filter(|databases| !databases.is_empty());
        for layer in &mut config.transport_layers {
            match layer {
                TransportLayerConfig::Ssh(ssh) => {
                    for secret in [&mut ssh.user, &mut ssh.password, &mut ssh.key_passphrase] {
                        *secret = visible(secret);
                    }
                }
                TransportLayerConfig::Proxy(proxy) => {
                    for secret in [&mut proxy.username, &mut proxy.password] {
                        *secret = visible(secret);
                    }
                }
                TransportLayerConfig::HttpTunnel(tunnel) => tunnel.token = visible(&tunnel.token),
            }
        }
        if saved.is_some_and(|saved| !connection_configs_pool_equivalent(saved, &config)) {
            config.database_info = None;
        }
        Ok(config)
    }

    /// The connection a draft stands for, which is not saved by this.
    pub(crate) async fn resolved(self, state: &AppState) -> Result<ConnectionConfig, String> {
        let settings = editor_settings(state).await?;
        self.resolved_with(state, &settings).await
    }

    async fn resolved_with(
        mut self,
        state: &AppState,
        settings: &Map<String, Value>,
    ) -> Result<ConnectionConfig, String> {
        self.limit(settings);
        let saved = state.configs.read().await.get(self.id()).cloned();
        let mut config = self.apply(saved.as_ref())?;
        crate::drivers::use_managed_jars(state, &mut config)?;
        validate(&config)?;
        Ok(config)
    }

    /// Give the draft the global limits it follows, as the draft or the settings have them.
    fn limit(&mut self, settings: &Map<String, Value>) {
        for timeout in &TIMEOUTS {
            if self.follows.iter().flatten().any(|name| name == timeout.name) {
                let secs = self.globals.get(timeout.name).copied().unwrap_or_else(|| timeout.global(settings));
                timeout.set(&mut self.config, secs);
            }
        }
    }
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(fields) => fields,
        _ => Map::new(),
    }
}

fn is_file(database_type: DatabaseType) -> bool {
    matches!(database_type, DatabaseType::Sqlite | DatabaseType::DuckDb | DatabaseType::Access)
}

/// Text without the invisible characters that come along when a credential is copied from
/// a page, as `credentialSanitizer.ts`.
fn visible(text: &str) -> String {
    let hidden = |c: char| matches!(c, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{feff}');
    text.chars().filter(|c| !hidden(*c)).collect()
}

fn distinct(names: &[String]) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    for name in names.iter().map(|name| name.trim()).filter(|name| !name.is_empty()) {
        if !found.iter().any(|known| known == name) {
            found.push(name.into());
        }
    }
    found
}

pub(crate) async fn editor_settings(state: &AppState) -> Result<Map<String, Value>, String> {
    Ok(state.storage.load_editor_settings().await?.map(object).unwrap_or_default())
}

/// The configuration the core connects with, and the password it must not keep there
/// because the user chose not to save it.
pub(crate) fn runtime_config(config: &ConnectionConfig) -> (ConnectionConfig, String) {
    let mut config = config.canonicalized();
    let password = match config.db_type {
        _ if config.save_password => String::new(),
        DatabaseType::Nacos => take_transient_passwords(&mut config).primary.unwrap_or_default(),
        _ => std::mem::take(&mut config.password),
    };
    (config, password)
}

/// Save connections and put them to use. What is open to one that now goes elsewhere is
/// closed.
pub(crate) async fn store(state: &AppState, configs: &[ConnectionConfig]) -> Result<(), String> {
    let current = state.configs.write().await;
    state.storage.save_connections(configs).await?;
    take(state, current, configs).await
}

/// Put stored connections to use. current is held from before they are read or written.
pub(crate) async fn take(
    state: &AppState,
    mut current: RwLockWriteGuard<'_, HashMap<String, ConnectionConfig>>,
    configs: &[ConnectionConfig],
) -> Result<(), String> {
    let mut changed = Vec::new();
    for config in configs {
        let (runtime, password) = runtime_config(config);
        if let Some(previous) = current.insert(config.id.clone(), runtime.clone()) {
            if !connection_configs_session_credentials_compatible(&previous, &runtime) {
                state.session_credentials.clear_connection(&config.id);
            }
            // A plugin ends all that runs over a connection that is closed. It keeps that until the
            // user connects again.
            let plugin = config.db_type == DatabaseType::Plugin;
            if !plugin && (!connection_configs_pool_equivalent(&previous, &runtime) || !password.is_empty()) {
                changed.push(config.id.clone());
            }
        }
        state.session_credentials.set(OWNER, &config.id, &password);
        crate::nacos::remember_passwords(state, config);
    }
    drop(current);
    for id in changed {
        state.remove_connection_pools_detached_checked(&id).await?;
        state.nacos_registry.drop_connection(&id).await;
        crate::mq::forget(state, &id).await;
    }
    Ok(())
}

/// Close what is open to a connection that is no longer stored.
pub(crate) async fn forget(state: &AppState, id: &str) -> Result<(), String> {
    state.configs.write().await.remove(id);
    state.session_credentials.clear_connection(id);
    state.nacos_registry.drop_connection(id).await;
    crate::mq::forget(state, id).await;
    state.remove_connection_pools_detached_checked(id).await
}

impl Session {
    /// The connections saved in the state directory.
    pub(crate) fn saved_connections(&self) -> Result<Vec<ConnectionSummary>, String> {
        self.run(|state| async move {
            Ok(state.storage.load_connections().await?.iter().map(ConnectionSummary::from).collect())
        })
    }

    pub(crate) fn open_connections(&self) -> Result<Vec<String>, String> {
        self.run(|state| async move {
            let ids: Vec<_> = state.configs.read().await.keys().cloned().collect();
            let mut open = Vec::new();
            for id in ids {
                if state.is_connection_open(&id).await || state.nacos_registry.is_open(&id).await {
                    open.push(id);
                }
            }
            Ok(open)
        })
    }

    pub(crate) fn connection_draft(&self, request: DraftOf) -> Result<SavedDraft, String> {
        self.run(move |state| async move {
            let settings = editor_settings(&state).await?;
            let mut draft = SavedDraft {
                config: None,
                follows: TIMEOUTS.iter().map(|timeout| timeout.name).collect(),
                globals: TIMEOUTS.iter().map(|timeout| (timeout.name, timeout.global(&settings))).collect(),
                paged: paged_types(),
                documented: documented_types(),
            };
            if let Some(id) = request.id {
                let mut config = configured(&state, &id).await?;
                if !config.save_password
                    && let Some(password) = state.session_credentials.get(OWNER, &id)
                {
                    config.password = password;
                }
                draft.follows = TIMEOUTS
                    .iter()
                    .filter(|timeout| timeout.follows(&settings, &id))
                    .map(|timeout| timeout.name)
                    .collect();
                draft.config = Some(config);
            }
            Ok(draft)
        })
    }

    /// Save a new or an edited connection. It is usable when this returns.
    pub(crate) fn save_connection(&self, draft: ConnectionDraft) -> Result<ConnectionSummary, String> {
        self.run(move |state| async move {
            let _guard = EDITOR_SETTINGS.lock().await;
            let mut settings = editor_settings(&state).await?;
            let before = settings.clone();
            let id = draft.id().to_string();
            for timeout in &TIMEOUTS {
                if let Some(secs) = draft.globals.get(timeout.name) {
                    timeout.set_global(&mut settings, *secs);
                }
                if let Some(follows) = &draft.follows {
                    timeout.set_follows(&mut settings, &id, follows.iter().any(|name| name == timeout.name));
                }
            }
            let config = draft.resolved_with(&state, &settings).await?;
            let mut saving = vec![config];
            // The other connections that follow a global limit follow its change.
            for mut other in state.storage.load_connections().await? {
                let mut follows = false;
                for timeout in &TIMEOUTS {
                    let secs = timeout.global(&settings);
                    if other.id != id && timeout.follows(&settings, &other.id) && *timeout.of(&mut other) != secs {
                        *timeout.of(&mut other) = secs;
                        follows = true;
                    }
                }
                if follows {
                    saving.push(other);
                }
            }
            store(&state, &saving).await?;
            if settings != before {
                state.storage.save_editor_settings(&Value::Object(settings)).await?;
            }
            Ok(ConnectionSummary::from(&saving[0]))
        })
    }

    /// Change only the database a connection opens.
    pub(crate) fn set_default_database(&self, request: DefaultDatabase) -> Result<ConnectionSummary, String> {
        self.change_saved(request.id, |config| config.database = request.database)
    }

    /// Change only the schema in which names are looked up first.
    pub(crate) fn set_default_schema(&self, request: DefaultSchema) -> Result<ConnectionSummary, String> {
        self.change_saved(request.id, |config| config.default_schema = request.schema)
    }

    pub(crate) fn set_visible(&self, request: VisibleObjects) -> Result<ConnectionSummary, String> {
        self.change_saved(request.id, |config| {
            config.visible_databases = request.databases;
            config.visible_database_patterns = request.patterns;
            config.visible_schemas = request.schemas;
        })
    }

    pub(crate) fn change_saved(
        &self,
        id: String,
        change: impl FnOnce(&mut ConnectionConfig) + Send + 'static,
    ) -> Result<ConnectionSummary, String> {
        self.run(move |state| async move {
            let _guard = EDITOR_SETTINGS.lock().await;
            let mut saved = state.storage.load_connections().await?;
            saved.retain(|config| config.id == id);
            change(saved.first_mut().ok_or("Connection config not found")?);
            store(&state, &saved).await?;
            Ok(ConnectionSummary::from(&saved[0]))
        })
    }

    /// Drop the password of a connection that no longer is the server's, and what is open with it.
    pub(crate) fn forget_password(&self, request: ConnectionId) -> Result<(), String> {
        self.change_saved(request.id.clone(), |config| {
            config.password.clear();
            config.save_password = false;
        })?;
        self.run(move |state| async move {
            state.session_credentials.clear_connection(&request.id);
            state.remove_connection_pools_detached_checked(&request.id).await
        })
    }

    pub(crate) fn delete_connection(&self, request: ConnectionId) -> Result<(), String> {
        self.run(move |state| async move {
            state.storage.delete_connections(std::slice::from_ref(&request.id)).await?;
            state.storage.delete_table_vgroups_for_connection(&request.id).await?;
            forget(&state, &request.id).await
        })
    }

    pub(crate) fn connect(&self, request: ConnectionId) -> Result<(), String> {
        self.run(move |state| async move {
            crate::plugin_connections::revive(&state, &request.id).await?;
            state.get_or_create_pool(&request.id, None).await.map(|_| ())
        })
    }

    /// Replace what is open to a connection with a new session.
    pub(crate) fn reconnect(&self, request: ConnectionId) -> Result<(), String> {
        self.run(move |state| async move {
            if configured(&state, &request.id).await?.db_type == DatabaseType::Plugin {
                // Connecting replaces what the plugin has, and what runs there goes on.
                state.drop_connection_pools_without_close_checked(&request.id).await?;
            } else {
                state.remove_connection_pools_detached_checked(&request.id).await?;
            }
            state.nacos_registry.drop_connection(&request.id).await;
            crate::mq::forget(&state, &request.id).await;
            state.get_or_create_pool(&request.id, None).await.map(|_| ())
        })
    }

    /// End the time a read-only connection can be written to.
    pub(crate) fn lock_writes(&self, request: ConnectionId) -> Result<(), String> {
        self.run(move |state| async move {
            state.write_unlock_windows.lock(&request.id).await;
            Ok(())
        })
    }

    pub(crate) fn test_connection(&self, draft: ConnectionDraft) -> Result<ConnectionTestResult, String> {
        self.run(move |state| async move {
            let config = draft.resolved(&state).await?;
            let database = config.database.clone();
            let plugin = (config.db_type == DatabaseType::Plugin).then(|| config.clone());
            probe(&state, config, async |state, id| {
                if let Some(mut config) = plugin {
                    config.id = id.into();
                    return crate::plugin_connections::test(state, id, &config).await;
                }
                if let Some(info) = crate::nacos::test(state, id).await? {
                    return Ok(ConnectionTestResult::success("Connection successful").with_database_info(Some(info)));
                }
                state.get_or_create_pool(id, database.as_deref()).await?;
                // What the server says about itself is an extra: a test has passed without it.
                let info = state.connection_database_info(id, database.as_deref()).await.unwrap_or_default();
                Ok(ConnectionTestResult::success("Connection successful").with_database_info(info))
            })
            .await
        })
    }

    /// All schemas of a database, to choose from.
    pub(crate) fn all_schemas(&self, target: Target) -> Result<Vec<DatabaseChoice>, String> {
        let mut usual = self.connection(&target.connection_id)?;
        usual.visible_schemas = None;
        usual.show_system_schemas = false;
        self.run(move |state| async move {
            let (id, database) = (&target.connection_id, &target.database);
            let names = dbx_core::schema::list_schemas_core_with_visible_filter(&state, id, database, false).await?;
            let choice =
                |name: String| DatabaseChoice { system: !crate::tree::shows_schema(&usual, database, &name), name };
            Ok(names.into_iter().map(choice).collect())
        })
    }

    /// The databases a draft reaches, to choose from, or its schemas where they come first.
    pub(crate) fn draft_databases(&self, draft: ConnectionDraft) -> Result<Vec<DatabaseChoice>, String> {
        self.run(move |state| async move {
            let mut config = draft.resolved(&state).await?;
            config.visible_databases = None;
            config.visible_database_patterns = None;
            config.visible_schemas = None;
            config.show_system_schemas = false;
            let hidden = config.clone();
            let schemas = crate::tree::starts_with_schemas(&config);
            let nacos = config.db_type == DatabaseType::Nacos;
            let names = probe(&state, config, async |state, id| {
                if nacos {
                    return crate::nacos::namespace_ids(state, id).await;
                }
                state.get_or_create_pool(id, None).await?;
                if schemas {
                    return dbx_core::schema::list_schemas_core_with_visible_filter(state, id, "", false).await;
                }
                let databases = crate::redis::list_databases(state, id).await?;
                Ok(databases.into_iter().map(|database| database.name).collect())
            })
            .await?;
            Ok(names
                .into_iter()
                .map(|name| DatabaseChoice {
                    system: if nacos {
                        false
                    } else if schemas {
                        !crate::tree::shows_schema(&hidden, "", &name)
                    } else {
                        !crate::tree::shows_database(&hidden, &name)
                    },
                    name,
                })
                .collect())
        })
    }
}

/// Connect with a configuration under a name of its own, so that this neither uses nor
/// disturbs a connection of the user.
pub(crate) async fn probe<T>(
    state: &Arc<AppState>,
    mut config: ConnectionConfig,
    work: impl AsyncFnOnce(&Arc<AppState>, &str) -> Result<T, String>,
) -> Result<T, String> {
    let id = format!("{TEST_PROBE_ID_PREFIX}{}", Uuid::new_v4());
    config.id = id.clone();
    state.configs.write().await.insert(id.clone(), config.clone());
    let result = work(state, &id).await;
    state.remove_connection_pools(&id).await;
    crate::mq::forget(state, &id).await;
    state.reset_connection_transport_for_config(&id, &config).await;
    state.configs.write().await.remove(&id);
    state.session_credentials.clear_connection(&id);
    result
}

fn validate(config: &ConnectionConfig) -> Result<(), String> {
    if config.id.trim().is_empty() {
        return Err("Every connection needs an ID".into());
    }
    if config.db_type == DatabaseType::Sqlite {
        dbx_core::db::sqlite::validate_persistent_attachments(
            &config.host,
            &config.password,
            !config.attached_databases.is_empty(),
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(fields: Value) -> ConnectionDraft {
        let mut config = json!({
            "id": "a", "name": " Orders ", "db_type": "postgres", "driver_profile": "postgres",
            "host": " db.example.test ", "port": 5433, "username": "reader", "password": " secret ", "database": "  ",
        });
        config.as_object_mut().unwrap().extend(object(fields));
        serde_json::from_value(json!({ "config": config })).unwrap()
    }

    fn open(name: &str) -> (Session, std::path::PathBuf) {
        let state_dir = std::env::temp_dir().join(format!("dbx-viva-{name}-{}", std::process::id()));
        (reopen(&state_dir), state_dir)
    }

    fn reopen(state_dir: &std::path::Path) -> Session {
        Session::open(serde_json::from_value(json!({"stateDir": state_dir, "connections": []})).unwrap()).unwrap()
    }

    #[test]
    fn tables_are_paged_where_the_web_client_says_so() {
        let paged = paged_types();
        for kind in [DatabaseType::Mysql, DatabaseType::Postgres, DatabaseType::InfluxDb, DatabaseType::Neo4j] {
            assert!(paged.contains(&&kind), "{kind:?}");
        }
        for kind in [DatabaseType::Redis, DatabaseType::DynamoDb, DatabaseType::Nebula, DatabaseType::Consul] {
            assert!(!paged.contains(&&kind), "{kind:?}");
        }
    }

    #[test]
    fn schema_databases_have_a_notes_file() {
        let documented = documented_types();
        assert!(documented.contains(&&DatabaseType::Postgres));
        assert!(!documented.contains(&&DatabaseType::Mysql));
    }

    #[test]
    fn a_session_can_speak_tls() {
        let (_session, state_dir) = open("tls");
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
        let _ = std::fs::remove_dir_all(state_dir);
    }

    #[test]
    fn a_new_connection_takes_the_draft_without_stray_spaces() {
        let config = draft(json!({})).apply(None).unwrap();
        assert_eq!((config.name.as_str(), config.host.as_str(), config.port), ("Orders", "db.example.test", 5433));
        assert_eq!(config.password, " secret ");
        assert_eq!(config.database, None);
        assert!(config.save_password);
    }

    #[test]
    fn a_pasted_credential_loses_its_invisible_characters() {
        let config =
            draft(json!({"username": "\u{feff}reader", "password": "se\u{200b}cret\u{a0}"})).apply(None).unwrap();
        assert_eq!((config.username.as_str(), config.password.as_str()), ("reader", "secret\u{a0}"));
    }

    #[test]
    fn an_edit_keeps_what_the_form_does_not_have() {
        let saved: ConnectionConfig = serde_json::from_value(json!({
            "id": "a", "name": "Old", "db_type": "postgres", "host": "old", "port": 5432, "username": "u",
            "password": "p", "database": "orders", "ssl": true, "ca_cert_path": "/ca.pem", "read_only": true,
            "url_params": "application_name=dbx", "init_script": "SET x = 1", "visible_databases": ["orders"],
            "transport_layers": [{"type": "ssh", "id": "hop", "host": "bastion", "port": 22, "user": "ops",
                "password": "tunnel", "key_path": "", "key_passphrase": ""}],
        }))
        .unwrap();
        let mut expected = saved.clone();
        let edited = draft(json!({"driver_profile": null, "read_only": false, "visible_databases": null}));
        expected.name = "Orders".into();
        expected.host = "db.example.test".into();
        expected.port = 5433;
        expected.username = "reader".into();
        expected.password = " secret ".into();
        expected.database = None;
        expected.read_only = false;
        expected.visible_databases = None;
        assert_eq!(edited.apply(Some(&saved)).unwrap(), expected);
    }

    #[test]
    fn a_password_that_is_not_saved_stays_out_of_the_runtime_config() {
        let config = draft(json!({"save_password": false})).apply(None).unwrap();
        let (config, password) = runtime_config(&config);
        assert_eq!((config.password.as_str(), password.as_str()), ("", " secret "));
    }

    #[test]
    fn a_saved_connection_is_usable_at_once_and_in_the_next_run() {
        let (session, state_dir) = open("connections");
        let password = "tortoise-lamp-9";
        session.save_connection(draft(json!({ "password": password }))).unwrap();
        assert_eq!(session.database_type("a"), Ok(DatabaseType::Postgres));
        session.close();

        let session = reopen(&state_dir);
        assert_eq!(session.saved_connections().unwrap().len(), 1);
        let draft = session.connection_draft(DraftOf { id: Some("a".into()) }).unwrap();
        assert_eq!(draft.config.unwrap().password, password);
        let stored = std::fs::read(state_dir.join("dbx.db")).unwrap();
        let clear = stored.windows(password.len()).any(|bytes| bytes == password.as_bytes());
        assert!(!clear, "the password is stored in the clear");
        session.delete_connection(ConnectionId { id: "a".into() }).unwrap();
        assert!(session.database_type("a").is_err());
        session.close();
        assert!(reopen(&state_dir).saved_connections().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(state_dir);
    }

    #[test]
    fn connections_follow_a_change_of_the_global_limit() {
        let (session, state_dir) = open("limits");
        let save = |id: &str, follows: Value, globals: Value| {
            let config = draft(json!({"id": id, "query_timeout_secs": 5})).config;
            let draft = json!({"config": config, "follows": follows, "globals": globals});
            session.save_connection(serde_json::from_value(draft).unwrap()).unwrap();
        };
        let limit = |id: &str| {
            let draft = session.connection_draft(DraftOf { id: Some(id.into()) }).unwrap();
            (draft.config.unwrap().query_timeout_secs, draft.follows.contains(&"query"))
        };
        save("follower", json!(["query"]), json!({}));
        save("own", json!([]), json!({}));
        assert_eq!((limit("follower"), limit("own")), ((60, true), (5, false)));
        save("third", json!(["query"]), json!({"query": 90}));
        assert_eq!((limit("follower"), limit("own"), limit("third")), ((90, true), (5, false), (90, true)));
        session.close();
        let _ = std::fs::remove_dir_all(state_dir);
    }
}
