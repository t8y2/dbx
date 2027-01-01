use super::{redis_key_bytes_to_raw, redis_key_raw_to_bytes, select_db, ConnectionLike, Pipeline};
use serde::{Deserialize, Serialize};
use std::time::Instant;

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum RedisTransfer {
    Copy { target: u32, replace: bool },
    Move { target: u32 },
    Dump,
    Restore { payload: String, ttl_ms: i64, replace: bool },
}

impl RedisTransfer {
    pub fn write_command(&self) -> Option<&'static str> {
        match self {
            Self::Copy { .. } => Some("COPY"),
            Self::Move { .. } => Some("MOVE"),
            Self::Restore { .. } => Some("RESTORE"),
            Self::Dump => None,
        }
    }

    pub fn validate(&self, db: u32, count: usize) -> Result<(), String> {
        match self {
            Self::Copy { target, .. } | Self::Move { target } if *target == db => {
                Err("Select a different destination database".into())
            }
            Self::Copy { .. } | Self::Move { .. } if (1..=128).contains(&count) => Ok(()),
            Self::Dump | Self::Restore { .. } if count == 1 => Ok(()),
            _ => Err("Invalid Redis transfer batch size".into()),
        }
    }
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum RedisTransferResult {
    Applied,
    Skipped,
    Failed { message: String },
    Dumped { payload: String, ttl_ms: i64 },
}

type Outcome = Result<RedisTransferResult, String>;

fn outcome(result: Outcome) -> RedisTransferResult {
    result.unwrap_or_else(|message| RedisTransferResult::Failed { message })
}

// DUMP omits expiration. Read both in one transaction so concurrent writers
// cannot attach the TTL of a different value to the exported payload.
async fn snapshot<C: ConnectionLike + Send + Sync + Unpin>(
    con: &mut C,
    key: &[u8],
) -> Result<Option<(Vec<u8>, i64)>, String> {
    let (data, ttl): (Option<Vec<u8>>, i64) = redis::pipe()
        .atomic()
        .cmd("DUMP")
        .arg(key)
        .cmd("PTTL")
        .arg(key)
        .query_async(con)
        .await
        .map_err(|e| e.to_string())?;
    Ok(data.filter(|_| ttl == -1 || ttl > 0).map(|bytes| (bytes, ttl)))
}

async fn restore<C: ConnectionLike + Send + Sync + Unpin>(
    con: &mut C,
    key: &[u8],
    payload: &[u8],
    ttl: i64,
    replace: bool,
) -> Outcome {
    if ttl != -1 && ttl <= 0 {
        return Err("Invalid Redis backup TTL".into());
    }
    let mut command = redis::cmd("RESTORE");
    command.arg(key).arg(ttl.max(0)).arg(payload);
    if replace {
        command.arg("REPLACE");
    }
    match command.query_async::<()>(con).await {
        Ok(()) => Ok(RedisTransferResult::Applied),
        Err(e) if !replace && e.code() == Some("BUSYKEY") => Ok(RedisTransferResult::Skipped),
        Err(e) => Err(e.to_string()),
    }
}

// Only direct connections hold an exclusive lock across SELECT. Never emulate
// MOVE with RESTORE + DEL: an intervening write could delete a newer value.
async fn legacy_copy<C: ConnectionLike + Send + Sync + Unpin>(
    con: &mut C,
    db: u32,
    key: &[u8],
    target: u32,
    replace: bool,
) -> Result<RedisTransferResult, String> {
    let start = Instant::now();
    let Some((bytes, ttl)) = snapshot(con, key).await? else {
        return Ok(RedisTransferResult::Skipped);
    };
    select_db(con, target).await?;
    let remaining = if ttl > 0 { ttl - start.elapsed().as_millis() as i64 } else { ttl };
    let result = if ttl > 0 && remaining <= 0 {
        Ok(RedisTransferResult::Skipped)
    } else {
        restore(con, key, &bytes, remaining, replace).await
    };
    select_db(con, db).await?;
    result
}

pub async fn transfer_keys<C: ConnectionLike + Send + Sync + Unpin>(
    con: &mut C,
    db: u32,
    keys: &[Vec<u8>],
    action: &RedisTransfer,
    direct: bool,
) -> Result<Vec<RedisTransferResult>, String> {
    action.validate(db, keys.len())?;
    let mut pipe = Pipeline::with_capacity(keys.len());
    match action {
        RedisTransfer::Dump => {
            let result = match snapshot(con, &keys[0]).await? {
                Some((bytes, ttl_ms)) => {
                    RedisTransferResult::Dumped { payload: redis_key_bytes_to_raw(&bytes), ttl_ms }
                }
                None => RedisTransferResult::Skipped,
            };
            return Ok(vec![result]);
        }
        RedisTransfer::Restore { payload, ttl_ms, replace } => {
            let bytes = redis_key_raw_to_bytes(payload)?;
            return Ok(vec![outcome(restore(con, &keys[0], &bytes, *ttl_ms, *replace).await)]);
        }
        RedisTransfer::Copy { target, replace } => {
            if direct
                && keys.iter().any(|key| super::unsafe_error_arg(key))
                && !super::command_available(con, "COPY").await.map_err(|error| error.to_string())?
            {
                let mut results = Vec::with_capacity(keys.len());
                for key in keys {
                    results.push(legacy_copy(con, db, key, *target, *replace).await?);
                }
                return Ok(results);
            }
            for key in keys {
                pipe.cmd("COPY").arg(key.as_slice()).arg(key.as_slice()).arg("DB").arg(*target);
                if *replace {
                    pipe.arg("REPLACE");
                }
            }
        }
        RedisTransfer::Move { target } => {
            for key in keys {
                pipe.cmd("MOVE").arg(key.as_slice()).arg(*target);
            }
        }
    }
    let replies: Vec<redis::RedisResult<i64>> =
        pipe.ignore_errors().query_async(con).await.map_err(|e| e.to_string())?;
    if replies.len() != keys.len() {
        return Err("Incomplete Redis transfer response".into());
    }
    let mut results = Vec::with_capacity(keys.len());
    for (key, reply) in keys.iter().zip(replies) {
        let result = match reply {
            Ok(1) => RedisTransferResult::Applied,
            Ok(0) => RedisTransferResult::Skipped,
            Ok(_) => return Err("Unexpected Redis transfer response".into()),
            Err(e) => {
                if let RedisTransfer::Copy { target, replace } = action {
                    if direct
                        && e.code() == Some("ERR")
                        && e.detail().unwrap_or_default().to_ascii_lowercase().starts_with("unknown command")
                    {
                        // Abort on connection/selection errors: subsequent keys must never read the wrong DB.
                        results.push(legacy_copy(con, db, key, *target, *replace).await?);
                        continue;
                    }
                }
                RedisTransferResult::Failed { message: e.to_string() }
            }
        };
        results.push(result);
    }
    Ok(results)
}
