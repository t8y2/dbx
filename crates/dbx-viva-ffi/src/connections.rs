//! Saved connections, as the web server's `/connection` routes keep them. A draft from
//! the interface carries only what its form edits; everything else a connection has
//! (tunnels, TLS, driver options) stays as it was saved.

use dbx_core::connection::{
    AppState, connection_configs_pool_equivalent, connection_configs_session_credentials_compatible,
};
use dbx_core::models::connection::{ConnectionConfig, ConnectionTestResult, DatabaseType};
use dbx_core::runtime_config::TEST_PROBE_ID_PREFIX;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::session::{Session, configured};

/// Session credentials are kept per login on the web. A desktop has one user, whom the
/// core names with an empty owner.
pub(crate) const OWNER: &str = "";

#[derive(Deserialize)]
pub(crate) struct ConnectionId {
    id: String,
}

/// What a list of connections shows. It has no secrets.
#[derive(Serialize)]
pub(crate) struct ConnectionSummary {
    id: String,
    name: String,
    db_type: DatabaseType,
    driver_profile: Option<String>,
    host: String,
    port: u16,
    database: Option<String>,
    color: Option<String>,
}

/// The fields of the connection dialog.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionDraft {
    id: String,
    name: String,
    db_type: DatabaseType,
    driver_label: String,
    host: String,
    port: u16,
    username: String,
    password: String,
    save_password: bool,
    database: String,
    color: String,
    note: String,
}

impl From<&ConnectionConfig> for ConnectionSummary {
    fn from(config: &ConnectionConfig) -> Self {
        Self {
            id: config.id.clone(),
            name: config.name.clone(),
            driver_profile: config.driver_profile.clone(),
            db_type: config.db_type,
            host: config.host.clone(),
            port: config.port,
            database: config.database.clone(),
            color: config.color.clone(),
        }
    }
}

impl ConnectionDraft {
    /// Put the draft over the connection it edits, or over the web client's defaults for
    /// a new one.
    fn apply(self, saved: Option<&ConnectionConfig>) -> Result<ConnectionConfig, String> {
        let mut config = match saved {
            Some(saved) => saved.clone(),
            None => serde_json::from_value(json!({
                "id": self.id, "name": "", "db_type": self.db_type, "driver_profile": self.db_type,
                "driver_label": self.driver_label, "url_params": "", "host": "", "port": 0,
                "username": "", "password": "", "database": null,
                "show_database_links": true, "show_native_jobs": true, "show_user_admin": true,
            }))
            .map_err(|error| error.to_string())?,
        };
        // Surrounding spaces can be part of a password or a file name, and are a slip
        // of the clipboard anywhere else.
        config.host = if self.db_type == DatabaseType::Sqlite { self.host } else { self.host.trim().into() };
        config.name = self.name.trim().into();
        config.port = self.port;
        config.username = self.username.trim().into();
        config.password = self.password;
        config.save_password = self.save_password;
        config.database = Some(self.database.trim().to_string()).filter(|database| !database.is_empty());
        config.color = Some(self.color);
        config.note = self.note.trim().into();
        if saved.is_some_and(|saved| !connection_configs_pool_equivalent(saved, &config)) {
            config.database_info = None;
        }
        Ok(config)
    }
}

/// The configuration the core connects with, and the password it must not keep there
/// because the user chose not to save it.
pub(crate) fn runtime_config(config: &ConnectionConfig) -> (ConnectionConfig, String) {
    let mut config = config.canonicalized();
    let password = if config.save_password { String::new() } else { std::mem::take(&mut config.password) };
    (config, password)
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
                if state.is_connection_open(&id).await {
                    open.push(id);
                }
            }
            Ok(open)
        })
    }

    pub(crate) fn connection_draft(&self, request: ConnectionId) -> Result<ConnectionDraft, String> {
        self.run(move |state| async move {
            let config = configured(&state, &request.id).await?;
            let password = match state.session_credentials.get(OWNER, &config.id) {
                Some(password) if !config.save_password => password,
                _ => config.password,
            };
            Ok(ConnectionDraft {
                id: config.id,
                name: config.name,
                db_type: config.db_type,
                driver_label: config.driver_label.unwrap_or_default(),
                host: config.host,
                port: config.port,
                username: config.username,
                password,
                save_password: config.save_password,
                database: config.database.unwrap_or_default(),
                color: config.color.unwrap_or_default(),
                note: config.note,
            })
        })
    }

    /// Save a new or an edited connection. It is usable when this returns.
    pub(crate) fn save_connection(&self, draft: ConnectionDraft) -> Result<ConnectionSummary, String> {
        self.run(move |state| async move {
            let mut configs = state.configs.write().await;
            let previous = configs.get(&draft.id).cloned();
            let config = draft.apply(previous.as_ref())?;
            validate(&config)?;
            state.storage.save_connections(std::slice::from_ref(&config)).await?;
            let (runtime, password) = runtime_config(&config);
            configs.insert(config.id.clone(), runtime.clone());
            drop(configs);

            if let Some(previous) = previous {
                if !connection_configs_session_credentials_compatible(&previous, &runtime) {
                    state.session_credentials.clear_connection(&config.id);
                }
                if !connection_configs_pool_equivalent(&previous, &runtime) || !password.is_empty() {
                    state.remove_connection_pools_detached_checked(&config.id).await?;
                }
            }
            state.session_credentials.set(OWNER, &config.id, &password);
            Ok(ConnectionSummary::from(&runtime))
        })
    }

    pub(crate) fn delete_connection(&self, request: ConnectionId) -> Result<(), String> {
        self.run(move |state| async move {
            state.storage.delete_connections(std::slice::from_ref(&request.id)).await?;
            state.configs.write().await.remove(&request.id);
            state.session_credentials.clear_connection(&request.id);
            state.remove_connection_pools_detached_checked(&request.id).await
        })
    }

    pub(crate) fn connect(&self, request: ConnectionId) -> Result<(), String> {
        self.run(move |state| async move { state.get_or_create_pool(&request.id, None).await.map(|_| ()) })
    }

    /// Connect with a draft under a name of its own, so a test neither uses nor
    /// disturbs the connection being edited.
    pub(crate) fn test_connection(&self, draft: ConnectionDraft) -> Result<ConnectionTestResult, String> {
        self.run(move |state| async move {
            let saved = state.configs.read().await.get(&draft.id).cloned();
            let probe = format!("{TEST_PROBE_ID_PREFIX}{}", draft.id);
            let mut config = draft.apply(saved.as_ref())?;
            validate(&config)?;
            config.id = probe.clone();
            state.configs.write().await.insert(probe.clone(), config.clone());
            let result = probe_connection(&state, &probe, config.database.as_deref()).await;
            state.remove_connection_pools(&probe).await;
            state.reset_connection_transport_for_config(&probe, &config).await;
            state.configs.write().await.remove(&probe);
            state.session_credentials.clear_connection(&probe);
            result
        })
    }
}

async fn probe_connection(state: &AppState, id: &str, database: Option<&str>) -> Result<ConnectionTestResult, String> {
    state.get_or_create_pool(id, database).await?;
    // What the server says about itself is an extra: a test has passed without it.
    let info = state.connection_database_info(id, database).await.unwrap_or_default();
    Ok(ConnectionTestResult::success("Connection successful").with_database_info(info))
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

    fn draft(id: &str) -> ConnectionDraft {
        ConnectionDraft {
            id: id.into(),
            name: " Orders ".into(),
            db_type: DatabaseType::Postgres,
            driver_label: "PostgreSQL".into(),
            host: " db.example.test ".into(),
            port: 5433,
            username: "reader".into(),
            password: " secret ".into(),
            save_password: true,
            database: "  ".into(),
            color: "#22c55e".into(),
            note: String::new(),
        }
    }

    #[test]
    fn a_new_connection_takes_the_draft_without_stray_spaces() {
        let config = draft("a").apply(None).unwrap();
        assert_eq!((config.name.as_str(), config.host.as_str(), config.port), ("Orders", "db.example.test", 5433));
        assert_eq!(config.password, " secret ");
        assert_eq!(config.database, None);
        assert_eq!(config.driver_profile.as_deref(), Some("postgres"));
    }

    #[test]
    fn an_edit_keeps_what_the_dialog_does_not_show() {
        let saved: ConnectionConfig = serde_json::from_value(json!({
            "id": "a", "name": "Old", "db_type": "postgres", "host": "old", "port": 5432, "username": "u",
            "password": "p", "database": "orders", "ssl": true, "ca_cert_path": "/ca.pem", "read_only": true,
            "url_params": "application_name=dbx", "init_script": "SET x = 1", "visible_databases": ["orders"],
            "transport_layers": [{"type": "ssh", "id": "hop", "host": "bastion", "port": 22, "user": "ops",
                "password": "tunnel", "key_path": "", "key_passphrase": ""}],
        }))
        .unwrap();
        let mut expected = saved.clone();
        let edited = draft("a").apply(Some(&saved)).unwrap();
        expected.name = "Orders".into();
        expected.host = "db.example.test".into();
        expected.port = 5433;
        expected.username = "reader".into();
        expected.password = " secret ".into();
        expected.database = None;
        expected.color = Some("#22c55e".into());
        assert_eq!(edited, expected);
    }

    #[test]
    fn a_password_that_is_not_saved_stays_out_of_the_runtime_config() {
        let mut draft = draft("a");
        draft.save_password = false;
        let (config, password) = runtime_config(&draft.apply(None).unwrap());
        assert_eq!((config.password.as_str(), password.as_str()), ("", " secret "));
    }
    #[test]
    fn a_saved_connection_is_usable_at_once_and_in_the_next_run() {
        let state_dir = std::env::temp_dir().join(format!("dbx-viva-connections-{}", std::process::id()));
        let open = || {
            let options = json!({"stateDir": &state_dir, "connections": []});
            Session::open(serde_json::from_value(options).unwrap()).unwrap()
        };
        let session = open();
        let password = "tortoise-lamp-9";
        session.save_connection(ConnectionDraft { password: password.into(), ..draft("a") }).unwrap();
        assert_eq!(session.database_type("a"), Ok(DatabaseType::Postgres));
        session.close();

        let session = open();
        assert_eq!(session.saved_connections().unwrap().len(), 1);
        assert_eq!(session.connection_draft(ConnectionId { id: "a".into() }).unwrap().password, password);
        let stored = std::fs::read(state_dir.join("dbx.db")).unwrap();
        let clear = stored.windows(password.len()).any(|bytes| bytes == password.as_bytes());
        assert!(!clear, "the password is stored in the clear");
        session.delete_connection(ConnectionId { id: "a".into() }).unwrap();
        assert!(session.database_type("a").is_err());
        session.close();
        assert!(open().saved_connections().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(state_dir);
    }
}
