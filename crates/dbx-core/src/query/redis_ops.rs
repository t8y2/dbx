use crate::connection::{AppState, PoolKind};
use crate::db::redis_driver::{
    self, RedisBlob, RedisCollectionPage, RedisCommandResult, RedisConnection, RedisDatabaseInfo, RedisKeyMetadata,
    RedisKeysExpiry, RedisKeysExpiryResult, RedisScanCountLimit, RedisScanResult, RedisStreamConsumer,
    RedisStreamGroup, RedisStreamPage, RedisStreamPendingPage, RedisValue, RedisValueScanControl, RedisValueScanPage,
};

mod value_scan;

pub use redis_driver::ListPushSide;
pub(crate) use value_scan::RedisValueScanJobs;
pub use value_scan::{
    redis_cancel_value_scan_core, redis_next_value_scan_core, redis_start_value_scan_core, RedisValueScanRequest,
    RedisValueScanUpdate,
};

async fn ensure_redis_pool(state: &AppState, connection_id: &str) -> Result<(), String> {
    state.get_or_create_pool(connection_id, None).await.map(|_| ())
}

/// The `SCAN COUNT` this connection's server accepted before, if any.
///
/// Redis caps nothing, but a server with a hard per-command return limit
/// rejects a `COUNT` above it (TongRDS: `Server.Common.MaxItemsReturned`, 10000
/// by default), so the driver learns the limit from that rejection. Keeping it
/// per connection means only the first page of a connection pays for it.
async fn redis_scan_count_limit(state: &AppState, connection_id: &str) -> RedisScanCountLimit {
    RedisScanCountLimit::with_max_count(state.redis_scan_count_limit(connection_id).await)
}

/// Stores a limit the driver just learned, so later pages start at it.
async fn remember_redis_scan_count_limit(state: &AppState, connection_id: &str, limit: RedisScanCountLimit) {
    if let Some(max_count) = limit.max_count() {
        state.set_redis_scan_count_limit(connection_id, max_count).await;
    }
}

pub async fn redis_list_databases_core(
    state: &AppState,
    connection_id: &str,
) -> Result<Vec<RedisDatabaseInfo>, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    match &pool {
        PoolKind::Redis(redis) => match redis.as_ref() {
            RedisConnection::Direct(con) => {
                let mut con = con.lock().await;
                redis_driver::list_databases(&mut *con).await
            }
            RedisConnection::Cluster(cluster) => {
                let databases = redis_driver::list_cluster_databases(cluster).await?;
                if let Some(reason) = redis_driver::cluster_database_diagnostic(cluster).await {
                    log::warn!("[redis][databases] {connection_id}: Cannot determine cluster databases: {reason}; allow CONFIG GET cluster-databases on all masters and refresh. db0 remains available");
                }
                Ok(databases)
            }
        },
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_scan_keys_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    cursor: u64,
    pattern: &str,
    count: usize,
) -> Result<RedisScanResult, String> {
    redis_scan_keys_batch_core(state, connection_id, db, cursor, pattern, count, 1, true).await
}

/// Batch-scan keys with server-side multi-SCAN support.
///
/// Performs up to `max_iterations` SCAN cycles server-side in a single API
/// call, dramatically reducing frontend↔backend roundtrips when fetching many
/// keys (e.g. "fetch all" in the key browser). TYPE and TTL metadata is optional.
pub async fn redis_scan_keys_batch_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    cursor: u64,
    pattern: &str,
    count: usize,
    max_iterations: usize,
    include_types: bool,
) -> Result<RedisScanResult, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    let mut limit = redis_scan_count_limit(state, connection_id).await;
    let result = match &pool {
        PoolKind::Redis(redis) => match redis.as_ref() {
            RedisConnection::Direct(con) => {
                con.scan_keys_in_db(db, cursor, pattern, count, max_iterations, include_types, &mut limit).await
            }
            RedisConnection::Cluster(cluster) => {
                redis_driver::ensure_cluster_database(cluster, db).await?;
                redis_driver::scan_cluster_keys_batch_in_db_with_limit(
                    cluster,
                    db,
                    cursor,
                    pattern,
                    count,
                    max_iterations,
                    include_types,
                    &mut limit,
                )
                .await
            }
        },
        _ => return Err("Not a Redis connection".to_string()),
    };
    // Learned before the request finished, so it is kept even when the request
    // itself failed: the next page should not pay for the rejection again.
    remember_redis_scan_count_limit(state, connection_id, limit).await;
    result
}

/// Execute an MCP Redis command, using the cursor session for Redis Cluster SCAN.
pub async fn redis_execute_mcp_command_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    command: &str,
    skip_safety_check: bool,
) -> Result<RedisCommandResult, String> {
    let argv = redis_driver::parse_command_argv(command)?;
    if !argv.first().is_some_and(|name| name.eq_ignore_ascii_case(b"SCAN")) {
        return redis_execute_command_core(state, connection_id, db, command, skip_safety_check).await;
    }

    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    let PoolKind::Redis(redis) = &pool else {
        return Err("Not a Redis connection".to_string());
    };
    let RedisConnection::Cluster(_) = redis.as_ref() else {
        return redis_execute_command_core(state, connection_id, db, command, skip_safety_check).await;
    };

    let (cursor, pattern, count) = parse_mcp_cluster_scan(&argv)?;
    let result = redis_scan_keys_batch_core(state, connection_id, db, cursor, &pattern, count, 1, false).await?;
    let keys = result.keys.into_iter().map(|key| key.key_display).collect::<Vec<_>>();
    Ok(RedisCommandResult {
        command: "SCAN".to_string(),
        safety: redis_driver::RedisCommandSafety::Allowed,
        value: serde_json::json!([result.cursor.to_string(), keys]),
    })
}

fn parse_mcp_cluster_scan(argv: &[Vec<u8>]) -> Result<(u64, String, usize), String> {
    let cursor = argv
        .get(1)
        .ok_or_else(|| "SCAN requires a cursor".to_string())
        .and_then(|value| std::str::from_utf8(value).map_err(|_| "Invalid SCAN cursor".to_string()))?
        .parse::<u64>()
        .map_err(|_| "Invalid SCAN cursor".to_string())?;
    let mut pattern = "*".to_string();
    let mut count = 10usize;
    let mut index = 2;
    while index < argv.len() {
        let option = argv[index].as_slice();
        index += 1;
        let value = argv.get(index).ok_or_else(|| "SCAN option requires a value".to_string())?;
        index += 1;
        if option.eq_ignore_ascii_case(b"MATCH") {
            pattern =
                String::from_utf8(value.clone()).map_err(|_| "SCAN MATCH requires a UTF-8 pattern".to_string())?;
        } else if option.eq_ignore_ascii_case(b"COUNT") {
            count = std::str::from_utf8(value)
                .map_err(|_| "Invalid SCAN COUNT".to_string())?
                .parse::<usize>()
                .map_err(|_| "Invalid SCAN COUNT".to_string())?
                .clamp(1, 200);
        } else {
            return Err(format!("Unsupported Redis Cluster SCAN option: {}", String::from_utf8_lossy(option)));
        }
    }
    Ok((cursor, pattern, count))
}

/// Reads TYPE and TTL for an explicit list of keys.
///
/// The key browser lists key names without metadata when it loads a whole
/// database in one sweep. This endpoint fills the missing badges for the rows
/// that are actually shown, so the cost is proportional to the visible rows
/// instead of the keyspace.
pub async fn redis_key_metadata_batch_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raws: &[String],
    include_string_preview: bool,
) -> Result<Vec<RedisKeyMetadata>, String> {
    if include_string_preview && key_raws.len() > 20 {
        return Err("Redis string previews are limited to 20 keys per page".to_string());
    }
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    let mut keys = Vec::with_capacity(key_raws.len());
    for key_raw in key_raws {
        keys.push(redis_driver::redis_key_raw_to_bytes(key_raw)?);
    }
    match &pool {
        PoolKind::Redis(redis) => match redis.as_ref() {
            RedisConnection::Direct(con) => {
                let mut con = con.lock().await;
                redis_driver::select_db(&mut *con, db).await?;
                redis_driver::key_metadata_batch_with_previews(&mut *con, &keys, include_string_preview).await
            }
            RedisConnection::Cluster(cluster) => {
                redis_driver::ensure_cluster_database(cluster, db).await?;
                // A cluster pipeline cannot span slots, so every key keeps its
                // own slot-routed connection, like `apply_redis_keys_expiry`.
                let mut result = Vec::with_capacity(keys.len());
                for key in &keys {
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, key, db).await?;
                    result.extend(
                        redis_driver::key_metadata_batch_with_previews(
                            &mut con,
                            std::slice::from_ref(key),
                            include_string_preview,
                        )
                        .await?,
                    );
                }
                Ok(result)
            }
        },
        _ => Err("Not a Redis connection".to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn redis_scan_values_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    cursor: u64,
    pattern: &str,
    query: &str,
    include_key_matches: bool,
    count: usize,
) -> Result<RedisScanResult, String> {
    let request = RedisValueScanRequest {
        connection_id: connection_id.to_owned(),
        db,
        cursor,
        pattern: pattern.to_owned(),
        query: query.to_owned(),
        count,
        include_key_matches,
    };
    Ok(redis_scan_values_controlled(state, &request, RedisValueScanControl::default()).await?.result)
}

async fn redis_scan_values_controlled(
    state: &AppState,
    request: &RedisValueScanRequest,
    control: RedisValueScanControl<'_>,
) -> Result<RedisValueScanPage, String> {
    let RedisValueScanRequest { connection_id, db, cursor, pattern, query, include_key_matches, count } = request;
    let Some(pool) = control.wait(ensure_redis_pool(state, connection_id)).await else {
        return Ok(RedisValueScanPage::cancelled(*cursor, 0));
    };
    pool?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    let mut limit = redis_scan_count_limit(state, connection_id).await;
    let result = match &pool {
        PoolKind::Redis(redis) => match redis.as_ref() {
            RedisConnection::Direct(direct) => {
                let Some(con) = control.wait(direct.value_scan_connection(*db)).await else {
                    return Ok(RedisValueScanPage::cancelled(*cursor, 0));
                };
                redis_driver::scan_values_page_controlled(
                    &mut con?,
                    *cursor,
                    pattern,
                    query,
                    *include_key_matches,
                    *count,
                    &mut limit,
                    control,
                )
                .await
            }
            RedisConnection::Cluster(cluster) => {
                redis_driver::scan_cluster_values_page_controlled(
                    cluster,
                    *db,
                    *cursor,
                    pattern,
                    query,
                    *include_key_matches,
                    *count,
                    &mut limit,
                    control,
                )
                .await
            }
        },
        _ => return Err("Not a Redis connection".to_string()),
    };
    remember_redis_scan_count_limit(state, connection_id, limit).await;
    result
}

pub async fn redis_get_value_core(state: &AppState, connection_id: &str, key: &str) -> Result<RedisValue, String> {
    redis_get_value_in_db_core(state, connection_id, 0, key).await
}

pub async fn redis_get_value_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
) -> Result<RedisValue, String> {
    redis_get_value_in_db_with_preview_limit_core(state, connection_id, db, key_raw, None).await
}

pub async fn redis_get_value_in_db_with_preview_limit_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    preview_limit_bytes: Option<usize>,
) -> Result<RedisValue, String> {
    let preview_limit_bytes = preview_limit_bytes.unwrap_or(redis_driver::STRING_PREVIEW_MAX_BYTES);
    redis_driver::validate_value_preview_limit(preview_limit_bytes)?;
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            let scope = redis_driver::RedisOperationScope { connection_id: connection_id.to_string(), db };
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::get_value_scoped_with_preview_limit(&mut *con, &key, &scope, preview_limit_bytes)
                        .await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::get_value_scoped_with_preview_limit(&mut con, &key, &scope, preview_limit_bytes).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_get_raw_value_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
) -> Result<RedisBlob, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::get_raw_value(&mut *con, &key).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::get_raw_value(&mut con, &key).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

/// Fetch only the TTL for a selected key. This avoids repeatedly loading a
/// potentially large Redis value when the desktop detail view is polling.
pub async fn redis_get_ttl_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
) -> Result<i64, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::get_ttl(&mut *con, &key).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::get_ttl(&mut con, &key).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_stream_entries_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    cursor: Option<&str>,
    newest_first: bool,
) -> Result<RedisStreamPage, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::get_stream_entries_page_with_order(&mut *con, &key, cursor, newest_first).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::get_stream_entries_page_with_order(&mut con, &key, cursor, newest_first).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_stream_groups_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
) -> Result<Vec<RedisStreamGroup>, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::get_stream_groups(&mut *con, &key).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::get_stream_groups(&mut con, &key).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_stream_consumers_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    group_raw: &str,
) -> Result<Vec<RedisStreamConsumer>, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            let group = redis_driver::redis_key_raw_to_bytes(group_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::get_stream_consumers(&mut *con, &key, &group).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::get_stream_consumers(&mut con, &key, &group).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_stream_pending_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    group_raw: &str,
    cursor: Option<&str>,
    consumer_raw: Option<&str>,
) -> Result<RedisStreamPendingPage, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            let group = redis_driver::redis_key_raw_to_bytes(group_raw)?;
            let consumer = consumer_raw.map(redis_driver::redis_key_raw_to_bytes).transpose()?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::get_stream_pending_page(&mut *con, &key, &group, cursor, consumer.as_deref()).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::get_stream_pending_page(&mut con, &key, &group, cursor, consumer.as_deref()).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_set_string_core(
    state: &AppState,
    connection_id: &str,
    key: &str,
    value: &str,
    ttl: Option<i64>,
) -> Result<(), String> {
    redis_set_string_in_db_core(state, connection_id, 0, key, value, ttl).await
}

pub async fn redis_set_string_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    value: &str,
    ttl: Option<i64>,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::set_string(&mut *con, &key, value, ttl).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::set_string(&mut con, &key, value, ttl).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_delete_key_core(state: &AppState, connection_id: &str, key: &str) -> Result<(), String> {
    redis_delete_key_in_db_core(state, connection_id, 0, key).await
}

pub async fn redis_delete_key_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::delete_key(&mut *con, &key).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::delete_key(&mut con, &key).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_rename_key_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    new_key_raw: &str,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
    let new_key = redis_driver::redis_key_raw_to_bytes(new_key_raw)?;
    if key == new_key {
        return Ok(());
    }
    match &pool {
        PoolKind::Redis(redis) => match redis.as_ref() {
            RedisConnection::Direct(con) => {
                let mut con = con.lock().await;
                redis_driver::select_db(&mut *con, db).await?;
                redis_driver::rename_key(&mut *con, &key, &new_key).await
            }
            RedisConnection::Cluster(cluster) => {
                redis_driver::ensure_cluster_database(cluster, db).await?;
                let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                redis_driver::rename_key(&mut con, &key, &new_key).await
            }
        },
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_hash_set_core(
    state: &AppState,
    connection_id: &str,
    key: &str,
    field: &str,
    value: &str,
    ttl: Option<i64>,
) -> Result<(), String> {
    redis_hash_set_in_db_core(state, connection_id, 0, key, field, value, ttl).await
}

pub async fn redis_hash_set_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    field: &str,
    value: &str,
    ttl: Option<i64>,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::hash_set(&mut *con, &key, field, value, ttl).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::hash_set(&mut con, &key, field, value, ttl).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_hash_del_core(state: &AppState, connection_id: &str, key: &str, field: &str) -> Result<(), String> {
    redis_hash_del_in_db_core(state, connection_id, 0, key, field).await
}

pub async fn redis_hash_del_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    field: &str,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::hash_del(&mut *con, &key, field).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::hash_del(&mut con, &key, field).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

/// Atomically update a Redis hash field and optionally rename it.
///
/// The driver executes the source check, destination collision check, value
/// write, and old-field deletion in one EVAL on the connection for the hash
/// key.  Keeping the dispatch here mirrors the other Redis operations so
/// standalone and cluster connections follow the same path.
pub async fn redis_hash_field_update_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    old_field: &str,
    new_field: &str,
    value: &str,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::hash_field_update(&mut *con, &key, old_field, new_field, value).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::hash_field_update(&mut con, &key, old_field, new_field, value).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_hash_field_set_ttl_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    field: &str,
    ttl: i64,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::set_hash_field_ttl(&mut *con, &key, field, ttl).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::set_hash_field_ttl(&mut con, &key, field, ttl).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_hash_field_set_expire_at_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    field: &str,
    expire_at: i64,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::set_hash_field_expire_at(&mut *con, &key, field, expire_at).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::set_hash_field_expire_at(&mut con, &key, field, expire_at).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_list_push_core(
    state: &AppState,
    connection_id: &str,
    key: &str,
    value: &str,
    ttl: Option<i64>,
    side: redis_driver::ListPushSide,
) -> Result<(), String> {
    redis_list_push_in_db_core(state, connection_id, 0, key, value, ttl, side).await
}

pub async fn redis_list_push_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    value: &str,
    ttl: Option<i64>,
    side: redis_driver::ListPushSide,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::list_push(&mut *con, &key, value, ttl, side).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::list_push(&mut con, &key, value, ttl, side).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_list_set_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    index: i64,
    value: &str,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::list_set(&mut *con, &key, index, value).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::list_set(&mut con, &key, index, value).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_list_remove_core(
    state: &AppState,
    connection_id: &str,
    key: &str,
    index: i64,
) -> Result<(), String> {
    redis_list_remove_in_db_core(state, connection_id, 0, key, index).await
}

pub async fn redis_list_remove_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    index: i64,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::list_remove(&mut *con, &key, index).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::list_remove(&mut con, &key, index).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_set_add_core(
    state: &AppState,
    connection_id: &str,
    key: &str,
    member: &str,
    ttl: Option<i64>,
) -> Result<(), String> {
    redis_set_add_in_db_core(state, connection_id, 0, key, member, ttl).await
}

pub async fn redis_set_add_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    member: &str,
    ttl: Option<i64>,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::set_add(&mut *con, &key, member, ttl).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::set_add(&mut con, &key, member, ttl).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_set_remove_core(
    state: &AppState,
    connection_id: &str,
    key: &str,
    member: &str,
) -> Result<(), String> {
    redis_set_remove_in_db_core(state, connection_id, 0, key, member).await
}

pub async fn redis_set_remove_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    member: &str,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::set_remove(&mut *con, &key, member).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::set_remove(&mut con, &key, member).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_zadd_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    member: &str,
    score: f64,
    ttl: Option<i64>,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::zadd(&mut *con, &key, member, score, ttl).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::zadd(&mut con, &key, member, score, ttl).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_zrem_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    member: &str,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::zrem(&mut *con, &key, member).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::zrem(&mut con, &key, member).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_zset_update_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    original_member: &str,
    expected_score: &str,
    member: &str,
    score: &str,
) -> Result<bool, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::zset_update(&mut *con, &key, original_member, expected_score, member, score).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::zset_update(&mut con, &key, original_member, expected_score, member, score).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_stream_add_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    entry_id: &str,
    fields: Vec<(String, String)>,
    ttl: Option<i64>,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::stream_add(&mut *con, &key, entry_id, &fields, ttl).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::stream_add(&mut con, &key, entry_id, &fields, ttl).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_json_set_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    value: &str,
    ttl: Option<i64>,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::json_set(&mut *con, &key, value, ttl).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::json_set(&mut con, &key, value, ttl).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_check_json_module_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
) -> Result<bool, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => match redis.as_ref() {
            RedisConnection::Direct(con) => {
                let mut con = con.lock().await;
                redis_driver::select_db(&mut *con, db).await?;
                redis_driver::check_json_module(&mut *con).await
            }
            RedisConnection::Cluster(cluster) => {
                redis_driver::ensure_cluster_database(cluster, db).await?;
                let mut con = redis_driver::cluster_any_connection_in_db(cluster, db).await?;
                redis_driver::check_json_module(&mut con).await
            }
        },
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_set_ttl_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    ttl: i64,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::set_ttl(&mut *con, &key, ttl).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::set_ttl(&mut con, &key, ttl).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_set_expire_at_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    expire_at: i64,
) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::set_expire_at(&mut *con, &key, expire_at).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::set_expire_at(&mut con, &key, expire_at).await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_set_keys_ttl_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raws: &[String],
    ttl: i64,
) -> Result<RedisKeysExpiryResult, String> {
    apply_redis_keys_expiry(state, connection_id, db, key_raws, RedisKeysExpiry::from_ttl(ttl)).await
}

pub async fn redis_set_keys_expire_at_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raws: &[String],
    expire_at: i64,
) -> Result<RedisKeysExpiryResult, String> {
    apply_redis_keys_expiry(state, connection_id, db, key_raws, RedisKeysExpiry::At(expire_at)).await
}

/// Applies one expiration policy to every selected key, reporting per-key misses.
async fn apply_redis_keys_expiry(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raws: &[String],
    expiry: RedisKeysExpiry,
) -> Result<RedisKeysExpiryResult, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let keys: Result<Vec<Vec<u8>>, String> =
                key_raws.iter().map(|key| redis_driver::redis_key_raw_to_bytes(key)).collect();
            let keys = keys?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::set_keys_expiry(&mut *con, &keys, expiry).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    // A cluster pipeline cannot span slots, so every key keeps
                    // its own slot-routed connection, like `redis_delete_keys`.
                    let mut result = RedisKeysExpiryResult::default();
                    for key in &keys {
                        let mut con = redis_driver::cluster_key_connection_in_db(cluster, key, db).await?;
                        let applied =
                            redis_driver::set_keys_expiry(&mut con, std::slice::from_ref(key), expiry).await?;
                        result.applied += applied.applied;
                        result.missing_key_raws.extend(applied.missing_key_raws);
                    }
                    Ok(result)
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_delete_keys_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raws: &[String],
) -> Result<u64, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let keys: Result<Vec<Vec<u8>>, String> =
                key_raws.iter().map(|k| redis_driver::redis_key_raw_to_bytes(k)).collect();
            let keys = keys?;
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::delete_keys(&mut *con, &keys).await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut deleted = 0;
                    for key in &keys {
                        let mut con = redis_driver::cluster_key_connection_in_db(cluster, key, db).await?;
                        deleted += redis_driver::delete_keys(&mut con, std::slice::from_ref(key)).await?;
                    }
                    Ok(deleted)
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

/// Deletes every key under a key-browser group.
///
/// The browser only holds the part of a group's subtree it has scanned, so a
/// delete driven by the loaded rows silently leaves the rest behind. The group
/// is identified by its `SCAN MATCH` pattern instead, and both the direct and
/// the cluster path walk the whole keyspace for that pattern.
pub async fn redis_delete_keys_by_pattern_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    pattern: &str,
) -> Result<u64, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    let mut limit = redis_scan_count_limit(state, connection_id).await;
    let result = match &pool {
        PoolKind::Redis(redis) => match redis.as_ref() {
            RedisConnection::Direct(con) => {
                let mut con = con.lock().await;
                redis_driver::select_db(&mut *con, db).await?;
                redis_driver::delete_keys_by_pattern(
                    &mut *con,
                    pattern,
                    redis_driver::DELETE_KEYS_BY_PATTERN_SCAN_COUNT,
                    &mut limit,
                )
                .await
            }
            RedisConnection::Cluster(cluster) => {
                redis_driver::ensure_cluster_database(cluster, db).await?;
                // One node's SCAN only covers its own slots, so the subtree is
                // scanned node-by-node through the shared cluster cursor and
                // every key keeps its slot-routed connection, like
                // `redis_delete_keys_in_db_core`.
                let mut cursor = 0u64;
                let mut deleted = 0u64;
                let total = loop {
                    let page = redis_driver::scan_cluster_keys_batch_in_db_with_limit(
                        cluster,
                        db,
                        cursor,
                        pattern,
                        redis_driver::DELETE_KEYS_BY_PATTERN_SCAN_COUNT,
                        1,
                        false,
                        &mut limit,
                    )
                    .await?;
                    for key in &page.keys {
                        let raw = redis_driver::redis_key_raw_to_bytes(&key.key_raw)?;
                        let mut con = redis_driver::cluster_key_connection_in_db(cluster, &raw, db).await?;
                        deleted += redis_driver::delete_keys(&mut con, std::slice::from_ref(&raw)).await?;
                    }
                    cursor = page.cursor;
                    if cursor == 0 {
                        break deleted;
                    }
                };
                Ok(total)
            }
        },
        _ => return Err("Not a Redis connection".to_string()),
    };
    remember_redis_scan_count_limit(state, connection_id, limit).await;
    result
}

pub async fn redis_flush_db_core(state: &AppState, connection_id: &str, db: u32) -> Result<(), String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => match redis.as_ref() {
            RedisConnection::Direct(con) => {
                let mut con = con.lock().await;
                redis_driver::select_db(&mut *con, db).await?;
                redis_driver::flush_db(&mut *con).await
            }
            RedisConnection::Cluster(cluster) => {
                redis_driver::ensure_cluster_database(cluster, db).await?;
                redis_driver::flush_cluster_in_db(cluster, db).await
            }
        },
        _ => Err("Not a Redis connection".to_string()),
    }
}

/// Writes available to the CLI have effects within the selected logical database.
pub fn is_redis_cli_write(command: &str) -> bool {
    matches!(command, "SET" | "HSET" | "INCR" | "DECR" | "LPUSH" | "RPUSH" | "SADD" | "ZADD")
}

pub async fn redis_execute_command_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    command: &str,
    skip_safety_check: bool,
) -> Result<RedisCommandResult, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => match redis.as_ref() {
            RedisConnection::Direct(con) => {
                let mut con = con.lock().await;
                redis_driver::execute_console_command(&mut *con, db, command, skip_safety_check).await
            }
            RedisConnection::Cluster(cluster) => {
                let argv = cluster_console_argv(command)?;
                redis_driver::ensure_cluster_database(cluster, db).await?;
                let mut con = if command_may_target_first_key(&argv) {
                    redis_driver::cluster_key_connection_in_db(cluster, &argv[1], db).await?
                } else {
                    redis_driver::cluster_any_connection_in_db(cluster, db).await?
                };
                redis_driver::execute_command(&mut con, command, skip_safety_check).await
            }
        },
        _ => Err("Not a Redis connection".to_string()),
    }
}

fn cluster_console_argv(command: &str) -> Result<Vec<Vec<u8>>, String> {
    let argv = redis_driver::parse_command_argv(command)?;
    if argv.first().is_some_and(|name| name.eq_ignore_ascii_case(b"SELECT")) {
        return Err(
            "SELECT is not available on a shared cluster connection; switch databases using the database picker"
                .to_string(),
        );
    }
    Ok(argv)
}

fn command_may_target_first_key(argv: &[Vec<u8>]) -> bool {
    if argv.len() < 2 {
        return false;
    }
    let cmd = String::from_utf8_lossy(&argv[0]).to_ascii_uppercase();
    !matches!(
        cmd.as_str(),
        "PING" | "INFO" | "DBSIZE" | "TIME" | "ROLE" | "CLUSTER" | "CLIENT" | "COMMAND" | "HELLO" | "AUTH" | "QUIT"
    )
}

pub async fn redis_load_more_in_db_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raw: &str,
    key_type: &str,
    cursor: u64,
    count: usize,
    filter: Option<&str>,
    sort_direction: Option<&str>,
) -> Result<RedisCollectionPage, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => {
            let key = redis_driver::redis_key_raw_to_bytes(key_raw)?;
            let scope = redis_driver::RedisOperationScope { connection_id: connection_id.to_string(), db };
            match redis.as_ref() {
                RedisConnection::Direct(con) => {
                    let mut con = con.lock().await;
                    redis_driver::select_db(&mut *con, db).await?;
                    redis_driver::load_more_collection_scoped(
                        &mut *con,
                        &key,
                        key_type,
                        cursor,
                        count,
                        filter,
                        sort_direction,
                        &scope,
                    )
                    .await
                }
                RedisConnection::Cluster(cluster) => {
                    redis_driver::ensure_cluster_database(cluster, db).await?;
                    let mut con = redis_driver::cluster_key_connection_in_db(cluster, &key, db).await?;
                    redis_driver::load_more_collection_scoped(
                        &mut con,
                        &key,
                        key_type,
                        cursor,
                        count,
                        filter,
                        sort_direction,
                        &scope,
                    )
                    .await
                }
            }
        }
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_publish_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    channel: &str,
    message: &str,
) -> Result<u64, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => match redis.as_ref() {
            RedisConnection::Direct(con) => {
                let mut con = con.lock().await;
                redis_driver::select_db(&mut *con, db).await?;
                redis_driver::publish_message(&mut *con, channel, message).await
            }
            RedisConnection::Cluster(cluster) => {
                redis_driver::ensure_cluster_database(cluster, db).await?;
                let mut con = redis_driver::cluster_any_connection_in_db(cluster, db).await?;
                redis_driver::publish_message(&mut con, channel, message).await
            }
        },
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_create_monitor_core(state: &AppState, connection_id: &str) -> Result<redis::aio::Monitor, String> {
    let config = state.configs.read().await.get(connection_id).ok_or("Connection config not found")?.clone();
    if config.db_type != crate::models::connection::DatabaseType::Redis {
        return Err("Not a Redis connection".to_string());
    }
    if config.uses_redis_sentinel() || config.uses_redis_cluster() {
        return Err(
            "MONITOR requires a direct Redis node connection; connect to the node you want to monitor".to_string()
        );
    }
    let (host, port) = state.connection_host_port(connection_id, &config).await?;
    let mut runtime_config = config.clone();
    state.apply_session_credential(&config, &mut runtime_config, connection_id);
    redis_driver::connect_monitor(
        &runtime_config,
        &host,
        port,
        std::time::Duration::from_secs(config.effective_connect_timeout_secs()),
    )
    .await
}

pub async fn redis_create_pubsub_core(state: &AppState, connection_id: &str) -> Result<redis::aio::PubSub, String> {
    let configs = state.configs.read().await;
    let config = configs.get(connection_id).ok_or("Connection config not found")?.clone();
    drop(configs);

    if config.db_type != crate::models::connection::DatabaseType::Redis {
        return Err("Not a Redis connection".to_string());
    }

    let (host, port) = state.connection_host_port(connection_id, &config).await?;
    let timeout = std::time::Duration::from_secs(config.effective_connect_timeout_secs());
    redis_driver::connect_pubsub(&config, &host, port, timeout).await
}

pub async fn redis_slowlog_get_core(
    state: &AppState,
    connection_id: &str,
    count: usize,
    node_host: Option<String>,
    node_port: Option<u16>,
) -> Result<Vec<redis_driver::RedisSlowlogEntry>, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => match redis.as_ref() {
            RedisConnection::Direct(con) => {
                let mut con = con.lock().await;
                // SLOWLOG is a server-level command, no select_db needed
                redis_driver::get_slowlog(&mut *con, count).await
            }
            RedisConnection::Cluster(cluster) => {
                if let (Some(host), Some(port)) = (node_host.as_ref(), node_port) {
                    let endpoint = redis_driver::RedisNodeEndpoint { host: host.clone(), port };
                    let mut con = redis_driver::connect_cluster_node(cluster, &endpoint).await?;
                    redis_driver::get_slowlog(&mut con, count).await
                } else {
                    // No node specified — return empty (frontend enforces selection)
                    Ok(Vec::new())
                }
            }
        },
        _ => Err("Not a Redis connection".to_string()),
    }
}

pub async fn redis_cluster_master_nodes_core(
    state: &AppState,
    connection_id: &str,
) -> Result<Vec<redis_driver::RedisNodeEndpoint>, String> {
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Not found")?;
    match &pool {
        PoolKind::Redis(redis) => match redis.as_ref() {
            RedisConnection::Cluster(cluster) => redis_driver::cluster_master_nodes(cluster).await,
            _ => Ok(Vec::new()),
        },
        _ => Err("Not a Redis connection".to_string()),
    }
}

#[cfg(test)]
mod cluster_database_tests {
    #[test]
    fn cluster_console_rejects_parsed_select_with_picker_guidance() {
        for command in ["SELECT 1", "select 1", "\"SeLeCt\" 1", "SELE\\CT 1"] {
            let error = super::cluster_console_argv(command).unwrap_err();
            assert!(error.contains("database picker"), "{command}: {error}");
            assert!(!error.contains("only supports db0"));
        }
        assert_eq!(super::cluster_console_argv("GET key").unwrap(), [b"GET".to_vec(), b"key".to_vec()]);
        assert!(super::cluster_console_argv("\"").is_err());
    }
}

#[cfg(test)]
mod mcp_cluster_scan_tests {
    use super::{parse_mcp_cluster_scan, redis_driver};

    #[test]
    fn parses_cluster_scan_options_and_opaque_cursor() {
        let argv = dbx_core_test_scan_argv("SCAN 184467 MATCH \"order:*\" COUNT 50");
        assert_eq!(parse_mcp_cluster_scan(&argv).unwrap(), (184467, "order:*".to_string(), 50));
    }

    #[test]
    fn defaults_match_and_count_and_rejects_unsupported_options() {
        assert_eq!(parse_mcp_cluster_scan(&dbx_core_test_scan_argv("SCAN 0")).unwrap(), (0, "*".into(), 10));
        assert_eq!(parse_mcp_cluster_scan(&dbx_core_test_scan_argv("SCAN 0 COUNT 5000")).unwrap().2, 200);
        assert!(parse_mcp_cluster_scan(&dbx_core_test_scan_argv("SCAN 0 TYPE string")).is_err());
        assert!(parse_mcp_cluster_scan(&dbx_core_test_scan_argv("SCAN 0 MATCH")).is_err());
        assert!(parse_mcp_cluster_scan(&dbx_core_test_scan_argv("SCAN x")).is_err());
    }

    fn dbx_core_test_scan_argv(command: &str) -> Vec<Vec<u8>> {
        redis_driver::parse_command_argv(command).unwrap()
    }
}

#[cfg(test)]
mod scan_count_limit_tests {
    use super::*;

    async fn test_state(dir: &std::path::Path) -> AppState {
        AppState::new(crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap())
    }

    #[tokio::test]
    async fn scan_count_limit_is_remembered_per_connection() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path()).await;

        assert_eq!(state.redis_scan_count_limit("conn-a").await, None);

        // A limit the driver learned is kept, so the next page of the same
        // connection starts at it instead of paying for the rejection again.
        remember_redis_scan_count_limit(&state, "conn-a", RedisScanCountLimit::with_max_count(Some(10_000))).await;
        assert_eq!(state.redis_scan_count_limit("conn-a").await, Some(10_000));
        assert_eq!(redis_scan_count_limit(&state, "conn-a").await.max_count(), Some(10_000));

        // Nothing is stored for a server that accepted the request, and one
        // connection never speaks for another.
        remember_redis_scan_count_limit(&state, "conn-b", RedisScanCountLimit::new()).await;
        assert_eq!(state.redis_scan_count_limit("conn-b").await, None);
        assert_eq!(state.redis_scan_count_limit_count().await, 1);
    }
}

pub async fn redis_transfer_keys_core(
    state: &AppState,
    connection_id: &str,
    db: u32,
    key_raws: &[String],
    action: &redis_driver::RedisTransfer,
) -> Result<Vec<redis_driver::RedisTransferResult>, String> {
    action.validate(db, key_raws.len())?;
    let keys = key_raws.iter().map(|key| redis_driver::redis_key_raw_to_bytes(key)).collect::<Result<Vec<_>, _>>()?;
    ensure_redis_pool(state, connection_id).await?;
    let pool = state.pool_handle(connection_id).await.ok_or("Connection not found")?;
    let PoolKind::Redis(redis) = &pool else {
        return Err("Not a Redis connection".into());
    };
    match redis.as_ref() {
        RedisConnection::Direct(con) => {
            let mut con = con.lock().await;
            redis_driver::select_db(&mut *con, db).await?;
            redis_driver::transfer_keys(&mut *con, db, &keys, action, true).await
        }
        RedisConnection::Cluster(cluster) => {
            use redis_driver::RedisTransfer;
            if let RedisTransfer::Copy { target, .. } | RedisTransfer::Move { target } = action {
                redis_driver::ensure_cluster_database(cluster, *target).await?;
            }
            let mut results = Vec::with_capacity(keys.len());
            for key in &keys {
                let mut con = redis_driver::cluster_key_connection_in_db(cluster, key, db).await?;
                let single = std::slice::from_ref(key);
                results.extend(redis_driver::transfer_keys(&mut con, db, single, action, false).await?);
            }
            Ok(results)
        }
    }
}
