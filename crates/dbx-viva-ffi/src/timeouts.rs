//! The time limits of a connection, and the global ones that a connection can follow.
//!
//! A `ConnectionConfig` has numbers only. That one of them follows the global setting is
//! in the settings of the interface, as `connectionStore.ts` keeps it.

use dbx_core::models::connection::ConnectionConfig;
use serde_json::{Map, Value};

/// One limit: its name in the interface, its field of `ConnectionConfig`, the global
/// setting, the setting with the connections that follow it, and its range.
pub(crate) struct Timeout {
    pub(crate) name: &'static str,
    field: &'static str,
    global: &'static str,
    followers: &'static str,
    default: u64,
    least: u64,
    most: u64,
}

pub(crate) const TIMEOUTS: [Timeout; 5] = [
    Timeout {
        name: "connect",
        field: "connect_timeout_secs",
        global: "globalConnectTimeoutSecs",
        followers: "connectTimeoutInheritConnectionIds",
        default: 10,
        least: 1,
        most: 300,
    },
    Timeout {
        name: "query",
        field: "query_timeout_secs",
        global: "globalQueryTimeoutSecs",
        followers: "queryTimeoutInheritConnectionIds",
        default: 60,
        least: 0,
        most: 3600,
    },
    Timeout {
        name: "write",
        field: "write_timeout_secs",
        global: "globalWriteTimeoutSecs",
        followers: "writeTimeoutInheritConnectionIds",
        default: 0,
        least: 0,
        most: 3600,
    },
    Timeout {
        name: "idleDisconnect",
        field: "idle_disconnect_secs",
        global: "globalIdleDisconnectSecs",
        followers: "idleDisconnectInheritConnectionIds",
        default: 0,
        least: 0,
        most: 86400,
    },
    Timeout {
        name: "keepalive",
        field: "keepalive_interval_secs",
        global: "globalKeepaliveIntervalSecs",
        followers: "keepaliveIntervalInheritConnectionIds",
        default: 30,
        least: 0,
        most: 3600,
    },
];

impl Timeout {
    pub(crate) fn global(&self, settings: &Map<String, Value>) -> u64 {
        settings.get(self.global).and_then(Value::as_u64).map_or(self.default, |secs| secs.clamp(self.least, self.most))
    }

    pub(crate) fn set_global(&self, settings: &mut Map<String, Value>, secs: u64) {
        settings.insert(self.global.into(), secs.clamp(self.least, self.most).into());
    }

    pub(crate) fn follows(&self, settings: &Map<String, Value>, id: &str) -> bool {
        settings
            .get(self.followers)
            .and_then(Value::as_array)
            .is_some_and(|ids| ids.iter().any(|follower| follower == id))
    }

    pub(crate) fn set_follows(&self, settings: &mut Map<String, Value>, id: &str, follows: bool) {
        if self.follows(settings, id) == follows {
            return;
        }
        let ids = settings.entry(self.followers).or_insert_with(|| Value::Array(Vec::new()));
        if !ids.is_array() {
            *ids = Value::Array(Vec::new());
        }
        if let Some(ids) = ids.as_array_mut() {
            ids.retain(|follower| follower != id);
            if follows {
                ids.push(id.into());
            }
        }
    }

    /// Set the limit of a connection that is being put together from its fields.
    pub(crate) fn set(&self, fields: &mut Map<String, Value>, secs: u64) {
        fields.insert(self.field.into(), secs.clamp(self.least, self.most).into());
    }

    /// The flag of a connection in the web client's files that says it follows the limit.
    pub(crate) fn inherit(&self) -> String {
        self.field.replace("_secs", "_inherit")
    }

    pub(crate) fn of<'a>(&self, config: &'a mut ConnectionConfig) -> &'a mut u64 {
        match self.name {
            "connect" => &mut config.connect_timeout_secs,
            "query" => &mut config.query_timeout_secs,
            "write" => &mut config.write_timeout_secs,
            "idleDisconnect" => &mut config.idle_disconnect_secs,
            _ => &mut config.keepalive_interval_secs,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn followers_are_kept_by_connection() {
        let mut settings = json!({"queryTimeoutInheritConnectionIds": ["a"]}).as_object().unwrap().clone();
        let query = &TIMEOUTS[1];
        assert!(query.follows(&settings, "a") && !query.follows(&settings, "b"));
        query.set_follows(&mut settings, "b", true);
        query.set_follows(&mut settings, "a", false);
        assert_eq!(settings["queryTimeoutInheritConnectionIds"], json!(["b"]));
    }

    #[test]
    fn limits_stay_in_their_range() {
        let mut settings = Map::new();
        assert_eq!(TIMEOUTS.map(|timeout| timeout.global(&settings)), [10, 60, 0, 0, 30]);
        TIMEOUTS[0].set_global(&mut settings, 0);
        TIMEOUTS[1].set_global(&mut settings, 1_000_000);
        assert_eq!((TIMEOUTS[0].global(&settings), TIMEOUTS[1].global(&settings)), (1, 3600));
    }
}
