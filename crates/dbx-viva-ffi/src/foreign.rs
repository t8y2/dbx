//! Connections from the files of Navicat, DBeaver and DataGrip. What an import takes from
//! them is what `navicatImport.ts`, `dbeaverImport.ts` and `datagripImport.ts` take.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

use aes::cipher::{BlockDecryptMut, KeyIvInit, block_padding::Pkcs7};
use percent_encoding::percent_decode_str;
use quick_xml::Decoder;
use quick_xml::events::{BytesStart, Event};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use url::{Url, form_urlencoded};
use uuid::Uuid;

/// The program that wrote a file.
#[derive(Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Source {
    #[default]
    Dbx,
    Navicat,
    Dbeaver,
    Datagrip,
}

/// What was in a file. Connections are numbered, so that they have the same IDs when the
/// file is read again.
#[derive(Default)]
pub(crate) struct Found {
    pub connections: Vec<Value>,
    pub layout: Option<Value>,
    /// A connection had no user name, and has the usual one of its database.
    pub guessed_users: bool,
}

#[derive(Clone, Copy)]
struct Kind {
    database: &'static str,
    profile: &'static str,
    label: &'static str,
    port: u16,
    user: &'static str,
}

const JDBC: Kind = kind("jdbc", "jdbc", "JDBC", 0, "");

const fn kind(
    database: &'static str,
    profile: &'static str,
    label: &'static str,
    port: u16,
    user: &'static str,
) -> Kind {
    Kind { database, profile, label, port, user }
}

/// What the programs call a database, with the initials of those that do (Navicat,
/// DBeaver, dataGrip). A name that is looked for in a longer text is found in this order.
const KINDS: &[(&str, &str, Kind)] = &[
    ("mysql", "NBG", kind("mysql", "mysql", "MySQL", 3306, "root")),
    ("mariadb", "NBG", kind("mysql", "mariadb", "MariaDB", 3306, "root")),
    ("postgres", "NBG", kind("postgres", "postgres", "PostgreSQL", 5432, "postgres")),
    ("postgresql", "NBG", kind("postgres", "postgres", "PostgreSQL", 5432, "postgres")),
    ("cloudberry", "B", kind("postgres", "cloudberry", "Apache Cloudberry", 5432, "postgres")),
    ("opentenbase", "B", kind("postgres", "opentenbase", "OpenTenBase", 11000, "opentenbase")),
    ("sqlite", "NBG", kind("sqlite", "sqlite", "SQLite", 0, "")),
    ("sqlserver", "NBG", kind("sqlserver", "sqlserver", "SQL Server", 1433, "sa")),
    ("mssql", "NBG", kind("sqlserver", "sqlserver", "SQL Server", 1433, "sa")),
    ("jtds", "G", kind("sqlserver", "sqlserver", "SQL Server", 1433, "sa")),
    ("oracle", "NBG", kind("oracle", "oracle", "Oracle", 1521, "system")),
    ("redis", "NG", kind("redis", "redis", "Redis", 6379, "")),
    ("db2", "B", kind("db2", "db2", "IBM DB2", 50000, "db2inst1")),
    ("clickhouse", "NBG", kind("clickhouse", "clickhouse", "ClickHouse", 8123, "default")),
    ("duckdb", "BG", kind("duckdb", "duckdb", "DuckDB", 0, "")),
    ("mongo", "NBG", kind("mongodb", "mongodb", "MongoDB", 27017, "")),
    ("mongodb", "NBG", kind("mongodb", "mongodb", "MongoDB", 27017, "")),
    ("redshift", "BG", kind("redshift", "redshift", "Redshift", 5439, "awsuser")),
    ("elasticsearch", "BG", kind("elasticsearch", "elasticsearch", "Elasticsearch", 9200, "")),
    ("easysearch", "BG", kind("easysearch", "easysearch", "Easysearch", 9200, "")),
    ("doris", "B", kind("doris", "doris", "Doris", 9030, "root")),
    ("starrocks", "B", kind("starrocks", "starrocks", "StarRocks", 9030, "root")),
    ("dameng", "NB", kind("dameng", "dm", "达梦 Dameng", 5236, "SYSDBA")),
    ("dm", "NB", kind("dameng", "dm", "达梦 Dameng", 5236, "SYSDBA")),
    ("cassandra", "G", kind("cassandra", "cassandra", "Cassandra", 9042, "")),
    ("bigquery", "G", kind("bigquery", "bigquery", "BigQuery", 443, "")),
    ("cockroach", "G", kind("postgres", "cockroachdb", "CockroachDB", 26257, "root")),
    ("cockroachdb", "G", kind("postgres", "cockroachdb", "CockroachDB", 26257, "root")),
    ("h2", "G", kind("h2", "h2", "H2", 9092, "sa")),
    ("snowflake", "NG", kind("snowflake", "snowflake", "Snowflake", 443, "")),
    ("kingbase", "NG", kind("kingbase", "kingbase", "KingbaseES", 54321, "SYSTEM")),
    ("kingbase8", "G", kind("kingbase", "kingbase", "KingbaseES", 54321, "SYSTEM")),
    ("gaussdb", "B", kind("gaussdb", "gaussdb", "GaussDB", 5432, "gaussdb")),
    ("gaussdb", "N", kind("gaussdb", "gaussdb", "GaussDB", 8000, "root")),
    ("oceanbase", "N", kind("oceanbase-oracle", "oceanbase", "OceanBase", 2883, "root")),
    ("kwdb", "B", kind("kwdb", "kwdb", "KWDB", 26257, "root")),
    ("opengauss", "B", kind("gaussdb", "opengauss", "openGauss", 5432, "gaussdb")),
    ("questdb", "B", kind("questdb", "questdb", "QuestDB", 8812, "questdb")),
    ("influxdb", "B", kind("influxdb", "influxdb", "InfluxDB", 8086, "")),
    ("jdbcx", "B", kind("jdbc", "jdbcx", "JDBCX", 0, "")),
];

fn named(program: char, name: &str) -> Option<Kind> {
    KINDS.iter().find(|(key, programs, _)| programs.contains(program) && *key == name).map(|found| found.2)
}

fn mentioned(program: char, text: &str) -> Option<Kind> {
    KINDS.iter().find(|(key, programs, _)| programs.contains(program) && text.contains(key)).map(|found| found.2)
}

/// Read the file of another program, with those beside it that belong to it.
pub(crate) fn read(source: Source, path: &Path) -> Result<Found, String> {
    let beside = |name: &str| std::fs::read(path.with_file_name(name)).ok();
    match source {
        Source::Dbx => Err("Not a file of another program".into()),
        Source::Navicat => navicat(&text_of(path)?),
        Source::Dbeaver => {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            let credentials = match name.strip_prefix("data-sources-") {
                Some(rest) => format!("credentials-config-{rest}"),
                None => "credentials-config.json".into(),
            };
            dbeaver(&text_of(path)?, beside(&credentials).as_deref())
        }
        Source::Datagrip => {
            let folder =
                std::fs::read_dir(path.parent().unwrap_or(Path::new("."))).map_err(|error| error.to_string())?;
            let mut files = HashMap::new();
            for entry in folder.flatten() {
                files.insert(entry.file_name().to_string_lossy().to_lowercase(), entry.path());
            }
            let picked = path.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
            let names = ["datasources.xml", "datasources.local.xml", "db-forest-config.xml"];
            let shared = files.get(names[0]).filter(|_| names.contains(&picked.as_str())).ok_or(
                "Please select dataSources.xml (required), and optionally dataSources.local.xml / db-forest-config.xml",
            )?;
            let optional = |name| files.get(name).and_then(|path| text_of(path).ok()).unwrap_or_default();
            Ok(datagrip(&text_of(shared)?, &optional(names[1]), &optional(names[2])))
        }
    }
}

/// The text of a file. Navicat 17 on macOS writes UTF-16, with a byte order mark or not.
pub(crate) fn text_of(path: &Path) -> Result<String, String> {
    Ok(decode(&std::fs::read(path).map_err(|error| error.to_string())?))
}

fn decode(bytes: &[u8]) -> String {
    let nulls = |odd: usize| bytes.iter().take(64).skip(odd).step_by(2).filter(|byte| **byte == 0).count();
    let (even, odd) = (nulls(0), nulls(1));
    let wide = |of: fn([u8; 2]) -> u16| {
        String::from_utf16_lossy(&bytes.chunks_exact(2).map(|pair| of([pair[0], pair[1]])).collect::<Vec<_>>())
    };
    let text = match bytes {
        [0xff, 0xfe, ..] => wide(u16::from_le_bytes),
        [0xfe, 0xff, ..] => wide(u16::from_be_bytes),
        _ if odd > 0 && odd >= even => wide(u16::from_le_bytes),
        _ if even > 0 => wide(u16::from_be_bytes),
        _ => String::from_utf8_lossy(bytes).into_owned(),
    };
    text.strip_prefix('\u{feff}').unwrap_or(&text).to_string()
}

#[derive(Default)]
struct Node {
    tag: String,
    attributes: Vec<(String, String)>,
    children: Vec<Node>,
    text: String,
}

impl Node {
    fn attribute(&self, name: &str) -> &str {
        self.attributes.iter().find(|(key, _)| key == name).map_or("", |(_, value)| value.trim())
    }

    fn content(&self) -> String {
        let text: String = self.children.iter().map(Node::content).collect();
        (self.text.clone() + &text).trim().to_string()
    }

    /// The nodes below this one, in the order of the file.
    fn below(&self) -> Vec<&Node> {
        self.children.iter().flat_map(|child| std::iter::once(child).chain(child.below())).collect()
    }

    fn all<'a>(&'a self, tag: &str) -> Vec<&'a Node> {
        self.below().into_iter().filter(|node| node.tag == tag).collect()
    }

    fn text_at(&self, tag: &str) -> String {
        self.all(tag).first().map(|node| node.content()).unwrap_or_default()
    }
}

/// The document as a node that has the outermost element.
fn parse_xml(text: &str) -> Option<Node> {
    fn open(start: &BytesStart, decoder: Decoder) -> Option<Node> {
        let mut node = Node { tag: String::from_utf8_lossy(start.name().as_ref()).into(), ..Node::default() };
        for attribute in start.attributes() {
            let attribute = attribute.ok()?;
            let name = String::from_utf8_lossy(attribute.key.as_ref()).into_owned();
            node.attributes.push((name, attribute.decode_and_unescape_value(decoder).ok()?.into_owned()));
        }
        Some(node)
    }
    let mut reader = quick_xml::Reader::from_str(text);
    let mut path = vec![Node::default()];
    loop {
        match reader.read_event().ok()? {
            Event::Start(start) => path.push(open(&start, reader.decoder())?),
            Event::Empty(start) => path.last_mut()?.children.push(open(&start, reader.decoder())?),
            Event::End(_) => {
                let node = path.pop()?;
                path.last_mut()?.children.push(node);
            }
            Event::Text(text) => path.last_mut()?.text.push_str(&text.unescape().ok()?),
            Event::CData(text) => path.last_mut()?.text.push_str(&String::from_utf8_lossy(&text)),
            Event::Eof => break,
            _ => {}
        }
    }
    let document = path.pop()?;
    (path.is_empty() && document.children.len() == 1).then_some(document)
}

/// The connections of a file as they are found, each one once.
#[derive(Default)]
struct Collection {
    found: Found,
    seen: HashSet<String>,
    folders: Vec<String>,
}

impl Collection {
    /// Add a connection, or not when there is one with the same name and address.
    fn add(&mut self, mut connection: Value, folder: &str) -> bool {
        let identity = ["name", "db_type", "host", "port", "database", "connection_string"].map(|key| &connection[key]);
        if !self.seen.insert(json!(identity).to_string()) {
            return false;
        }
        connection["id"] = format!("__dbx_import_{}", self.found.connections.len()).into();
        self.found.connections.push(connection);
        self.folders.push(folder.to_string());
        true
    }

    /// Finish with the groups that the paths of the connections and of the program name.
    fn finish(mut self, declared: Vec<String>) -> Found {
        #[derive(Default)]
        struct Group {
            children: Vec<Result<usize, Value>>, // another group, or a connection
        }
        let mut groups = vec![Group::default()];
        let mut names = Vec::new();
        let mut known: HashMap<String, usize> = HashMap::new();
        let mut place = |groups: &mut Vec<Group>, path: &str| {
            let (mut parent, mut whole) = (0, String::new());
            for name in path.split('/').filter(|name| !name.is_empty()) {
                whole = format!("{whole}/{name}");
                parent = *known.entry(whole.clone()).or_insert_with(|| {
                    let new = groups.len();
                    groups.push(Group::default());
                    groups[parent].children.push(Ok(new));
                    names.push(json!({"id": Uuid::new_v4().to_string(), "name": name, "collapsed": false}));
                    new
                });
            }
            parent
        };
        for path in declared {
            place(&mut groups, &path);
        }
        for (connection, path) in self.found.connections.iter().zip(&self.folders) {
            let group = place(&mut groups, path);
            groups[group].children.push(Err(json!({"type": "connection", "id": connection["id"]})));
        }
        fn entries(groups: &[Group], names: &[Value], of: usize) -> Vec<Value> {
            let entry = |child: &Result<usize, Value>| match child {
                Ok(group) => {
                    json!({"type": "group", "id": names[group - 1]["id"], "children": entries(groups, names, *group)})
                }
                Err(connection) => connection.clone(),
            };
            groups[of].children.iter().map(entry).collect()
        }
        if !names.is_empty() {
            self.found.layout = Some(json!({"order": entries(&groups, &names, 0), "groups": names}));
        }
        self.found
    }
}

/// A connection with what every import sets.
fn connection(kind: Kind, name: &str, host: &str, port: u16, database: &str) -> Value {
    let mut fields = json!({
        "name": name, "db_type": kind.database, "driver_profile": kind.profile, "driver_label": kind.label,
        "host": host, "port": if port > 0 { port } else { kind.port }, "username": "", "password": "",
        "url_params": "", "color": "", "ssl": false, "transport_layers": [], "jdbc_driver_paths": [],
        "connect_timeout_secs": 10, "query_timeout_secs": 60,
    });
    if !database.is_empty() {
        fields["database"] = database.into();
    }
    fields
}

fn first<const N: usize>(values: [&str; N]) -> String {
    values.into_iter().map(str::trim).find(|value| !value.is_empty()).unwrap_or_default().to_string()
}

fn plain(text: &str) -> String {
    text.to_lowercase().chars().filter(char::is_ascii_alphanumeric).collect()
}

/// A port, or 0 for what is none.
fn port(text: &str) -> u16 {
    text.trim().parse().unwrap_or(0)
}

fn percent_decoded(text: &str) -> String {
    percent_decode_str(text).decode_utf8().map_or_else(|_| text.to_string(), |text| text.into_owned())
}

/// Decrypt what a program encrypted with a key that is the same everywhere. Anything that
/// cannot be decrypted is as if it was not there.
fn decrypt(key: &[u8; 16], iv: &[u8], data: &[u8]) -> Option<String> {
    let mut data = data.to_vec();
    let cipher = cbc::Decryptor::<aes::Aes128>::new_from_slices(key, iv).ok()?;
    Some(String::from_utf8_lossy(cipher.decrypt_padded_mut::<Pkcs7>(&mut data).ok()?).into_owned())
}

// Navicat

struct Entry<'a> {
    tag: &'a str,
    values: HashMap<String, String>,
    members: Vec<(String, u16)>, // of a MongoDB replica set
}

impl Entry<'_> {
    fn any(&self, keys: &[&str]) -> &str {
        any(&self.values, keys)
    }

    fn flag(&self, keys: &[&str]) -> Option<bool> {
        let value = self.any(keys).to_lowercase();
        (!value.is_empty()).then(|| ["1", "true", "yes", "y", "on", "checked"].contains(&value.as_str()))
    }

    fn secret(&self, keys: &[&str]) -> String {
        let text = self.any(keys);
        let digit = |at: usize| text.get(at..at + 2).and_then(|pair| u8::from_str_radix(pair, 16).ok());
        let bytes: Option<Vec<u8>> = (0..text.len()).step_by(2).map(digit).collect();
        bytes.and_then(|bytes| decrypt(b"libcckeylibcckey", b"libcciv libcciv ", &bytes)).unwrap_or_default()
    }
}

/// The first of some values that is there. The keys are plain already.
fn any<'a>(values: &'a HashMap<String, String>, keys: &[&str]) -> &'a str {
    keys.iter()
        .filter_map(|key| values.get(*key))
        .map(|value| value.trim())
        .find(|value| !value.is_empty())
        .unwrap_or("")
}

fn attributes(node: &Node) -> HashMap<String, String> {
    node.attributes.iter().map(|(name, value)| (plain(name), value.clone())).collect()
}

const NAME: &[&str] = &["name", "connectionname", "connname", "caption", "title"];
const HOST: &[&str] = &["host", "server", "hostname", "serverhost", "address"];
const FILE: &[&str] = &[
    "databasefile",
    "databasefilename",
    "filename",
    "path",
    "databasepath",
    "dbpath",
    "dbfile",
    "sqlitefile",
    "sqlitepath",
    "database",
    "databasename",
];

fn navicat(text: &str) -> Result<Found, String> {
    let document = parse_xml(text).ok_or("Invalid Navicat connection file")?;
    let mut collection = Collection::default();
    for node in document.below() {
        if let Some(connection) = navicat_connection(&navicat_entry(node)) {
            collection.add(connection, "");
        }
    }
    Ok(collection.finish(Vec::new()))
}

/// What a node says of itself, in attributes, in nodes with a text, or in nodes with a
/// name and a value.
fn navicat_entry(node: &Node) -> Entry<'_> {
    let mut entry = Entry { tag: &node.tag, values: attributes(node), members: Vec::new() };
    for child in &node.children {
        let (tag, own) = (plain(&child.tag), attributes(child));
        if tag == "member" {
            let host = any(&own, &["hostname", "host", "address"]);
            if !host.is_empty() {
                let port = Some(port(any(&own, &["port"]))).filter(|port| *port > 0).unwrap_or(27017);
                entry.members.push((host.into(), port));
            }
            continue;
        }
        let key = any(&own, &["name", "key", "property", "field"]);
        let value = first([any(&own, &["value", "val", "text", "data"]), &child.content()]);
        if !key.is_empty() && !value.is_empty() {
            entry.values.insert(plain(key), value);
        }
        let text = child.text.trim();
        if child.children.is_empty() && !text.is_empty() && entry.values.get(&tag).is_none_or(String::is_empty) {
            entry.values.insert(tag.clone(), text.into());
        }
        entry.values.extend(own.into_iter().map(|(name, value)| (tag.clone() + &name, value)));
    }
    entry
}

fn navicat_connection(entry: &Entry) -> Option<Value> {
    let (name, host, file) = (entry.any(NAME), entry.any(HOST), entry.any(FILE));
    let marked = entry.any(&["conntype", "databasetype", "driver", "connectiontype", "type"]);
    if ["member", "advance"].contains(&plain(entry.tag).as_str())
        || name.is_empty() && host.is_empty() && file.is_empty()
        || marked.is_empty() && host.is_empty() && file.is_empty()
    {
        return None;
    }
    let kind_name = plain(entry.any(&["conntype", "databasetype", "driver", "dbtype", "connectiontype", "type"]));
    let given = port(entry.any(&["port", "serverport"]));
    let usual = navicat_kind(if kind_name.is_empty() { plain(entry.tag) } else { kind_name.clone() }, given)?;
    let provider = entry.any(&["serviceprovider"]).to_lowercase();
    let kind = if provider.contains("oceanbase") && (kind_name.contains("oracle") || usual.database == "oracle") {
        self::kind("oceanbase-oracle", "oceanbase-oracle", "OceanBase Oracle Mode", 2883, usual.user)
    } else if provider.contains("oceanbase") {
        self::kind("mysql", "oceanbase", "OceanBase", 2883, usual.user)
    } else if provider.contains("gaussdb") || provider.contains("huaweicloudgauss") {
        self::kind("gaussdb", "gaussdb", "GaussDB", 8000, usual.user)
    } else {
        usual
    };

    let sqlite = kind.database == "sqlite";
    let file = if sqlite { file } else { "" };
    // OceanBase finds the database by the user name, and Navicat writes ORCL for it.
    let database = match kind.database {
        "sqlite" | "oceanbase-oracle" => "",
        _ => entry.any(&["database", "databasename", "initialdatabase", "servicename", "sid", "schema"]),
    };
    let address = first([file, host, if sqlite { "" } else { "127.0.0.1" }]);
    let name = first([name, entry.any(&["host", "server", "hostname"]), file, kind.label]);
    let mut fields = connection(kind, &name, &address, given, database);
    let user = first([entry.any(&["user", "username", "uid"]), usual.user]);
    let password = entry.secret(&["password"]);
    let alive = entry.flag(&["keepalive", "usekeepalive", "enablekeepalive"]) != Some(false);
    let seconds: u64 = entry.any(&["keepaliveinterval", "keepalivetime"]).parse().unwrap_or(0);
    fields["keepalive_interval_secs"] = if alive { seconds } else { 0 }.into();
    if ["oracle", "oceanbase-oracle"].contains(&kind.database) {
        let sid = !entry.any(&["sid"]).is_empty();
        fields["oracle_connection_type"] = if sid { "sid" } else { "service_name" }.into();
    }
    if let Some(tunnel) = navicat_tunnel(entry) {
        fields["transport_layers"] = json!([tunnel]);
    }
    // The host is only a placeholder for a replica set, whose members are listed.
    if let Some((host, port)) = entry.members.first().filter(|_| kind.database == "mongodb") {
        let database = entry.any(&["advancedatabase", "database", "databasename"]);
        fields["host"] = host.as_str().into();
        fields["port"] = (*port).into();
        fields["database"] = if database.is_empty() { Value::Null } else { database.into() };
        fields["connection_string"] = mongo_url(entry, &user, &password, database).into();
    }
    fields["username"] = user.into();
    fields["password"] = password.into();
    Some(fields)
}

fn navicat_kind(name: String, port: u16) -> Option<Kind> {
    let code = |name: &str| match name {
        "1" => "mysql",
        "2" => "postgres",
        "3" => "sqlite",
        "4" => "oracle",
        "5" => "mariadb",
        "7" => "sqlserver",
        "8" => "mongodb",
        "9" => "redis",
        _ => "",
    };
    if let Some(kind) = named('N', code(&name)).or_else(|| mentioned('N', &name)) {
        return Some(kind);
    }
    let usual = [
        ("redis", 6379),
        ("mongodb", 27017),
        ("postgres", 5432),
        ("mysql", 3306),
        ("sqlserver", 1433),
        ("oracle", 1521),
    ];
    if ["http", "https", "ftp", "sftp", "ssh"].contains(&name.as_str()) {
        return None;
    }
    usual.iter().find(|(_, usual)| *usual == port).and_then(|(name, _)| named('N', name))
}

/// The SSH tunnel of a connection. One without a host or a user would only be in the way.
fn navicat_tunnel(entry: &Entry) -> Option<Value> {
    let on = entry.flag(&["ssh", "usessh", "sshenabled", "enablessh", "usesshtunnel", "sshtunnelenabled"]);
    let host = entry.any(&["sshhost", "sshtunnelhost", "tunnelhost"]);
    let user = entry.any(&["sshusername", "sshuser", "sshtunnelusername", "tunnelusername"]);
    if on != Some(true) || host.is_empty() || user.is_empty() {
        return None;
    }
    let method = plain(entry.any(&[
        "sshauthenmethod",
        "sshauthmethod",
        "sshauthenticationmethod",
        "sshauthentication",
        "sshauthtype",
    ]));
    let path = entry.any(&["sshprivatekey", "sshkeyfile", "sshkeypath", "sshidentityfile", "sshtunnelprivatekey"]);
    let port = Some(port(entry.any(&["sshport", "sshtunnelport", "tunnelport"]))).filter(|port| *port > 0);
    let mut layer = json!({
        "type": "ssh", "id": Uuid::new_v4().to_string(), "enabled": true, "host": host, "user": user,
        "port": port.unwrap_or(22), "password": "", "key_path": "", "key_passphrase": "", "auth_method": "password",
    });
    if method.contains("key") || !method.contains("password") && !path.is_empty() {
        layer["auth_method"] = "key".into();
        layer["key_path"] = path.into();
        layer["key_passphrase"] =
            entry.secret(&["sshpassphrase", "sshkeypassphrase", "sshprivatekeypassphrase"]).into();
    } else {
        layer["password"] = entry.secret(&["sshpassword", "sshtunnelpassword"]).into();
    }
    Some(layer)
}

fn mongo_url(entry: &Entry, user: &str, password: &str, database: &str) -> String {
    let encode = |text: &str| form_urlencoded::byte_serialize(text.as_bytes()).collect::<String>().replace('+', "%20");
    let srv = entry.flag(&["usesrvrecord", "srvrecord"]) == Some(true);
    let hosts = entry.members.iter().map(|(host, port)| match host {
        host if host.contains(':') => format!("[{host}]:{port}"),
        host => format!("{host}:{port}"),
    });
    // The names of an SRV record have no port.
    let hosts = if srv { encode(&entry.members[0].0) } else { hosts.collect::<Vec<_>>().join(",") };
    let user = if user.is_empty() { String::new() } else { format!("{}:{}@", encode(user), encode(password)) };
    let database = if database.is_empty() { String::new() } else { format!("/{}", encode(database)) };

    let mut params = form_urlencoded::Serializer::new(String::new());
    let mut add = |name: &str, value: &str| {
        if !value.is_empty() {
            params.append_pair(name, value);
        }
    };
    add("replicaSet", entry.any(&["replicasetname", "replicaset"]));
    add("authSource", entry.any(&["authsource"]));
    let mechanism = entry.any(&["authmechanism"]).to_uppercase();
    // What Navicat calls a password is for the driver to negotiate.
    if !["PASSWORD", "DEFAULT", "NONE", "SCRAM"].contains(&mechanism.as_str()) {
        add("authMechanism", &mechanism);
    }
    let mut preference = entry.any(&["readpreference"]).chars();
    let preference: String = preference.next().into_iter().flat_map(char::to_lowercase).chain(preference).collect();
    if !preference.eq_ignore_ascii_case("primary") {
        add("readPreference", &preference);
    }
    for (name, key) in [("retryWrites", "retrywrites"), ("retryReads", "retryreads")] {
        add(name, &entry.flag(&[key]).map(|on| on.to_string()).unwrap_or_default());
    }
    if entry.flag(&["ssl", "usessl"]) == Some(true) {
        add("tls", "true");
    }
    let params = params.finish();
    let query = if params.is_empty() { params } else { format!("?{params}") };
    format!("mongodb{}://{user}{hosts}{database}{query}", if srv { "+srv" } else { "" })
}

// JDBC addresses

#[derive(Default)]
struct Address {
    host: String,
    port: u16,
    database: String,
    user: String,
    password: String,
    params: String,
    sid: bool,
}

/// The addresses of SQL Server, Oracle and SQLite, which are not URLs. The rest of a URL
/// is read by its program.
fn special_address(url: &str) -> Option<Address> {
    static SQL_SERVER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^sqlserver://([^;:/]+)(?::(\d+))?(?:;(.*))?").unwrap());
    static ORACLE_LOGIN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^oracle:thin:([^/@:]+)(?::([^@]+)|/([^@]+))?@").unwrap());
    static ORACLE_SERVICE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^oracle:thin:@//([^:/]+)(?::(\d+))?/([^?]+)").unwrap());
    static ORACLE_SID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^oracle:thin:@([^:/]+)(?::(\d+))?:([^?]+)").unwrap());
    let mut address = Address::default();
    if let Some(found) = SQL_SERVER.captures(url) {
        let group = |at| found.get(at).map_or("", |group| group.as_str());
        (address.host, address.port) = (group(1).into(), port(group(2)));
        for (name, value) in group(3).split(';').filter_map(|part| part.split_once('=')) {
            match name.to_lowercase().as_str() {
                "databasename" | "database" => address.database = value.into(),
                "user" | "username" | "uid" => address.user = value.into(),
                "password" | "pwd" => address.password = value.into(),
                _ => {}
            }
        }
        return Some(address);
    }
    let mut rest = url.to_string();
    if let Some(found) = ORACLE_LOGIN.captures(url) {
        address.user = percent_decoded(&found[1]);
        address.password = found.get(2).or(found.get(3)).map_or(String::new(), |found| percent_decoded(found.as_str()));
        rest = format!("oracle:thin:@{}", &url[found[0].len()..]);
    }
    let service = ORACLE_SERVICE.captures(&rest);
    address.sid = service.is_none();
    let found = service.or_else(|| ORACLE_SID.captures(&rest))?;
    address.host = found[1].into();
    address.port = found.get(2).map_or(0, |found| port(found.as_str()));
    address.database = found[3].into();
    Some(address)
}

fn without_prefix<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    text.get(..prefix.len()).filter(|start| start.eq_ignore_ascii_case(prefix)).map(|_| &text[prefix.len()..])
}

// DBeaver

fn dbeaver(text: &str, credentials: Option<&[u8]>) -> Result<Found, String> {
    const KEY: [u8; 16] = [186, 187, 74, 159, 119, 74, 184, 83, 201, 108, 45, 101, 61, 254, 84, 74];
    let file: Value = serde_json::from_str(text).map_err(|error| error.to_string())?;
    let credentials: Value = credentials
        .filter(|bytes| bytes.len() > 16)
        .and_then(|bytes| decrypt(&KEY, &bytes[..16], &bytes[16..]))
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    let mut collection = Collection::default();
    let listed = ["connections", "dataSources", "datasources"].iter().find_map(|key| file.get(key)).unwrap_or(&file);
    let mut add = |id: String, entry: &Value| {
        if !id.is_empty() && entry.is_object() {
            collection.add(dbeaver_connection(&id, entry, &credentials), &string(&entry["folder"]));
        }
    };
    for entry in listed.as_array().into_iter().flatten() {
        add(first([&string(&entry["id"]), &string(&entry["uuid"]), &string(&entry["name"])]), entry);
    }
    for (id, entry) in listed.as_object().into_iter().flatten() {
        add(first([&string(&entry["id"]), id]), entry);
    }
    let mut folders = Vec::new();
    let mut declare = |name: &str, folder: &Value| {
        let parent = string(&folder["parent"]);
        folders.push(if parent.is_empty() { name.to_string() } else { format!("{parent}/{name}") });
    };
    file["folders"].as_array().into_iter().flatten().for_each(|folder| declare(&string(&folder["name"]), folder));
    file["folders"].as_object().into_iter().flatten().for_each(|(name, folder)| declare(name, folder));
    Ok(collection.finish(folders))
}

/// A value as a text. Ports are numbers in some files and texts in others.
fn string(value: &Value) -> String {
    match value {
        Value::String(text) => text.trim().into(),
        Value::Null => String::new(),
        value => value.to_string(),
    }
}

fn dbeaver_connection(id: &str, entry: &Value, credentials: &Value) -> Value {
    static CLASS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z_$][\w$]*(\.[a-zA-Z_$][\w$]*)+$").unwrap());
    let none = Map::new();
    let config = entry["configuration"].as_object().unwrap_or(&none);
    let at = |key: &str| config.get(key).map(string).unwrap_or_default();
    let (url, driver) = (at("url"), string(&entry["driver"]));
    let kind = dbeaver_kind(entry, &url, &driver);
    let address = dbeaver_address(&url);
    let given = [at("port"), at("host-port")].iter().map(|text| port(text)).find(|port| *port > 0);
    let database = first([&at("database"), &at("database-name"), &at("schema"), &address.database]);
    let sqlite = kind.database == "sqlite";
    let host = first([&at("host"), &at("host-name"), &address.host, if sqlite { &database } else { "127.0.0.1" }]);
    let database = if sqlite { "" } else { &database };
    let label = if kind.database == "jdbc" && kind.profile == "jdbc" {
        first([&driver, kind.label])
    } else {
        kind.label.into()
    };
    let name = first([&string(&entry["name"]), database, &host, &label]);

    let mut fields = connection(kind, &name, &host, given.unwrap_or(address.port), database);
    let (secret, inline) = (&credentials[id]["#connection"], config.get("credentials").unwrap_or(&Value::Null));
    let user = [&secret["user"], &secret["username"], &inline["user"], &inline["username"]].map(string);
    let password = [&secret["password"], &inline["password"]].map(string);
    fields["username"] = first([&user[0], &user[1], &user[2], &user[3], &at("user"), &address.user, kind.user]).into();
    fields["password"] = first([&password[0], &password[1], &at("password"), &address.password]).into();
    fields["driver_label"] = label.into();
    fields["url_params"] = address.params.into();
    fields["color"] = first([&at("color"), &at("connection-color")]).into();
    if kind.database == "oracle" {
        fields["oracle_connection_type"] = if address.sid { "sid" } else { "service_name" }.into();
    }
    if ["jdbc", "mongodb"].contains(&kind.database) && !url.is_empty() {
        fields["connection_string"] = url.into();
    }
    if kind.database == "jdbc" {
        let usual = match kind.profile {
            "jdbcx" => "io.github.jdbcx.WrappedDriver",
            // What DBeaver calls its own drivers is not a class.
            _ if CLASS.is_match(&driver) => &driver,
            _ => "",
        };
        let class = first([&at("driver-class"), usual]);
        if !class.is_empty() {
            fields["jdbc_driver_class"] = class.into();
        }
    }
    fields
}

fn dbeaver_kind(entry: &Value, url: &str, driver: &str) -> Kind {
    let provider = plain(&string(&entry["provider"]));
    if without_prefix(url, "jdbcx:").is_some() {
        return named('B', "jdbcx").unwrap_or(JDBC);
    }
    if without_prefix(url, "jdbc:xugu:").is_some() {
        return kind("xugu", "xugu", "虚谷 XuguDB", 5138, "");
    }
    if let Some(kind) = named('B', &provider).filter(|kind| kind.profile == "opentenbase") {
        return kind;
    }
    let all = [&provider, &plain(driver), &plain(url), &plain(&string(&entry["name"]))].map(String::as_str).join(" ");
    named('B', &plain(driver)).or_else(|| mentioned('B', &all)).unwrap_or(JDBC)
}

fn dbeaver_address(url: &str) -> Address {
    let url = without_prefix(url, "jdbc:").unwrap_or(url);
    if let Some(address) = special_address(url) {
        return address;
    }
    if let Some(path) = without_prefix(url, "sqlite:") {
        return Address { host: path.into(), ..Address::default() };
    }
    let Ok(url) = Url::parse(url) else { return Address::default() };
    Address {
        host: url.host_str().unwrap_or_default().into(),
        port: url.port().unwrap_or(0),
        database: url.path().trim_start_matches('/').split('/').next().unwrap_or_default().into(),
        user: percent_decoded(url.username()),
        password: percent_decoded(url.password().unwrap_or_default()),
        params: url.query().unwrap_or_default().into(),
        sid: false,
    }
}

// DataGrip

#[derive(Default)]
struct DataSource {
    id: String,
    name: String,
    driver: String,
    url: String,
    class: String,
    user: String,
    product: String,
    group: String,
}

fn datagrip(shared: &str, local: &str, forest: &str) -> Found {
    let mut sources: Vec<DataSource> = Vec::new();
    for (text, is_local) in [(shared, false), (local, true)] {
        let Some(document) = parse_xml(text) else { continue };
        for node in document.all("data-source") {
            let id = node.attribute("uuid");
            if id.is_empty() {
                continue;
            }
            let at = sources.iter().position(|source| source.id == id).unwrap_or_else(|| {
                sources.push(DataSource { id: id.into(), ..DataSource::default() });
                sources.len() - 1
            });
            let source = &mut sources[at];
            source.name = first([&source.name, node.attribute("name")]);
            source.user = first([&datagrip_user(node), &source.user]);
            if is_local {
                source.product = node.all("database-info").first().map_or("", |info| info.attribute("product")).into();
                continue;
            }
            source.driver = node.text_at("driver-ref");
            source.url = node.text_at("jdbc-url");
            source.class = node.text_at("jdbc-driver");
            source.group = first([node.attribute("group"), node.attribute("group-name")]);
        }
    }
    let paths = datagrip_groups(forest);
    let mut collection = Collection::default();
    let mut guessed_users = false;
    for source in sources.iter().filter(|source| !source.url.is_empty()) {
        let kind = datagrip_kind(source);
        // A driver of the user that is not known would be a connection that cannot be used.
        if source.driver.is_empty() && kind.database == "jdbc" {
            continue;
        }
        let address = datagrip_address(without_prefix(&source.url, "jdbc:").unwrap_or(&source.url).trim());
        let host = first([&address.host, if kind.database == "sqlite" { "" } else { "127.0.0.1" }]);
        let label = if kind.database == "jdbc" { first([&source.class, kind.label]) } else { kind.label.into() };
        let name = first([&source.name, &source.id]);
        let mut fields = connection(kind, &name, &host, address.port, &address.database);
        let user = first([&source.user, &address.user]);
        let guessed = user.is_empty() && !kind.user.is_empty();
        fields["username"] = first([&user, kind.user]).into();
        fields["password"] = address.password.into();
        fields["driver_label"] = label.into();
        if kind.database == "oracle" {
            fields["oracle_connection_type"] = if address.sid { "sid" } else { "service_name" }.into();
        }
        if ["jdbc", "mongodb"].contains(&kind.database) {
            fields["connection_string"] = without_prefix(&source.url, "jdbc:").unwrap_or(&source.url).into();
        }
        if kind.database == "jdbc" && !source.class.is_empty() {
            fields["jdbc_driver_class"] = source.class.as_str().into();
        }
        if collection.add(fields, paths.get(&source.id).unwrap_or(&source.group)) {
            guessed_users |= guessed;
        }
    }
    let folders = collection.folders.clone();
    Found { guessed_users, ..collection.finish(folders) }
}

fn datagrip_kind(source: &DataSource) -> Kind {
    let url = without_prefix(&source.url, "jdbc:").unwrap_or_default();
    let protocol = url.split([':', '/']).next().unwrap_or_default().to_lowercase();
    named('G', &source.driver.split('.').next().unwrap_or_default().to_lowercase())
        .or_else(|| mentioned('G', &source.product.to_lowercase().replace(' ', "")))
        .or_else(|| named('G', &protocol))
        .or_else(|| mentioned('G', &source.class.to_lowercase()))
        .unwrap_or(JDBC)
}

/// The user name of a data source, which versions and drivers keep in different places.
fn datagrip_user(node: &Node) -> String {
    const NAMES: [&str; 3] = ["user-name", "username", "user"];
    let within = |node: &Node| {
        let (texts, attributes) = (NAMES.map(|name| node.text_at(name)), NAMES.map(|name| node.attribute(name)));
        (first(texts.each_ref().map(String::as_str)), first(attributes))
    };
    let (text, attribute) = within(node);
    let property = node.all("property").into_iter().map(|property| {
        let user = ["user", "username", "user-name", "user_name"]
            .contains(&property.attribute("name").to_lowercase().as_str());
        if user {
            first([property.attribute("value"), property.attribute("text"), &property.content()])
        } else {
            String::new()
        }
    });
    let property = property.into_iter().find(|user| !user.is_empty()).unwrap_or_default();
    let nested = ["database-info", "auth", "credentials", "auth-provider"].map(|tag| {
        let (text, attribute) = node.all(tag).first().map(|node| within(node)).unwrap_or_default();
        first([&attribute, &text])
    });
    first([&text, &attribute, &property, &nested[0], &nested[1], &nested[2], &nested[3]])
}

fn datagrip_address(url: &str) -> Address {
    if let Some(address) = special_address(url) {
        return address;
    }
    let mut address = Address::default();
    for scheme in ["sqlite:", "duckdb:"] {
        if let Some(path) = without_prefix(url, scheme) {
            let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_else(|_| "~".into());
            address.host = path.split('?').next().unwrap_or_default().replace("$USER_HOME$", &home);
            address.database = if scheme == "duckdb:" { address.host.clone() } else { String::new() };
            return address;
        }
    }
    if let Some(rest) = without_prefix(url, "bigquery://") {
        let mut parts = rest.split(';');
        address.host = parts.next().unwrap_or_default().into();
        for (name, value) in parts.filter_map(|part| part.split_once('=')) {
            if ["projectid", "project"].contains(&name.to_lowercase().as_str()) {
                address.database = value.into();
            }
        }
        return address;
    }
    let Some((_, rest)) = url.split_once("://") else { return address };
    let (rest, params) = rest.split_once('?').unwrap_or((rest, ""));
    let (authority, database) = rest.split_once('/').unwrap_or((rest, ""));
    let (login, hosts) = authority.rsplit_once('@').unwrap_or(("", authority));
    let (user, password) = login.split_once(':').unwrap_or((login, ""));
    let params: Vec<_> = form_urlencoded::parse(params.as_bytes()).into_owned().collect();
    let param = |names: &[&str]| {
        let value = |name: &&str| params.iter().find(|(key, value)| key == name && !value.is_empty());
        names.iter().find_map(value).map(|(_, value)| value.clone()).unwrap_or_default()
    };
    address.user = first([&percent_decoded(user), &param(&["user", "username", "user-name", "userName", "uid"])]);
    address.password = percent_decoded(password);
    if address.password.is_empty() {
        address.password = param(&["password", "pwd"]);
    }
    address.database = database.into();
    let host = hosts.split(',').next().unwrap_or_default();
    let (host, number) = match host.strip_prefix('[').and_then(|host| host.split_once(']')) {
        Some((host, rest)) => (host, rest.strip_prefix(':').unwrap_or_default()),
        None => host.rsplit_once(':').filter(|(host, _)| !host.is_empty()).unwrap_or((host, "")),
    };
    (address.host, address.port) = (host.into(), port(number));
    address
}

/// The path of groups of each data source, of versions that keep them in a file of their
/// own: lines with number, parent, ID and name, first of groups and then of data sources.
fn datagrip_groups(text: &str) -> HashMap<String, String> {
    let data = parse_xml(text).map(|document| document.text_at("data")).unwrap_or_default();
    let mut groups: HashMap<&str, (&str, &str)> = HashMap::new();
    let mut paths = HashMap::new();
    let mut in_groups = true;
    for line in data.lines().map(str::trim) {
        if line.len() >= 8 && line.chars().all(|c| c == '-') {
            in_groups = false;
        }
        let mut parts = line.splitn(4, ':');
        let (Some(number), Some(parent), Some(id)) = (parts.next(), parts.next(), parts.next()) else { continue };
        let name = parts.next().unwrap_or_default().trim_start_matches(['\u{200b}', '\u{feff}']).trim();
        if in_groups && !name.is_empty() {
            groups.insert(number, (parent, name));
        } else if !in_groups {
            let (mut path, mut at, mut seen) = (Vec::new(), parent, HashSet::new());
            while let Some((parent, name)) = groups.get(at).filter(|_| seen.insert(at)) {
                path.insert(0, *name);
                at = parent;
            }
            if !path.is_empty() {
                paths.insert(id.to_string(), path.join("/"));
            }
        }
    }
    paths
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `expected.json` is what the importers of the web client make of the same files.
    #[test]
    fn the_files_of_other_programs_give_what_the_web_client_takes() {
        let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/imports");
        let expected: Value = serde_json::from_str(&text_of(&folder.join("expected.json")).unwrap()).unwrap();
        for (name, source, file) in [
            ("navicat", Source::Navicat, "connections.ncx"),
            ("dbeaver", Source::Dbeaver, "dbeaver/data-sources.json"),
            ("datagrip", Source::Datagrip, "datagrip/dataSources.xml"),
        ] {
            let mut found = read(source, &folder.join(file)).unwrap();
            let expected = &expected[name];
            for (index, connection) in found.connections.iter_mut().enumerate() {
                serde_json::from_value::<dbx_core::models::connection::ConnectionConfig>(connection.clone()).unwrap();
                let fields = connection.as_object_mut().unwrap();
                assert_eq!(fields.remove("id").unwrap(), format!("__dbx_import_{index}"));
                fields.retain(|_, value| !value.is_null());
                for layer in fields["transport_layers"].as_array_mut().unwrap() {
                    layer.as_object_mut().unwrap().remove("id");
                }
                assert_eq!(*connection, expected["connections"][index]);
            }
            assert_eq!(found.connections.len(), expected["connections"].as_array().unwrap().len());
            assert_eq!(found.guessed_users, expected["guessed"] == true);
            fn named(entries: &Value, groups: &Value) -> Value {
                let name = |id: &Value| {
                    groups.as_array().unwrap().iter().find(|group| group["id"] == *id).unwrap()["name"].clone()
                };
                let entry = |entry: &Value| match entry["type"].as_str() {
                    Some("group") => json!({name(&entry["id"]).as_str().unwrap(): named(&entry["children"], groups)}),
                    _ => entry["id"].as_str().unwrap().rsplit('_').next().unwrap().parse::<u64>().unwrap().into(),
                };
                entries.as_array().unwrap().iter().map(entry).collect()
            }
            let order = found.layout.map_or(Value::Null, |layout| named(&layout["order"], &layout["groups"]));
            assert_eq!(order, expected["order"]);
        }
    }

    #[test]
    fn a_wide_file_is_read() {
        let text = "<Connections/>";
        let wide: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert_eq!(decode(&wide), text);
        assert_eq!(
            decode(&[&[0xfe, 0xff][..], &text.encode_utf16().flat_map(u16::to_be_bytes).collect::<Vec<_>>()].concat()),
            text
        );
        assert_eq!(decode("\u{feff}é".as_bytes()), "é");
    }

    #[test]
    fn the_type_of_a_navicat_connection_is_not_read_from_a_version() {
        assert_eq!(navicat_kind("mysql8".into(), 0).unwrap().profile, "mysql");
        assert_eq!(navicat_kind("8".into(), 0).unwrap().profile, "mongodb");
    }
}
