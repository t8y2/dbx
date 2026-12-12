use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

use dbx_types::models::connection::{
    BrowserLegacyTimeoutInheritance, ConnectionConfig, ConnectionSaveConditions, ConnectionTimeoutInheritance,
    ConnectionTimeoutRefresh, ConnectionTimeoutValues,
};
use hmac::{Hmac, Mac};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Map, Value};
use sha2::Sha256;

use super::secret_codec::SecretCodec;
use super::storage::APP_STATE_EDITOR_SETTINGS_KEY;

pub const CONFLICT: &str = "CONNECTION_EDIT_CONFLICT: The saved connection changed. Reload and try again.";

// The settings arrays are the persisted inheritance policy. The connection
// row holds the materialized seconds but no inheritance flags.
const TIMEOUTS: [(&str, &str, &str); 5] = [
    ("connectTimeoutInheritConnectionIds", "globalConnectTimeoutSecs", "connect_timeout_secs"),
    ("queryTimeoutInheritConnectionIds", "globalQueryTimeoutSecs", "query_timeout_secs"),
    ("writeTimeoutInheritConnectionIds", "globalWriteTimeoutSecs", "write_timeout_secs"),
    ("idleDisconnectInheritConnectionIds", "globalIdleDisconnectSecs", "idle_disconnect_secs"),
    ("keepaliveIntervalInheritConnectionIds", "globalKeepaliveIntervalSecs", "keepalive_interval_secs"),
];

pub(super) fn preserve_managed_inheritance(
    conn: &Connection,
    settings: &Map<String, Value>,
    key: &str,
    value: Value,
) -> Result<Value, String> {
    if !TIMEOUTS.iter().any(|(ids, _, _)| *ids == key) {
        return Ok(value);
    }
    let mut statement = conn
        .prepare("SELECT connection_id FROM connection_edit_lifetimes WHERE manages_timeout_inheritance = 1")
        .map_err(|error| error.to_string())?;
    let managed = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?
        .collect::<rusqlite::Result<HashSet<_>>>()
        .map_err(|error| error.to_string())?;
    let affected = |id: &Value| id.as_str().is_some_and(|id| managed.contains(id));
    let mut members = value.as_array().cloned().unwrap_or_default();
    members.retain(|id| !affected(id));
    if let Some(current) = settings.get(key).and_then(Value::as_array) {
        members.extend(current.iter().filter(|id| affected(id)).cloned());
    }
    Ok(Value::Array(members))
}

pub(super) struct EditVersion {
    pub revision: String,
    pub inheritance: Option<ConnectionTimeoutInheritance>,
}

#[derive(PartialEq, Eq)]
pub(super) struct EditStorageState {
    pub(super) generation: String,
    pub(super) manages_inheritance: bool,
    pub(super) secrets: Vec<(String, String, Option<String>)>,
}

pub(super) fn read_editor_settings(conn: &Connection) -> Result<Map<String, Value>, String> {
    let raw: Option<String> = conn
        .query_row("SELECT value_json FROM app_state WHERE key = ?1", [APP_STATE_EDITOR_SETTINGS_KEY], |row| row.get(0))
        .optional()
        .map_err(|error| error.to_string())?;
    match raw {
        Some(raw) => serde_json::from_str::<Value>(&raw)
            .map(|value| value.as_object().cloned().unwrap_or_default())
            .map_err(|error| error.to_string()),
        None => Ok(Map::new()),
    }
}

pub(super) fn write_editor_settings(conn: &Connection, settings: &Map<String, Value>) -> Result<(), String> {
    let json = serde_json::to_string(settings).map_err(|error| error.to_string())?;
    conn.execute(
        "INSERT INTO app_state (key, value_json) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
        (APP_STATE_EDITOR_SETTINGS_KEY, json),
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

fn inherits(settings: &Map<String, Value>, id: &str) -> [bool; 5] {
    TIMEOUTS.map(|(ids, _, _)| {
        settings
            .get(ids)
            .and_then(Value::as_array)
            .is_some_and(|ids| ids.iter().any(|entry| entry.as_str() == Some(id)))
    })
}

fn inheritance_flags(flags: ConnectionTimeoutInheritance) -> [bool; 5] {
    [
        flags.connect_timeout_inherit,
        flags.query_timeout_inherit,
        flags.write_timeout_inherit,
        flags.idle_disconnect_inherit,
        flags.keepalive_interval_inherit,
    ]
}

pub(super) fn apply_inheritance(settings: &mut Map<String, Value>, id: &str, flags: ConnectionTimeoutInheritance) {
    for ((ids, _, _), enabled) in TIMEOUTS.into_iter().zip(inheritance_flags(flags)) {
        let mut members = settings.get(ids).and_then(Value::as_array).cloned().unwrap_or_default();
        members.retain(|member| member.as_str() != Some(id));
        if enabled {
            members.push(Value::String(id.to_owned()));
        }
        settings.insert(ids.to_owned(), Value::Array(members));
    }
}

pub(super) fn materialize_inherited_timeouts(
    settings: &Map<String, Value>,
    id: &str,
    row: &mut Map<String, Value>,
    current: Option<&str>,
    previous_browser_settings: Option<&Map<String, Value>>,
) -> Result<(), String> {
    let current = current.map(serde_json::from_str::<Value>).transpose().map_err(|error| error.to_string())?;
    for (index, ((_, global, field), enabled)) in TIMEOUTS.into_iter().zip(inherits(settings, id)).enumerate() {
        if enabled {
            let seconds = match previous_browser_settings {
                // The Web editor's global choices belong to its browser. A row edit
                // retaining inheritance must keep the latest materialized seconds.
                Some(previous) if inherits(previous, id)[index] => {
                    current.as_ref().and_then(|value| value.get(field)).and_then(Value::as_u64)
                }
                Some(_) => None,
                None => settings.get(global).and_then(Value::as_u64),
            };
            if let Some(seconds) = seconds {
                row.insert(field.to_owned(), Value::from(seconds));
            }
        }
    }
    Ok(())
}

pub(super) fn refresh_inherited_timeouts(
    conn: &Connection,
    settings: &Map<String, Value>,
    id: &str,
    browser_values: Option<&ConnectionTimeoutValues>,
    browser_legacy: Option<&BrowserLegacyTimeoutInheritance>,
) -> Result<Option<ConnectionTimeoutRefresh>, String> {
    let Some(raw) = load_row(conn, id)? else { return Ok(None) };
    let mut row: Map<String, Value> = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    let mut changed = false;
    let mut update = Map::new();
    update.insert("id".to_owned(), Value::String(id.to_owned()));
    let mut effective_flags = inherits(settings, id);
    let mut accepted_legacy_state = None;
    if let (Some(_), Some(legacy)) = (browser_values, browser_legacy) {
        let state = read_edit_storage_state(conn, id)?;
        if !state.manages_inheritance {
            if edit_version_from_state(settings, id, &raw, &state)?.revision != legacy.revision {
                return Ok(None);
            }
            // Before guarded saves, only the browser knew which fields it had
            // marked as inherited. Use that policy for this active change.
            effective_flags = inheritance_flags(legacy.inheritance);
            accepted_legacy_state = Some(state);
        }
    }
    let browser_values = browser_values.map(serde_json::to_value).transpose().map_err(|error| error.to_string())?;
    for ((_, global, field), enabled) in TIMEOUTS.into_iter().zip(effective_flags) {
        if enabled {
            let value = match &browser_values {
                Some(values) => values.get(field),
                None => settings.get(global),
            };
            if let Some(seconds) = value.and_then(Value::as_u64) {
                let seconds = Value::from(seconds);
                changed |= row.get(field) != Some(&seconds);
                row.insert(field.to_owned(), seconds.clone());
                update.insert(field.to_owned(), seconds);
            }
        }
    }
    if changed {
        let json = serde_json::to_string(&row).map_err(|error| error.to_string())?;
        conn.execute("UPDATE connections SET config_json = ?1 WHERE id = ?2", (&json, id))
            .map_err(|error| error.to_string())?;
        if let Some(state) = &accepted_legacy_state {
            let version = edit_version_from_state(settings, id, &json, state)?;
            update.insert("edit_revision".to_owned(), Value::String(version.revision));
        }
    }
    serde_json::from_value(Value::Object(update)).map(Some).map_err(|error| error.to_string())
}

fn stable_json(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            let sorted: BTreeMap<_, _> = std::mem::take(fields).into_iter().collect();
            for (key, mut value) in sorted {
                stable_json(&mut value);
                fields.insert(key, value);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(stable_json),
        _ => {}
    }
}

pub(super) fn edit_version(
    conn: &Connection,
    settings: &Map<String, Value>,
    id: &str,
    raw: &str,
) -> Result<EditVersion, String> {
    let state = read_edit_storage_state(conn, id)?;
    edit_version_from_state(settings, id, raw, &state)
}

pub(super) fn read_edit_storage_state(conn: &Connection, id: &str) -> Result<EditStorageState, String> {
    let mut statement = conn
        .prepare("SELECT key, secret, secret_enc FROM connection_secrets WHERE connection_id = ?1 ORDER BY key")
        .map_err(|error| error.to_string())?;
    let secrets = statement
        .query_map([id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?))
        })
        .map_err(|error| error.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|error| error.to_string())?;

    let (generation, manages_inheritance) = conn
        .query_row(
            "SELECT generation, manages_timeout_inheritance FROM connection_edit_lifetimes WHERE connection_id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|error| error.to_string())?;
    Ok(EditStorageState { generation, manages_inheritance, secrets })
}

pub(super) fn edit_version_from_state(
    settings: &Map<String, Value>,
    id: &str,
    raw: &str,
    state: &EditStorageState,
) -> Result<EditVersion, String> {
    let flags = inherits(settings, id);
    let inheritance = state.manages_inheritance.then(|| ConnectionTimeoutInheritance {
        connect_timeout_inherit: flags[0],
        query_timeout_inherit: flags[1],
        write_timeout_inherit: flags[2],
        idle_disconnect_inherit: flags[3],
        keepalive_interval_inherit: flags[4],
    });
    let mut target: Map<String, Value> = serde_json::from_str(raw).map_err(|error| error.to_string())?;
    target.remove("database_info");
    for ((_, _, field), inherited) in TIMEOUTS.into_iter().zip(flags) {
        if inherited {
            target.remove(field);
        }
    }
    if target.get("db_type").and_then(Value::as_str) == Some("oracle")
        && target.get("oracle_connection_type").and_then(Value::as_str) != Some("tns")
        && target.get("connection_string").and_then(Value::as_str).is_none_or(|url| url.trim().is_empty())
        && !state.secrets.iter().any(|(key, _, _)| key == "connection_string")
    {
        target.remove("oracle_connection_type");
    }
    let mut target = Value::Object(target);
    stable_json(&mut target);
    let revision = sign(&(id, &state.generation, target, &state.secrets, flags))?;
    Ok(EditVersion { revision, inheritance })
}

pub(super) fn password_retirement_proof(
    id: &str,
    raw: &str,
    state: &EditStorageState,
    codec: Option<&SecretCodec>,
) -> Result<String, String> {
    let config = serde_json::from_str(raw).map_err(|error| error.to_string())?;
    let config = crate::connection::connection_password_retirement_context(config);
    let mut target = serde_json::to_value(config).map_err(|error| error.to_string())?;
    stable_json(&mut target);
    let mut credentials = Vec::with_capacity(state.secrets.len());
    for (key, plaintext, encrypted) in &state.secrets {
        let secret = match encrypted.as_deref().filter(|value| !value.is_empty()) {
            Some(encrypted) => {
                codec.ok_or_else(|| "KEY_PROVIDER_UNAVAILABLE".to_owned())?.decrypt(id, key, encrypted)?
            }
            None => plaintext.clone(),
        };
        credentials.push((key, secret));
    }
    sign(&("password-retirement", id, target, credentials))
}

fn sign(proof: &impl serde::Serialize) -> Result<String, String> {
    // Include the actual stored credentials in the condition without exposing
    // them or allowing the client to guess a legacy plaintext value offline.
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    let key = KEY.get_or_init(|| {
        let mut key = [0; 32];
        key[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        key[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        key
    });
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("valid connection edit key");
    let proof = serde_json::to_vec(proof).map_err(|error| error.to_string())?;
    mac.update(&proof);
    Ok(format!("{:x}", mac.finalize().into_bytes()))
}

pub(super) fn load_row(conn: &Connection, id: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT config_json FROM connections WHERE id = ?1", [id], |row| row.get(0))
        .optional()
        .map_err(|error| error.to_string())
}

pub(super) fn check_conditions(
    conn: &Connection,
    settings: &Map<String, Value>,
    configs: &[ConnectionConfig],
    removed: &[String],
    conditions: &ConnectionSaveConditions,
) -> Result<(), String> {
    let conflict = || CONFLICT.to_string();
    let upserts = configs.iter().map(|config| config.id.as_str()).collect::<HashSet<_>>();
    let deletes = removed.iter().map(String::as_str).collect::<HashSet<_>>();
    let expected_upserts =
        conditions.updates.keys().chain(&conditions.creates).map(String::as_str).collect::<HashSet<_>>();
    if upserts.len() != configs.len()
        || deletes.len() != removed.len()
        || expected_upserts.len() != conditions.updates.len() + conditions.creates.len()
        || upserts != expected_upserts
        || !upserts.is_disjoint(&deletes)
        || deletes != conditions.deletes.keys().map(String::as_str).collect()
        || conditions.inheritance.keys().any(|id| !upserts.contains(id.as_str()))
    {
        return Err(conflict());
    }
    for (id, expected) in conditions.updates.iter().chain(&conditions.deletes) {
        let Some(expected) = expected else { return Err(conflict()) };
        let raw = load_row(conn, id)?.ok_or_else(conflict)?;
        if edit_version(conn, settings, id, &raw)?.revision != *expected {
            return Err(conflict());
        }
    }
    for id in &conditions.creates {
        if load_row(conn, id)?.is_some() {
            return Err(conflict());
        }
    }
    Ok(())
}
