//! Redis: what the key browser, its value viewer and its console ask of a server. It calls
//! what the web server's `/redis` routes call, with the same checks before a write.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use dbx_core::connection::AppState;
use dbx_core::db::DatabaseInfo;
use dbx_core::db::redis_driver::{
    self, RedisBlob, RedisCollectionPage, RedisCommandResult, RedisCommandSafety, RedisDatabaseInfo, RedisKeyMetadata,
    RedisKeysExpiryResult, RedisNodeEndpoint, RedisScanResult, RedisSlowlogEntry, RedisStreamConsumer,
    RedisStreamGroup, RedisStreamPage, RedisStreamPendingPage, RedisTransfer, RedisTransferResult, RedisValue,
};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::redis_ops::{self as redis, ListPushSide, RedisValueScanRequest, RedisValueScanUpdate};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use serde_json::value::RawValue;
use tokio::sync::watch;

use crate::history::{self, record_command};
use crate::methods::with;
use crate::session::{Session, Target, configured};
use crate::tasks::Task;
use crate::tree::shows_database;

/// A logical database of a connection. Requests flatten it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Place {
    connection_id: String,
    #[serde(default)]
    db: u32,
}

/// A key, by its bytes in Base64.
#[derive(Deserialize)]
struct Key {
    #[serde(flatten)]
    at: Place,
    key: String,
}

#[derive(Deserialize)]
struct Keys {
    #[serde(flatten)]
    at: Place,
    keys: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scan {
    #[serde(flatten)]
    at: Place,
    cursor: u64,
    pattern: String,
    count: usize,
    max_iterations: usize,
    /// Read the type and the expiry of each key along with its name.
    include_types: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pattern {
    #[serde(flatten)]
    at: Place,
    pattern: String,
}

#[derive(Deserialize)]
struct Search {
    id: String,
}

#[derive(Deserialize)]
struct Metadata {
    #[serde(flatten)]
    keys: Keys,
    /// Read the start of strings too.
    #[serde(default)]
    previews: bool,
}

#[derive(Deserialize)]
struct Read {
    #[serde(flatten)]
    key: Key,
    /// How much of a string to read, in bytes.
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct More {
    #[serde(flatten)]
    key: Key,
    key_type: String,
    cursor: u64,
    count: usize,
    filter: Option<String>,
    sort_direction: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entries {
    #[serde(flatten)]
    key: Key,
    cursor: Option<String>,
    #[serde(default)]
    newest_first: bool,
}

/// The consumers of a group of a stream, or what is pending for one of them.
#[derive(Deserialize)]
struct Group {
    #[serde(flatten)]
    key: Key,
    group: String,
    consumer: Option<String>,
    cursor: Option<String>,
}

#[derive(Deserialize)]
struct Edit {
    #[serde(flatten)]
    key: Key,
    change: Change,
}

/// A change of one key.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Change {
    SetString {
        value: String,
    },
    SetJson {
        value: String,
    },
    Delete,
    Rename {
        to: String,
    },
    /// A TTL that is not positive removes the expiry.
    Ttl {
        ttl: i64,
    },
    ExpireAt {
        at: i64,
    },
    SetField {
        field: String,
        value: String,
    },
    RemoveField {
        field: String,
    },
    UpdateField {
        from: String,
        field: String,
        value: String,
    },
    FieldTtl {
        field: String,
        ttl: i64,
    },
    FieldExpireAt {
        field: String,
        at: i64,
    },
    Push {
        value: String,
        side: Option<String>,
    },
    SetItem {
        index: i64,
        value: String,
    },
    RemoveItem {
        index: i64,
    },
    AddMember {
        member: String,
    },
    RemoveMember {
        member: String,
    },
    /// The score is text, as serde reads no fraction inside a tagged enum when numbers keep
    /// their digits.
    AddScored {
        member: String,
        score: String,
    },
    RemoveScored {
        member: String,
    },
    UpdateScored {
        from: String,
        expected_score: String,
        member: String,
        score: String,
    },
    AddEntry {
        id: String,
        fields: Vec<(String, String)>,
    },
}

impl Change {
    /// What a read-only connection says it blocked, in the words of the web server.
    fn action(&self) -> &'static str {
        match self {
            Self::SetString { .. } => "SET",
            Self::SetJson { .. } => "JSON.SET",
            Self::Delete => "Delete key",
            Self::Rename { .. } => "RENAMENX",
            Self::Ttl { .. } => "EXPIRE",
            Self::ExpireAt { .. } => "EXPIREAT",
            Self::SetField { .. } => "HSET",
            Self::RemoveField { .. } => "HDEL",
            Self::UpdateField { .. } => "Atomic hash field update",
            Self::FieldTtl { .. } => "HEXPIRE",
            Self::FieldExpireAt { .. } => "HEXPIREAT",
            Self::Push { .. } => "LPUSH",
            Self::SetItem { .. } => "LSET",
            Self::RemoveItem { .. } => "LREM",
            Self::AddMember { .. } => "SADD",
            Self::RemoveMember { .. } => "SREM",
            Self::AddScored { .. } => "ZADD",
            Self::RemoveScored { .. } => "ZREM",
            Self::UpdateScored { .. } => "ZADD/ZREM",
            Self::AddEntry { .. } => "XADD",
        }
    }
}

/// What a change has to say beside that it was made.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Changed {
    /// The account may not run scripts, so a score changed by others was not noticed.
    unchecked: bool,
}

#[derive(Deserialize)]
struct Expire {
    #[serde(flatten)]
    keys: Keys,
    /// Seconds from now, or without an expiry when it is not positive.
    ttl: Option<i64>,
    /// Seconds since 1970, used when there is no TTL.
    at: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Command {
    #[serde(flatten)]
    at: Place,
    command: String,
    /// The user turned the protection off and lets blocked commands run.
    #[serde(default)]
    unsafe_mode: bool,
    /// The user typed it, so that it belongs in the history.
    #[serde(default)]
    record: bool,
}

/// What a listener hears: channels by their names and by patterns.
#[derive(Clone, Default, PartialEq, Deserialize)]
struct Topics {
    #[serde(default)]
    channels: Vec<String>,
    #[serde(default)]
    patterns: Vec<String>,
}

/// Subscriptions on a connection of their own, under a name the application gives them.
#[derive(Deserialize)]
struct Listen {
    #[serde(flatten)]
    at: Place,
    #[serde(flatten)]
    change: Retune,
}

#[derive(Deserialize)]
struct Retune {
    listener: String,
    topics: Topics,
}

#[derive(Serialize)]
struct Heard {
    channel: String,
    pattern: Option<String>,
    payload: String,
}

/// The listeners that are connected, to tell them what else they shall hear.
fn listeners() -> MutexGuard<'static, HashMap<String, watch::Sender<Topics>>> {
    static LISTENERS: LazyLock<Mutex<HashMap<String, watch::Sender<Topics>>>> = LazyLock::new(Default::default);
    LISTENERS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What a server sent since the application was last told. A busy one says more than a
/// window can show, so that only the end of it is kept.
struct Batch<T> {
    items: std::collections::VecDeque<T>,
}

impl<T: Serialize> Batch<T> {
    const MOST: usize = 1000;
    const PAUSE: Duration = Duration::from_millis(100);

    fn new() -> Self {
        Self { items: Default::default() }
    }

    fn push(&mut self, item: T) {
        if self.items.len() == Self::MOST {
            self.items.pop_front();
        }
        self.items.push_back(item);
    }

    fn tell(&mut self, task: &Task) {
        if !self.items.is_empty() {
            task.tell(&self.items);
            self.items.clear();
        }
    }
}

/// How a command is to be handled before it is sent.
#[derive(Debug, PartialEq, Serialize)]
struct Classified {
    name: String,
    safety: RedisCommandSafety,
    /// The command as it may be shown and remembered: without a password.
    shown: String,
}

#[derive(Deserialize)]
struct Publish {
    #[serde(flatten)]
    at: Place,
    channel: String,
    message: String,
}

#[derive(Deserialize)]
struct SlowLog {
    #[serde(flatten)]
    at: Place,
    count: usize,
    /// The node of a cluster to ask.
    node: Option<RedisNodeEndpoint>,
}

#[derive(Deserialize)]
struct Transfer {
    #[serde(flatten)]
    keys: Keys,
    action: RedisTransfer,
}

pub(crate) fn call(session: &Session, method: &str, params: &str) -> Result<Box<RawValue>, String> {
    match method {
        "redis.databases" => with(params, |target| session.redis_databases(target)),
        "redis.scan" => with(params, |request| session.redis_scan(request)),
        "redis.metadata" => with(params, |request| session.redis_metadata(request)),
        "redis.search" => with(params, |request| session.redis_search(request)),
        "redis.nextOfSearch" => with(params, |request| session.redis_next_of_search(request)),
        "redis.stopSearch" => with(params, |request| session.redis_stop_search(request)),
        "redis.value" => with(params, |request| session.redis_value(request)),
        "redis.whole" => with(params, |request| session.redis_whole(request)),
        "redis.ttl" => with(params, |request| session.redis_ttl(request)),
        "redis.more" => with(params, |request| session.redis_more(request)),
        "redis.entries" => with(params, |request| session.redis_entries(request)),
        "redis.groups" => with(params, |request| session.redis_groups(request)),
        "redis.consumers" => with(params, |request| session.redis_consumers(request)),
        "redis.pending" => with(params, |request| session.redis_pending(request)),
        "redis.change" => with(params, |request| session.redis_change(request)),
        "redis.expire" => with(params, |request| session.redis_expire(request)),
        "redis.delete" => with(params, |request| session.redis_delete(request)),
        "redis.deleteMatching" => with(params, |request| session.redis_delete_matching(request)),
        "redis.flush" => with(params, |request| session.redis_flush(request)),
        "redis.hasJson" => with(params, |request| session.redis_has_json(request)),
        "redis.classify" => with(params, |command: String| classify(&command)),
        "redis.run" => with(params, |request| session.redis_run(request)),
        "redis.monitor" => with(params, |at| session.redis_monitor(at)),
        "redis.listen" => with(params, |request| session.redis_listen(request)),
        "redis.retune" => with(params, retune),
        "redis.publish" => with(params, |request| session.redis_publish(request)),
        "redis.slowLog" => with(params, |request| session.redis_slow_log(request)),
        "redis.nodes" => with(params, |request| session.redis_nodes(request)),
        "redis.transfer" => with(params, |request| session.redis_transfer(request)),
        _ => Err(format!("Unknown DBX method: {method}")),
    }
}

/// How the keys of a Redis connection are shown, for the interface to read. It is text so
/// that two connections are easy to compare.
pub(crate) fn look(config: &ConnectionConfig) -> Option<String> {
    (config.db_type == DatabaseType::Redis).then(|| {
        json!({
            "mode": config.redis_connection_mode,
            "separator": config.redis_key_separator,
            "filter": config.redis_key_filter,
            "templates": config.redis_key_templates,
            "pageSize": config.redis_scan_page_size,
            "aliases": config.redis_database_aliases.iter().collect::<BTreeMap<_, _>>(),
            "grouping": config.redis_key_grouping,
        })
        .to_string()
    })
}

/// The databases of a server for a choice of them, which dbx-core lists in another way for
/// Redis.
pub(crate) async fn list_databases(state: &AppState, id: &str) -> Result<Vec<DatabaseInfo>, String> {
    if configured(state, id).await?.db_type != DatabaseType::Redis {
        return dbx_core::schema::list_databases_core(state, id).await;
    }
    let databases = redis::redis_list_databases_core(state, id).await?;
    Ok(databases
        .into_iter()
        .map(|database| DatabaseInfo { name: database.db.to_string(), ..Default::default() })
        .collect())
}

async fn ensure_writable(state: &AppState, connection_id: &str, action: &str) -> Result<(), String> {
    match dbx_core::query::connection_readonly_name(state, connection_id).await {
        Some(name) => {
            Err(format!("Read-only mode: connection '{name}' has read-only protection enabled. {action} blocked."))
        }
        None => Ok(()),
    }
}

pub(crate) fn name_and_safety(command: &str) -> Result<(String, RedisCommandSafety), String> {
    let argv = redis_driver::parse_command_argv(command).map_err(|error| format!("Invalid Redis command: {error}"))?;
    let name = argv.first().map(|name| String::from_utf8_lossy(name).to_ascii_uppercase()).unwrap_or_default();
    let safety = redis_driver::classify_command(&name);
    Ok((name, safety))
}

/// A command as it may be shown and remembered: without a password.
pub(crate) fn shown(command: &str) -> String {
    match name_and_safety(command) {
        Ok((name, _)) if history::has_password(&name) => format!("{name} {}", history::MASK),
        _ => command.to_owned(),
    }
}

fn classify(command: &str) -> Result<Classified, String> {
    let (name, safety) = name_and_safety(command)?;
    Ok(Classified { name, safety, shown: shown(command) })
}

/// Whether the settings keep dangerous commands from running.
pub(crate) async fn guarded(state: &AppState) -> Result<bool, String> {
    let settings = state.storage.load_editor_settings().await?.unwrap_or_default();
    Ok(settings["blockDangerousRedisCommands"].as_bool().unwrap_or(true))
}

pub(crate) async fn execute(
    state: &AppState,
    connection_id: &str,
    db: u32,
    command: &str,
    unsafe_mode: bool,
) -> Result<RedisCommandResult, String> {
    let (name, safety) = name_and_safety(command)?;
    if safety != RedisCommandSafety::Allowed {
        ensure_writable(state, connection_id, &format!("Command '{name}'")).await?;
    }
    redis::redis_execute_command_core(state, connection_id, db, command, unsafe_mode).await
}

fn retune(change: Retune) -> Result<(), String> {
    match listeners().get(&change.listener) {
        Some(sender) => {
            sender.send_replace(change.topics);
            Ok(())
        }
        None => Err("Not connected".into()),
    }
}

async fn listen(state: &AppState, task: &Task, at: &Place, wanted: &mut watch::Receiver<Topics>) -> Result<(), String> {
    let (mut sink, mut messages) = redis::redis_create_pubsub_core(state, &at.connection_id).await?.split();
    let mut heard = Topics::default();
    let mut batch = Batch::new();
    let mut pause = tokio::time::interval(Batch::<Heard>::PAUSE);
    task.tell(&[(); 0]); // it is connected
    loop {
        tokio::select! {
            changed = wanted.changed() => {
                changed.map_err(|_| "Not connected")?;
                let topics = wanted.borrow_and_update().clone();
                for channel in topics.channels.iter().filter(|channel| !heard.channels.contains(channel)) {
                    sink.subscribe(channel).await.map_err(|error| error.to_string())?;
                }
                for channel in heard.channels.iter().filter(|channel| !topics.channels.contains(channel)) {
                    sink.unsubscribe(channel).await.map_err(|error| error.to_string())?;
                }
                for pattern in topics.patterns.iter().filter(|pattern| !heard.patterns.contains(pattern)) {
                    sink.psubscribe(pattern).await.map_err(|error| error.to_string())?;
                }
                for pattern in heard.patterns.iter().filter(|pattern| !topics.patterns.contains(pattern)) {
                    sink.punsubscribe(pattern).await.map_err(|error| error.to_string())?;
                }
                heard = topics;
            }
            _ = pause.tick() => batch.tell(task),
            message = messages.next() => match message {
                Some(message) => batch.push(Heard {
                    channel: message.get_channel_name().to_string(),
                    pattern: message.get_pattern().ok(),
                    payload: String::from_utf8_lossy(message.get_payload_bytes()).into_owned(),
                }),
                None => {
                    batch.tell(task);
                    return Err("The connection was closed".into());
                }
            },
        }
    }
}

impl Session {
    /// The databases the connection shows. The list is the server's: a cluster has one.
    fn redis_databases(&self, target: Target) -> Result<Vec<RedisDatabaseInfo>, String> {
        self.run(move |state| async move {
            let config = configured(&state, &target.connection_id).await?;
            let mut databases = redis::redis_list_databases_core(&state, &target.connection_id).await?;
            databases.retain(|database| shows_database(&config, &database.db.to_string()));
            Ok(databases)
        })
    }

    fn redis_scan(&self, scan: Scan) -> Result<RedisScanResult, String> {
        self.run(move |state| async move {
            redis::redis_scan_keys_batch_core(
                &state,
                &scan.at.connection_id,
                scan.at.db,
                scan.cursor,
                &scan.pattern,
                scan.count,
                scan.max_iterations,
                scan.include_types,
            )
            .await
        })
    }

    fn redis_metadata(&self, request: Metadata) -> Result<Vec<RedisKeyMetadata>, String> {
        let Metadata { keys: Keys { at, keys }, previews } = request;
        self.run(move |state| async move {
            redis::redis_key_metadata_batch_in_db_core(&state, &at.connection_id, at.db, &keys, previews).await
        })
    }

    /// Start to look through the values of a page of keys. `nextOfSearch` tells how far it
    /// is, and its end.
    fn redis_search(&self, request: RedisValueScanRequest) -> Result<String, String> {
        self.run(move |state| async move { Ok(redis::redis_start_value_scan_core(state, request).await) })
    }

    fn redis_next_of_search(&self, search: Search) -> Result<RedisValueScanUpdate, String> {
        self.run(move |state| async move { redis::redis_next_value_scan_core(&state, &search.id).await })
    }

    fn redis_stop_search(&self, search: Search) -> Result<(), String> {
        self.run(move |state| async move {
            redis::redis_cancel_value_scan_core(&state, &search.id).await;
            Ok(())
        })
    }

    fn redis_value(&self, request: Read) -> Result<RedisValue, String> {
        let Read { key: Key { at, key }, limit } = request;
        self.run(move |state| async move {
            redis::redis_get_value_in_db_with_preview_limit_core(&state, &at.connection_id, at.db, &key, limit).await
        })
    }

    /// All of a string, however large.
    fn redis_whole(&self, Key { at, key }: Key) -> Result<RedisBlob, String> {
        self.run(move |state| async move {
            redis::redis_get_raw_value_in_db_core(&state, &at.connection_id, at.db, &key).await
        })
    }

    fn redis_ttl(&self, Key { at, key }: Key) -> Result<i64, String> {
        self.run(
            move |state| async move { redis::redis_get_ttl_in_db_core(&state, &at.connection_id, at.db, &key).await },
        )
    }

    fn redis_more(&self, more: More) -> Result<RedisCollectionPage, String> {
        self.run(move |state| async move {
            redis::redis_load_more_in_db_core(
                &state,
                &more.key.at.connection_id,
                more.key.at.db,
                &more.key.key,
                &more.key_type,
                more.cursor,
                more.count,
                more.filter.as_deref(),
                more.sort_direction.as_deref(),
            )
            .await
        })
    }

    fn redis_entries(&self, request: Entries) -> Result<RedisStreamPage, String> {
        let Entries { key: Key { at, key }, cursor, newest_first } = request;
        self.run(move |state| async move {
            redis::redis_stream_entries_in_db_core(
                &state,
                &at.connection_id,
                at.db,
                &key,
                cursor.as_deref(),
                newest_first,
            )
            .await
        })
    }

    fn redis_groups(&self, Key { at, key }: Key) -> Result<Vec<RedisStreamGroup>, String> {
        self.run(move |state| async move {
            redis::redis_stream_groups_in_db_core(&state, &at.connection_id, at.db, &key).await
        })
    }

    fn redis_consumers(&self, request: Group) -> Result<Vec<RedisStreamConsumer>, String> {
        let Group { key: Key { at, key }, group, .. } = request;
        self.run(move |state| async move {
            redis::redis_stream_consumers_in_db_core(&state, &at.connection_id, at.db, &key, &group).await
        })
    }

    fn redis_pending(&self, request: Group) -> Result<RedisStreamPendingPage, String> {
        let Group { key: Key { at, key }, group, consumer, cursor } = request;
        self.run(move |state| async move {
            redis::redis_stream_pending_in_db_core(
                &state,
                &at.connection_id,
                at.db,
                &key,
                &group,
                cursor.as_deref(),
                consumer.as_deref(),
            )
            .await
        })
    }

    fn redis_change(&self, edit: Edit) -> Result<Changed, String> {
        let Edit { key: Key { at, key }, change } = edit;
        self.run(move |state| async move {
            let (id, db) = (at.connection_id.as_str(), at.db);
            ensure_writable(&state, id, change.action()).await?;
            match change {
                Change::SetString { value } => {
                    redis::redis_set_string_in_db_core(&state, id, db, &key, &value, None).await?
                }
                Change::SetJson { value } => {
                    redis::redis_json_set_in_db_core(&state, id, db, &key, &value, None).await?
                }
                Change::Delete => redis::redis_delete_key_in_db_core(&state, id, db, &key).await?,
                Change::Rename { to } => redis::redis_rename_key_in_db_core(&state, id, db, &key, &to).await?,
                Change::Ttl { ttl } => redis::redis_set_ttl_in_db_core(&state, id, db, &key, ttl).await?,
                Change::ExpireAt { at } => redis::redis_set_expire_at_in_db_core(&state, id, db, &key, at).await?,
                Change::SetField { field, value } => {
                    redis::redis_hash_set_in_db_core(&state, id, db, &key, &field, &value, None).await?
                }
                Change::RemoveField { field } => redis::redis_hash_del_in_db_core(&state, id, db, &key, &field).await?,
                Change::UpdateField { from, field, value } => {
                    redis::redis_hash_field_update_in_db_core(&state, id, db, &key, &from, &field, &value).await?
                }
                Change::FieldTtl { field, ttl } => {
                    redis::redis_hash_field_set_ttl_in_db_core(&state, id, db, &key, &field, ttl).await?
                }
                Change::FieldExpireAt { field, at } => {
                    redis::redis_hash_field_set_expire_at_in_db_core(&state, id, db, &key, &field, at).await?
                }
                Change::Push { value, side } => {
                    let side = ListPushSide::from_str_lossy(side.as_deref());
                    redis::redis_list_push_in_db_core(&state, id, db, &key, &value, None, side).await?
                }
                Change::SetItem { index, value } => {
                    redis::redis_list_set_in_db_core(&state, id, db, &key, index, &value).await?
                }
                Change::RemoveItem { index } => {
                    redis::redis_list_remove_in_db_core(&state, id, db, &key, index).await?
                }
                Change::AddMember { member } => {
                    redis::redis_set_add_in_db_core(&state, id, db, &key, &member, None).await?
                }
                Change::RemoveMember { member } => {
                    redis::redis_set_remove_in_db_core(&state, id, db, &key, &member).await?
                }
                Change::AddScored { member, score } => {
                    let score = score.trim().parse().map_err(|_| "Enter a valid score")?;
                    redis::redis_zadd_in_db_core(&state, id, db, &key, &member, score, None).await?
                }
                Change::RemoveScored { member } => redis::redis_zrem_in_db_core(&state, id, db, &key, &member).await?,
                Change::UpdateScored { from, expected_score, member, score } => {
                    let unchecked = redis::redis_zset_update_in_db_core(
                        &state,
                        id,
                        db,
                        &key,
                        &from,
                        &expected_score,
                        &member,
                        &score,
                    )
                    .await?;
                    return Ok(Changed { unchecked });
                }
                Change::AddEntry { id: entry, fields } => {
                    redis::redis_stream_add_in_db_core(&state, id, db, &key, &entry, fields, None).await?
                }
            }
            Ok(Changed::default())
        })
    }

    fn redis_expire(&self, request: Expire) -> Result<RedisKeysExpiryResult, String> {
        let Expire { keys: Keys { at: place, keys }, ttl, at } = request;
        self.run(move |state| async move {
            let (id, db) = (place.connection_id.as_str(), place.db);
            match (ttl, at) {
                (None, Some(at)) => {
                    ensure_writable(&state, id, "EXPIREAT").await?;
                    redis::redis_set_keys_expire_at_in_db_core(&state, id, db, &keys, at).await
                }
                (ttl, _) => {
                    ensure_writable(&state, id, "EXPIRE").await?;
                    redis::redis_set_keys_ttl_in_db_core(&state, id, db, &keys, ttl.unwrap_or(-1)).await
                }
            }
        })
    }

    fn redis_delete(&self, Keys { at, keys }: Keys) -> Result<u64, String> {
        self.run(move |state| async move {
            ensure_writable(&state, &at.connection_id, "Delete keys").await?;
            redis::redis_delete_keys_in_db_core(&state, &at.connection_id, at.db, &keys).await
        })
    }

    fn redis_delete_matching(&self, Pattern { at, pattern }: Pattern) -> Result<u64, String> {
        self.run(move |state| async move {
            ensure_writable(&state, &at.connection_id, "Delete keys").await?;
            redis::redis_delete_keys_by_pattern_in_db_core(&state, &at.connection_id, at.db, &pattern).await
        })
    }

    fn redis_flush(&self, at: Place) -> Result<(), String> {
        self.run(move |state| async move {
            ensure_writable(&state, &at.connection_id, "FLUSHDB").await?;
            redis::redis_flush_db_core(&state, &at.connection_id, at.db).await
        })
    }

    fn redis_has_json(&self, at: Place) -> Result<bool, String> {
        self.run(move |state| async move {
            redis::redis_check_json_module_in_db_core(&state, &at.connection_id, at.db).await
        })
    }

    /// Run a command of the console. The interface asks before one that needs it; the core
    /// refuses a blocked one unless the user turned the protection off.
    fn redis_run(&self, request: Command) -> Result<RedisCommandResult, String> {
        let Command { at, command, unsafe_mode, record } = request;
        let (name, _) = name_and_safety(&command)?;
        self.run(move |state| async move {
            let started = Instant::now();
            let result = execute(&state, &at.connection_id, at.db, &command, unsafe_mode).await;
            if record {
                let target = Target { connection_id: at.connection_id, database: at.db.to_string(), schema: None };
                record_command(&state, &target, name, command, started, &result).await;
            }
            result
        })
    }

    /// Start to hear every command the server gets, until the task is cancelled.
    fn redis_monitor(&self, at: Place) -> Result<String, String> {
        self.start(move |state, task: Arc<Task>| async move {
            let monitor = tokio::select! {
                _ = task.cancellation.cancelled() => return Err("Cancelled".into()),
                monitor = redis::redis_create_monitor_core(&state, &at.connection_id) => monitor?,
            };
            let mut messages = monitor.into_on_message::<String>();
            let mut batch = Batch::new();
            let mut pause = tokio::time::interval(Batch::<String>::PAUSE);
            task.tell(&[(); 0]); // it listens now
            loop {
                tokio::select! {
                    _ = task.cancellation.cancelled() => return Err("Cancelled".into()),
                    _ = pause.tick() => batch.tell(&task),
                    message = messages.next() => match message {
                        Some(message) => batch.push(message.chars().take(16384).collect::<String>()),
                        None => {
                            batch.tell(&task);
                            return Err("Redis MONITOR connection closed".into());
                        }
                    },
                }
            }
        })
    }

    /// Start to hear what is published, until the task is cancelled. `redis.retune` changes
    /// what it hears.
    fn redis_listen(&self, request: Listen) -> Result<String, String> {
        let Listen { at, change: Retune { listener, topics } } = request;
        let (sender, mut wanted) = watch::channel(topics);
        wanted.mark_changed();
        listeners().insert(listener.clone(), sender);
        self.start(move |state, task: Arc<Task>| async move {
            let result = tokio::select! {
                _ = task.cancellation.cancelled() => Err("Cancelled".into()),
                result = listen(&state, &task, &at, &mut wanted) => result,
            };
            listeners().remove(&listener);
            result
        })
    }

    fn redis_publish(&self, request: Publish) -> Result<u64, String> {
        let Publish { at, channel, message } = request;
        self.run(move |state| async move {
            ensure_writable(&state, &at.connection_id, "PUBLISH").await?;
            redis::redis_publish_core(&state, &at.connection_id, at.db, &channel, &message).await
        })
    }

    fn redis_slow_log(&self, SlowLog { at, count, node }: SlowLog) -> Result<Vec<RedisSlowlogEntry>, String> {
        let (host, port) = node.map(|node| (node.host, node.port)).unzip();
        self.run(move |state| async move {
            redis::redis_slowlog_get_core(&state, &at.connection_id, count, host, port).await
        })
    }

    /// The masters of a cluster, or none for another server.
    fn redis_nodes(&self, at: Place) -> Result<Vec<RedisNodeEndpoint>, String> {
        self.run(move |state| async move { redis::redis_cluster_master_nodes_core(&state, &at.connection_id).await })
    }

    fn redis_transfer(&self, request: Transfer) -> Result<Vec<RedisTransferResult>, String> {
        let Transfer { keys: Keys { at, keys }, action } = request;
        self.run(move |state| async move {
            if let Some(command) = action.write_command() {
                ensure_writable(&state, &at.connection_id, command).await?;
            }
            redis::redis_transfer_keys_core(&state, &at.connection_id, at.db, &keys, &action).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_is_classified_by_what_the_core_parses() {
        for (command, name, safety) in [
            ("get a", "GET", RedisCommandSafety::Allowed),
            ("SET a b", "SET", RedisCommandSafety::Write),
            ("\"d\\x65l\" a", "DEL", RedisCommandSafety::Confirm),
            ("FLUSHALL", "FLUSHALL", RedisCommandSafety::Blocked),
            ("nosuchcommand", "NOSUCHCOMMAND", RedisCommandSafety::Blocked),
        ] {
            assert_eq!(
                classify(command),
                Ok(Classified { name: name.into(), safety, shown: command.into() }),
                "{command}"
            );
        }
        assert_eq!(classify("config set requirepass hunter2").unwrap().shown, "CONFIG ***");
        assert!(classify("\"").is_err());
    }

    #[test]
    fn a_change_names_its_fields_in_camel_case() {
        let edit = r#"{"connectionId": "a", "db": 1, "key": "eA==",
            "change": {"kind": "updateScored", "from": "a", "expectedScore": "1", "member": "b", "score": "2"}}"#;
        let edit: Edit = serde_json::from_str(edit).unwrap();
        assert_eq!((edit.key.at.db, edit.change.action()), (1, "ZADD/ZREM"));
        let ttl = r#"{"connectionId": "a", "key": "eA==", "change": {"kind": "ttl", "ttl": -1}}"#;
        assert!(serde_json::from_str::<Edit>(ttl).is_ok());
    }
}
