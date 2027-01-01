//! The groups the sidebar has its connections in, as the web client stores them. Their
//! layout is a value here: the interface changes it, and the storage keeps it.

use dbx_core::models::connection::TransportLayerConfig;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::connections::{ConnectionSummary, editor_settings, store};
use crate::session::{Session, configured};
use crate::settings::EDITOR_SETTINGS;
use crate::timeouts::TIMEOUTS;

#[derive(Serialize)]
pub(crate) struct SavedGroups {
    layout: Option<Value>,
    /// What is pinned in the tree, which includes the groups that are, by their IDs.
    pins: Vec<String>,
}

#[derive(Deserialize)]
pub(crate) struct Layout {
    layout: Value,
}

#[derive(Deserialize)]
pub(crate) struct ScopedLayout {
    scope: String,
    layout: Value,
}

#[derive(Deserialize)]
pub(crate) struct Pins {
    ids: Vec<String>,
    pinned: bool,
}

#[derive(Deserialize)]
pub(crate) struct Duplicate {
    id: String,
}

impl Session {
    pub(crate) fn groups(&self) -> Result<SavedGroups, String> {
        self.run(|state| async move {
            Ok(SavedGroups {
                layout: state.storage.load_sidebar_layout().await?,
                pins: state.storage.load_pinned_tree_node_ids().await?,
            })
        })
    }

    pub(crate) fn save_groups(&self, request: Layout) -> Result<(), String> {
        self.run(move |state| async move { state.storage.save_sidebar_layout(&request.layout).await })
    }

    /// The groups of what is in the connections, by the scope the web client gives each.
    pub(crate) fn database_groups(&self) -> Result<Value, String> {
        self.run(|state| async move { state.storage.load_table_vgroups().await })
    }

    pub(crate) fn save_database_groups(&self, request: ScopedLayout) -> Result<(), String> {
        self.run(move |state| async move { state.storage.save_table_vgroups(&request.scope, &request.layout).await })
    }

    /// Pin nodes after those that are pinned, or unpin them.
    pub(crate) fn pin(&self, request: Pins) -> Result<(), String> {
        self.run(move |state| async move {
            let mut pins = state.storage.load_pinned_tree_node_ids().await?;
            pins.retain(|pin| !request.ids.contains(pin));
            if request.pinned {
                pins.extend(request.ids);
            }
            state.storage.save_pinned_tree_node_ids(&pins).await
        })
    }

    /// Save a copy of a connection, as the web client's `duplicateConnection`. A password
    /// that is not saved is not in the copy either.
    pub(crate) fn duplicate_connection(&self, request: Duplicate) -> Result<ConnectionSummary, String> {
        self.run(move |state| async move {
            let _guard = EDITOR_SETTINGS.lock().await;
            let mut copy = configured(&state, &request.id).await?;
            copy.id = Uuid::new_v4().to_string();
            copy.name = format!("{} (Copy)", copy.name);
            for layer in &mut copy.transport_layers {
                if let TransportLayerConfig::Ssh(ssh) = layer {
                    ssh.local_port = None; // two connections cannot listen on one
                }
            }
            let mut settings = editor_settings(&state).await?;
            let before = settings.clone();
            for timeout in &TIMEOUTS {
                let follows = timeout.follows(&settings, &request.id);
                timeout.set_follows(&mut settings, &copy.id, follows);
            }
            let summary = ConnectionSummary::from(&copy);
            store(&state, &[copy]).await?;
            if settings != before {
                state.storage.save_editor_settings(&Value::Object(settings)).await?;
            }
            Ok(summary)
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    #[test]
    fn groups_pins_and_a_copy_are_there_in_the_next_run() {
        let state_dir = std::env::temp_dir().join(format!("dbx-viva-groups-{}", std::process::id()));
        let open = || {
            Session::open(serde_json::from_value(json!({"stateDir": &state_dir, "connections": []})).unwrap()).unwrap()
        };
        fn request<T: serde::de::DeserializeOwned>(value: Value) -> T {
            serde_json::from_value(value).unwrap()
        }
        let session = open();
        let layout = json!({"groups": [{"id": "g", "name": "Team", "collapsed": false}],
            "order": [{"type": "group", "id": "g", "children": []}]});
        session.save_groups(request(json!({"layout": layout}))).unwrap();
        session.pin(request(json!({"ids": ["g"], "pinned": true}))).unwrap();
        session.pin(request(json!({"ids": ["h"], "pinned": true}))).unwrap();
        session.pin(request(json!({"ids": ["g"], "pinned": false}))).unwrap();
        session
            .save_connection(request(json!({"config": {
                "id": "a", "name": "Orders", "db_type": "postgres", "host": "db", "port": 5432, "username": "u",
                "password": "tortoise-lamp-9",
                "transport_layers": [{"type": "ssh", "id": "hop", "host": "bastion", "port": 22, "user": "ops",
                    "password": "", "key_path": "", "key_passphrase": "", "local_port": 15432}],
            }})))
            .unwrap();
        session.duplicate_connection(request(json!({"id": "a"}))).unwrap();
        session.close();

        let session = open();
        let groups = session.groups().unwrap();
        assert_eq!((groups.layout, groups.pins), (Some(layout), vec!["h".to_string()]));
        let connections = session.run(|state| async move { state.storage.load_connections().await }).unwrap();
        let copy = connections.iter().find(|connection| connection.id != "a").unwrap();
        assert_eq!((copy.name.as_str(), copy.password.as_str()), ("Orders (Copy)", "tortoise-lamp-9"));
        let TransportLayerConfig::Ssh(ssh) = &copy.transport_layers[0] else { panic!("another layer") };
        assert_eq!(ssh.local_port, None);
        session.close();
        let _ = std::fs::remove_dir_all(state_dir);
    }
}
