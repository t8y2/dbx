//! Connections in a file, to take them to another DBX. The files are those of the web
//! client: `connectionConfigTransfer.ts` decides what is in one and what an import takes
//! from it, and `configCrypto.ts` encrypts it. Secrets are only in an encrypted file.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Write;
use std::path::Path;
use std::sync::LazyLock;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, TransportLayerConfig};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::Sha256;
use url::form_urlencoded;
use uuid::Uuid;

use crate::connections::{ConnectionSummary, editor_settings, store};
use crate::foreign::{self, Found, Source};
use crate::session::{Session, configured};
use crate::settings::EDITOR_SETTINGS;
use crate::timeouts::TIMEOUTS;

const WRONG_PASSPHRASE: &str = "Wrong passphrase or corrupted file";
const ITERATIONS: u32 = 100_000;

#[derive(Deserialize)]
pub(crate) struct Export {
    path: String,
    ids: Vec<String>,
    /// None writes a file that anyone can read, without the secrets.
    #[serde(default)]
    passphrase: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct Import {
    path: String,
    #[serde(default)]
    passphrase: Option<String>,
    /// The connections to take, of a file that was looked at before.
    #[serde(default)]
    ids: Vec<String>,
    #[serde(default)]
    source: Source,
}

/// What is in a file, for the user to choose from.
#[derive(Serialize)]
pub(crate) struct Contents {
    /// The file needs a passphrase, and the rest is empty.
    encrypted: bool,
    connections: Vec<ConnectionSummary>,
    layout: Option<Value>,
}

#[derive(Serialize)]
pub(crate) struct Imported {
    connections: Vec<ConnectionSummary>,
    /// The groups the connections were in, by the IDs that they have here.
    layout: Option<Value>,
    guessed_users: bool,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Bundle {
    connections: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    layout: Option<Value>,
    tunnel_profiles: Vec<Value>,
    #[serde(skip)]
    guessed_users: bool,
}

#[derive(Serialize, Deserialize)]
struct Encrypted {
    format: String,
    version: u32,
    salt: String,
    iv: String,
    data: String,
}

impl Session {
    pub(crate) fn export_bundle(&self, request: Export) -> Result<(), String> {
        self.run(move |state| async move {
            let settings = editor_settings(&state).await?;
            let mut connections = Vec::new();
            let saved = state.storage.load_connections().await?;
            for id in &request.ids {
                let mut config = match saved.iter().find(|config| config.id == *id) {
                    Some(config) => config.clone(),
                    None => configured(&state, id).await?, // given for this run and not saved
                };
                let mut follows = Vec::new();
                for timeout in &TIMEOUTS {
                    if timeout.follows(&settings, &config.id) {
                        *timeout.of(&mut config) = timeout.global(&settings);
                        follows.push(timeout.inherit());
                    }
                }
                let mut fields = serde_json::to_value(config).map_err(|error| error.to_string())?;
                follows.into_iter().for_each(|field| fields[field] = true.into());
                connections.push(fields);
            }
            let used: HashSet<&str> = connections.iter().flat_map(profile_ids).collect();
            let mut profiles = Vec::new();
            for profile in state.storage.load_tunnel_profiles().await? {
                let profile = serde_json::to_value(profile).map_err(|error| error.to_string())?;
                if profile["id"].as_str().is_some_and(|id| used.contains(id)) {
                    profiles.push(profile);
                }
            }
            let stored = state.storage.load_sidebar_layout().await?;
            let layout = arranged(stored.as_ref(), &request.ids.iter().map(|id| (id.as_str(), id.as_str())).collect());
            let mut bundle =
                Bundle { connections, layout: Some(layout), tunnel_profiles: profiles, guessed_users: false };
            let text = match &request.passphrase {
                Some(passphrase) => {
                    let text = serde_json::to_string(&bundle).map_err(|error| error.to_string())?;
                    serde_json::to_string_pretty(&encrypt(&text, passphrase)?)
                }
                None => {
                    bundle.connections.iter_mut().for_each(scrub);
                    bundle.tunnel_profiles.iter_mut().for_each(scrub_layer);
                    serde_json::to_string_pretty(&bundle)
                }
            };
            write(&request.path, &text.map_err(|error| error.to_string())?)
        })
    }

    pub(crate) fn open_bundle(&self, request: Import) -> Result<Contents, String> {
        let Some(bundle) = read(&request)? else {
            return Ok(Contents { encrypted: true, connections: Vec::new(), layout: None });
        };
        let connections = configs(&bundle)?.iter().map(ConnectionSummary::from).collect();
        Ok(Contents { encrypted: false, connections, layout: bundle.layout })
    }

    /// Add the chosen connections of a file, with new IDs. One that is here already, by
    /// its name and address, is left out and only placed in its group.
    pub(crate) fn import_bundle(&self, request: Import) -> Result<Imported, String> {
        let bundle = read(&request)?.ok_or(WRONG_PASSPHRASE)?;
        self.run(move |state| async move { import(&state, bundle, &request.ids).await })
    }
}

async fn import(state: &AppState, bundle: Bundle, chosen: &[String]) -> Result<Imported, String> {
    let identity = |config: &ConnectionConfig| (config.name.clone(), config.host.clone(), config.port);
    let mut known: HashMap<_, _> =
        state.storage.load_connections().await?.iter().map(|config| (identity(config), config.id.clone())).collect();
    let mut sources = HashSet::new();
    let mut ids = HashMap::new();
    let mut new = Vec::new();
    for (fields, mut config) in bundle.connections.iter().zip(configs(&bundle)?) {
        if !chosen.contains(&config.id) {
            continue;
        }
        if !sources.insert(config.id.clone()) {
            return Err("The file has two connections with the same ID".into());
        }
        let source = config.id.clone();
        if let Some(duplicate) = known.get(&identity(&config)) {
            ids.insert(source, duplicate.clone());
            continue;
        }
        config.id = Uuid::new_v4().to_string();
        known.insert(identity(&config), config.id.clone());
        ids.insert(source, config.id.clone());
        new.push((fields, config));
    }

    let mut profiles = state.storage.load_tunnel_profiles().await?;
    let before = profiles.len();
    let mut taken: BTreeSet<String> = profiles.iter().map(|profile| profile_id(profile).to_string()).collect();
    let mut renamed: HashMap<String, String> = HashMap::new();
    for (_, config) in &mut new {
        for layer in &mut config.transport_layers {
            let reference = reference(layer);
            let source = reference.clone();
            if source.is_empty() {
                continue;
            }
            if !renamed.contains_key(&source) {
                let Some(profile) = bundle.tunnel_profiles.iter().find(|profile| profile["id"] == source.as_str())
                else {
                    // An ID that is not in the file could be that of another profile here.
                    reference.clear();
                    continue;
                };
                let id = if taken.contains(&source) { Uuid::new_v4().to_string() } else { source.clone() };
                let mut profile = profile.clone();
                profile["id"] = id.clone().into();
                profiles.push(serde_json::from_value(profile).map_err(|error| error.to_string())?);
                taken.insert(id.clone());
                renamed.insert(source.clone(), id);
            }
            reference.clone_from(&renamed[&source]);
        }
    }
    if profiles.len() > before {
        state.storage.save_tunnel_profiles(&profiles).await?;
    }

    let _guard = EDITOR_SETTINGS.lock().await;
    let mut settings = editor_settings(state).await?;
    let saved = settings.clone();
    for (fields, config) in &mut new {
        for timeout in &TIMEOUTS {
            // A file from before these flags has the numbers only.
            let follows = fields[timeout.inherit()] == true;
            timeout.set_follows(&mut settings, &config.id, follows);
            if follows {
                *timeout.of(config) = timeout.global(&settings);
            }
        }
    }
    let new: Vec<_> = new.into_iter().map(|(_, config)| config).collect();
    store(state, &new).await?;
    if settings != saved {
        state.storage.save_editor_settings(&Value::Object(settings)).await?;
    }
    let ids = ids.iter().map(|(source, id)| (source.as_str(), id.as_str())).collect();
    Ok(Imported {
        connections: new.iter().map(ConnectionSummary::from).collect(),
        layout: bundle.layout.as_ref().map(|layout| arranged(Some(layout), &ids)),
        guessed_users: bundle.guessed_users,
    })
}

/// The connections of a file. One without an ID gets one that is the same each time.
fn configs(bundle: &Bundle) -> Result<Vec<ConnectionConfig>, String> {
    let mut configs = Vec::new();
    for (index, fields) in bundle.connections.iter().enumerate() {
        let mut fields = fields.clone();
        if fields["id"].as_str().unwrap_or_default().trim().is_empty() {
            fields["id"] = format!("__dbx_import_{index}").into();
        }
        configs.push(serde_json::from_value(fields).map_err(|error| format!("Connection {}: {error}", index + 1))?);
    }
    Ok(configs)
}

fn profile_id(profile: &TransportLayerConfig) -> &str {
    match profile {
        TransportLayerConfig::Ssh(layer) => &layer.id,
        TransportLayerConfig::Proxy(layer) => &layer.id,
        TransportLayerConfig::HttpTunnel(layer) => &layer.id,
    }
}

fn reference(layer: &mut TransportLayerConfig) -> &mut String {
    match layer {
        TransportLayerConfig::Ssh(layer) => &mut layer.profile_id,
        TransportLayerConfig::Proxy(layer) => &mut layer.profile_id,
        TransportLayerConfig::HttpTunnel(layer) => &mut layer.profile_id,
    }
}

fn layers(connection: &Value) -> impl Iterator<Item = &Value> {
    connection["transport_layers"].as_array().into_iter().flatten()
}

fn profile_ids(connection: &Value) -> impl Iterator<Item = &str> {
    layers(connection).filter_map(|layer| layer["profile_id"].as_str()).filter(|id| !id.is_empty())
}

/// The part of a layout with some connections, under the IDs they are given. Groups that
/// have none of them are left out.
fn arranged(layout: Option<&Value>, ids: &HashMap<&str, &str>) -> Value {
    fn keep(
        entries: &Value,
        ids: &HashMap<&str, &str>,
        seen: &mut HashSet<String>,
        used: &mut HashSet<String>,
    ) -> Vec<Value> {
        let mut kept = Vec::new();
        for entry in entries.as_array().into_iter().flatten() {
            let id = entry["id"].as_str().unwrap_or_default();
            if entry["type"] == "connection" {
                if let Some(id) = ids.get(id).filter(|id| seen.insert((**id).into())) {
                    kept.push(json!({"type": "connection", "id": id}));
                }
                continue;
            }
            let old: Value = entry["connectionIds"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|id| json!({"type": "connection", "id": id}))
                .collect();
            let children = keep(entry.get("children").unwrap_or(&old), ids, seen, used);
            if !children.is_empty() && used.insert(id.into()) {
                kept.push(json!({"type": "group", "id": id, "children": children}));
            }
        }
        kept
    }
    let (mut seen, mut used) = (HashSet::new(), HashSet::new());
    let layout = layout.unwrap_or(&Value::Null);
    let order = keep(&layout["order"], ids, &mut seen, &mut used);
    let groups: Vec<_> = layout["groups"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|group| group["id"].as_str().is_some_and(|id| used.contains(id)))
        .collect();
    json!({"groups": groups, "order": order})
}

/// Take everything secret out of a connection, for a file that anyone can read.
fn scrub(connection: &mut Value) {
    let Some(fields) = connection.as_object_mut() else { return };
    // The connection has to ask for the password that the file does not have.
    if fields.get("password").and_then(Value::as_str).is_some_and(|password| !password.is_empty()) {
        fields.insert("save_password".into(), false.into());
    }
    let database_type = fields.get("db_type").and_then(Value::as_str).unwrap_or_default().to_string();
    let params = fields.get("url_params").and_then(Value::as_str).map(str::to_string);
    if let Some(params) = params {
        match scrub_params(&params, database_type == "sqlserver") {
            Some(params) => fields.insert("url_params".into(), params.into()),
            None => fields.remove("url_params"),
        };
    }
    let oracle = tns(fields)
        .filter(|_| database_type == "oracle" && fields.get("oracle_connection_type") == Some(&json!("tns")));
    fields.remove("connection_string");
    if let Some(oracle) = oracle {
        fields.insert("connection_string".into(), oracle.into());
    }
    fields.remove("init_script");
    fields.insert("password".into(), "".into());
    fields.insert("redis_sentinel_password".into(), "".into());
    fields.insert("connection_secrets".into(), json!({}));
    if let Some(layers) = fields.get_mut("transport_layers").and_then(Value::as_array_mut) {
        layers.iter_mut().for_each(scrub_layer);
    }
    if let Some(config) = fields.get_mut("external_config") {
        scrub_config(config);
    }
}

fn scrub_layer(layer: &mut Value) {
    let Some(fields) = layer.as_object_mut() else { return };
    for secret in ["password", "key_passphrase", "token"] {
        if let Some(value) = fields.get_mut(secret) {
            *value = "".into();
        }
    }
}

fn scrub_config(value: &mut Value) {
    static SECRET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("(?i)password|passphrase|secret|token|api[_-]?key|clientsecret|accesstoken|privatekey").unwrap()
    });
    match value {
        Value::Array(values) => values.iter_mut().for_each(scrub_config),
        Value::Object(fields) => {
            for (key, child) in fields {
                if SECRET.is_match(key) {
                    *child = if child.is_string() { "".into() } else { Value::Null };
                    continue;
                }
                scrub_config(child);
                if key == "auth" && child["kind"] == "apiKey" {
                    child["value"] = "".into();
                }
            }
        }
        _ => {}
    }
}

/// Parameters without the values of the secret ones. SQL Server separates them with
/// semicolons too, and can have either in braces; one that does not close its braces can
/// hide a secret, so that all are dropped.
fn scrub_params(params: &str, sql_server: bool) -> Option<String> {
    let mut parts = vec![String::new()];
    let mut braces = false;
    for c in params.chars() {
        match c {
            '{' | '}' if sql_server => braces = c == '{',
            '&' if !braces => parts.push(String::new()),
            ';' if sql_server && !braces => parts.push(String::new()),
            _ => {}
        }
        parts.last_mut()?.push(c);
    }
    if braces {
        return None;
    }
    let scrubbed = parts.iter().map(|part| {
        let Some((name, _)) = part.split_once('=') else { return part.clone() };
        let plain: String = name.trim_start_matches(['?', '&', ';']).trim().to_lowercase().replace(['_', '-'], "");
        let secret = ["password", "passphrase", "secret", "token", "apikey", "privatekey"]
            .iter()
            .any(|word| plain.contains(word));
        if secret || sql_server && plain == "pwd" { format!("{name}=") } else { part.clone() }
    });
    Some(scrubbed.collect())
}

/// The connection string of an Oracle alias, put together again from the alias and the
/// directory that explains it. Anything else in one can be a credential.
fn tns(fields: &Map<String, Value>) -> Option<String> {
    const PREFIX: &str = "jdbc:oracle:thin:@";
    let text = fields.get("connection_string")?.as_str()?.trim();
    let target = text.get(PREFIX.len()..).filter(|_| text.to_lowercase().starts_with(PREFIX))?;
    if target.starts_with('(') || target.starts_with("//") || target.contains(':') {
        return None;
    }
    let (alias, query) = target.split_once('?')?;
    let alias = format!("a={}", alias.replace('+', "%2B"));
    let (_, alias) = form_urlencoded::parse(alias.as_bytes()).next()?;
    let (_, directory) = form_urlencoded::parse(query.as_bytes()).find(|(name, _)| name == "TNS_ADMIN")?;
    let encode = |text: &str| form_urlencoded::byte_serialize(text.trim().as_bytes()).collect::<String>();
    if alias.trim().is_empty() || directory.trim().is_empty() {
        return None;
    }
    Some(format!("{PREFIX}{}?TNS_ADMIN={}", encode(&alias).replace('+', "%20"), encode(&directory)))
}

/// Read a file, or tell with None that it needs a passphrase.
fn read(request: &Import) -> Result<Option<Bundle>, String> {
    let path = Path::new(&request.path);
    let text = foreign::text_of(path)?;
    // A file of Navicat is known by what is in it, and is taken for one of DBX too.
    let source = match request.source {
        Source::Dbx if text.trim_start().starts_with('<') => Source::Navicat,
        source => source,
    };
    if source != Source::Dbx {
        let Found { connections, layout, guessed_users } = foreign::read(source, path)?;
        return Ok(Some(Bundle { connections, layout, guessed_users, ..Bundle::default() }));
    }
    let mut value: Value = serde_json::from_str(&text).map_err(|error| error.to_string())?;
    if value["format"] == "dbx-encrypted" {
        let Some(passphrase) = &request.passphrase else { return Ok(None) };
        let encrypted = serde_json::from_value(value).map_err(|_| WRONG_PASSPHRASE)?;
        value = serde_json::from_str(&decrypt(&encrypted, passphrase)?).map_err(|_| WRONG_PASSPHRASE)?;
    }
    if value.is_array() {
        value = json!({ "connections": value });
    }
    // Only a list of connections has to be there. What else does not fit is not taken.
    let connections = value["connections"].as_array().cloned().unwrap_or_default();
    let layout =
        value.get("layout").filter(|layout| layout["groups"].is_array() && layout["order"].is_array()).cloned();
    let tunnel_profiles = value["tunnelProfiles"].as_array().cloned().unwrap_or_default();
    Ok(Some(Bundle { connections, layout, tunnel_profiles, guessed_users: false }))
}

/// Write a file that only the user can read, in place of one that is there.
fn write(path: &str, text: &str) -> Result<(), String> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path).map_err(|error| error.to_string())?;
    file.write_all(text.as_bytes()).map_err(|error| error.to_string())
}

fn cipher(passphrase: &str, salt: &[u8]) -> Aes256Gcm {
    let mut key = [0; 32];
    pbkdf2::pbkdf2_hmac::<Sha256>(passphrase.as_bytes(), salt, ITERATIONS, &mut key);
    Aes256Gcm::new(&key.into())
}

fn encrypt(text: &str, passphrase: &str) -> Result<Encrypted, String> {
    let (mut salt, mut iv) = ([0; 16], [0; 12]);
    getrandom::fill(&mut salt).map_err(|error| error.to_string())?;
    getrandom::fill(&mut iv).map_err(|error| error.to_string())?;
    let data = cipher(passphrase, &salt)
        .encrypt(Nonce::from_slice(&iv), text.as_bytes())
        .map_err(|_| "Failed to export connections")?;
    Ok(Encrypted {
        format: "dbx-encrypted".into(),
        version: 1,
        salt: BASE64.encode(salt),
        iv: BASE64.encode(iv),
        data: BASE64.encode(data),
    })
}

fn decrypt(file: &Encrypted, passphrase: &str) -> Result<String, String> {
    let decode = |text: &str| BASE64.decode(text).map_err(|_| WRONG_PASSPHRASE.to_string());
    let (salt, iv, data) = (decode(&file.salt)?, decode(&file.iv)?, decode(&file.data)?);
    if file.version != 1 || iv.len() != 12 {
        return Err(WRONG_PASSPHRASE.into());
    }
    let text =
        cipher(passphrase, &salt).decrypt(Nonce::from_slice(&iv), data.as_ref()).map_err(|_| WRONG_PASSPHRASE)?;
    String::from_utf8(text).map_err(|_| WRONG_PASSPHRASE.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_the_web_client_encrypted_can_be_read() {
        // The one of the web server's tests, which a browser made.
        let file = Encrypted {
            format: "dbx-encrypted".into(),
            version: 1,
            salt: "AAECAwQFBgcICQoLDA0ODw==".into(),
            iv: "EBESExQVFhcYGRob".into(),
            data: "sCyBTex9XqcCCH5mOyJcF/UN9kpnMp+t0VeEtGrJBMt+QyR85kYhUWezuC9yEhM5jF0=".into(),
        };
        assert_eq!(decrypt(&file, "passphrase").unwrap(), r#"{"connections":[{"name":"local"}]}"#);
        assert_eq!(decrypt(&file, "another"), Err(WRONG_PASSPHRASE.into()));
    }

    #[test]
    fn a_plain_file_has_no_secrets() {
        let mut connection = json!({
            "db_type": "sqlserver", "password": "p1", "save_password": true, "init_script": "SET p2",
            "url_params": "a=1;Pwd=p3&trust={x;y};client-secret=p4", "connection_string": "jdbc:x?password=p5",
            "redis_sentinel_password": "p6", "connection_secrets": {"k": "p7"},
            "transport_layers": [
                {"type": "ssh", "password": "p8", "key_passphrase": "p9", "key_path": "/key"},
                {"type": "http_tunnel", "token": "p10"},
            ],
            "external_config": {"apiKey": "p11", "list": [{"accessToken": {"a": "p12"}}], "auth": {"kind": "apiKey", "value": "p13"}, "url": "u"},
        });
        scrub(&mut connection);
        let text = connection.to_string();
        assert!((1..=13).all(|n| !text.contains(&format!("p{n}"))), "{text}");
        assert_eq!(connection["url_params"], "a=1;Pwd=&trust={x;y};client-secret=");
        assert_eq!(connection["save_password"], false);
        assert_eq!(connection["transport_layers"][0]["key_path"], "/key");
        assert_eq!(connection["external_config"]["url"], "u");
        assert_eq!(scrub_params("a={b;password=c", true), None);
    }

    #[test]
    fn an_oracle_alias_keeps_its_directory_and_nothing_else() {
        let mut connection = json!({"db_type": "oracle", "oracle_connection_type": "tns",
            "connection_string": "jdbc:oracle:thin:@prod%20db?TNS_ADMIN=/etc/oracle&%70assword=p1"});
        scrub(&mut connection);
        assert_eq!(connection["connection_string"], "jdbc:oracle:thin:@prod%20db?TNS_ADMIN=%2Fetc%2Foracle");
        connection["connection_string"] = "jdbc:oracle:thin:u/p@//host:1521/x".into();
        scrub(&mut connection);
        assert_eq!(connection.get("connection_string"), None);
    }

    fn open(name: &str) -> (Session, std::path::PathBuf) {
        let state_dir = std::env::temp_dir().join(format!("dbx-viva-{name}-{}", std::process::id()));
        let options = json!({"stateDir": &state_dir, "connections": []});
        (Session::open(serde_json::from_value(options).unwrap()).unwrap(), state_dir)
    }

    fn request<T: serde::de::DeserializeOwned>(value: Value) -> T {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn connections_travel_with_their_groups_profiles_and_secrets() {
        let (session, state_dir) = open("export");
        let profile = json!({"type": "ssh", "id": "bastion", "name": "Bastion", "host": "b", "port": 22, "user": "ops",
            "password": "tortoise-lamp-8", "key_path": "", "key_passphrase": ""});
        session.save_tunnel_profiles(request(json!({"profiles": [profile]}))).unwrap();
        for id in ["a", "b"] {
            let connection = json!({"id": id, "name": id, "db_type": "postgres", "host": "db", "port": 5432, "username": "u",
                "password": "tortoise-lamp-9", "transport_layers": [{"type": "ssh", "id": "hop", "profile_id": "bastion", "host": "",
                    "port": 22, "user": "", "password": "", "key_path": "", "key_passphrase": ""}]});
            session.save_connection(request(json!({"config": connection, "follows": ["query"]}))).unwrap();
        }
        session
            .save_groups(request(json!({"layout": {"groups": [{"id": "g", "name": "Team", "collapsed": false}],
                "order": [{"type": "connection", "id": "b"}, {"type": "group", "id": "g", "children": [{"type": "connection", "id": "a"}]}]}})))
            .unwrap();
        let path = |name: &str| state_dir.join(name).to_str().unwrap().to_string();
        let (plain, secret) = (path("plain.json"), path("secret.json"));
        session.export_bundle(request(json!({"path": &plain, "ids": ["a"]}))).unwrap();
        session
            .export_bundle(request(json!({"path": &secret, "ids": ["a", "b"], "passphrase": "open sesame"})))
            .unwrap();
        for file in [&plain, &secret] {
            assert!(!std::fs::read_to_string(file).unwrap().contains("tortoise"));
        }
        assert!(session.open_bundle(request(json!({"path": &secret}))).unwrap().encrypted);
        assert_eq!(session.open_bundle(request(json!({"path": &plain}))).unwrap().connections.len(), 1);

        let (other, other_dir) = open("import");
        let wanted = json!({"path": &secret, "ids": ["a"], "passphrase": "open sesame"});
        let imported = other.import_bundle(request(wanted.clone())).unwrap();
        let layout = imported.layout.unwrap();
        let id = layout["order"][0]["children"][0]["id"].as_str().unwrap().to_string();
        assert_eq!(
            (layout["groups"][0]["name"].as_str(), layout["order"].as_array().unwrap().len()),
            (Some("Team"), 1)
        );
        let stored = other.run(|state| async move { state.storage.load_connections().await }).unwrap();
        assert_eq!(
            (stored.len(), stored[0].id.as_str(), stored[0].password.as_str()),
            (1, id.as_str(), "tortoise-lamp-9")
        );
        let profiles = other.tunnel_profiles().unwrap();
        let TransportLayerConfig::Ssh(profile) = &profiles[0] else { panic!("another profile") };
        assert_eq!(profile.password, "tortoise-lamp-8");
        let settings = other.run(|state| async move { editor_settings(&state).await }).unwrap();
        assert!(TIMEOUTS[1].follows(&settings, &id) && !TIMEOUTS[0].follows(&settings, &id));
        // Once more brings nothing new, and finds the connection for its group.
        let again = other.import_bundle(request(wanted)).unwrap();
        assert!(again.connections.is_empty());
        assert_eq!(again.layout.unwrap()["order"][0]["children"][0]["id"], id.as_str());
        session.close();
        other.close();
        let _ = (std::fs::remove_dir_all(state_dir), std::fs::remove_dir_all(other_dir));
    }
}
