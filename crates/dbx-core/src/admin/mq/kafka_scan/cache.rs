//! Bounded, append-only SQLite segment cache for Kafka message scanning.
//!
//! Strictly mirrors the invariants designed in `kafka-pilot`:
//! - I1: `cache_meta` counters equal live aggregate of `cache_messages` (atomic in-tx + startup reconcile).
//! - I2: Every segment `[start, end)` only records broker-confirmed `read_committed` boundaries.
//! - I3: Deletions (`enforce`, `evict_below`, `evict_partition`, GC) synchronously shrink or drop segments.
//! - I4: Segments per partition are always merged (non-overlapping, non-adjacent).
//! - I5: Dual hard caps (`max_entries` & logical `max_bytes`) + 1.6x physical guard.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::mq::config::MqAdminConfig;
use crate::mq::kafka_scan::filter::RawKafkaRecord;
use crate::mq::types::{KafkaCacheClearResult, KafkaCacheConfig, KafkaCacheStats};

pub const DEFAULT_CACHE_MAX_ENTRIES: u64 = 200_000;
pub const DEFAULT_CACHE_MAX_BYTES: u64 = 50 * 1024 * 1024; // 50 MiB
const EVICT_BATCH_SIZE: i64 = 5_000;
const STREAM_BATCH_SIZE: i64 = 5_000;
const GC_INTERVAL_MS: i64 = 24 * 60 * 60 * 1000;
const TOPIC_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;

const CACHE_DB_FILENAME: &str = "kafka-cache.db";
const CACHE_CONFIG_FILENAME: &str = "kafka-cache-config.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SerializedHeader {
    k: String,
    v: String,
}

#[derive(Debug, Clone, Default)]
pub struct AppendOutcome {
    pub added_entries: u64,
    pub evicted_entries: u64,
    pub trimmed_by_physical_guard: bool,
}

/// Computes a non-secret cluster fingerprint for cache scoping.
/// Excludes passwords/tokens; includes sorted brokers, SASL mechanism/user, TLS mode and CA fingerprint.
pub fn compute_cluster_key(cfg: &MqAdminConfig) -> String {
    let mut servers: Vec<String> = cfg
        .extra
        .get("bootstrapServers")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .split(',')
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    servers.sort();
    servers.dedup();

    let sasl_mech = cfg.extra.get("saslMechanism").and_then(|v| v.as_str()).unwrap_or("").trim().to_ascii_uppercase();
    let sasl_user = cfg.extra.get("saslUsername").and_then(|v| v.as_str()).unwrap_or("").trim();
    let sec_proto =
        cfg.extra.get("securityProtocol").and_then(|v| v.as_str()).unwrap_or("PLAINTEXT").trim().to_ascii_uppercase();

    let ca_fp = cfg
        .tls
        .as_ref()
        .map(|t| t.ca_cert_path.trim())
        .filter(|p| !p.is_empty())
        .and_then(|p| fs::read(p).ok())
        .map(|bytes| {
            let digest = Sha256::digest(&bytes);
            hex_prefix(&digest, 8)
        })
        .unwrap_or_default();

    let raw =
        format!("{}|{}|{}|{}|{}|{}", servers.join(","), sec_proto, sasl_mech, sasl_user, cfg.tls_skip_verify, ca_fp);
    let digest = Sha256::digest(raw.as_bytes());
    hex_prefix(&digest, 16)
}

fn hex_prefix(bytes: &[u8], byte_len: usize) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let take = bytes.len().min(byte_len);
    let mut out = String::with_capacity(take * 2);
    for &b in &bytes[..take] {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn normalize_cache_config(mut cfg: KafkaCacheConfig) -> KafkaCacheConfig {
    if cfg.max_entries == 0 {
        cfg.max_entries = DEFAULT_CACHE_MAX_ENTRIES;
    }
    if cfg.max_bytes == 0 {
        cfg.max_bytes = DEFAULT_CACHE_MAX_BYTES;
    }
    cfg
}

pub fn load_cache_config(data_dir: &Path) -> KafkaCacheConfig {
    let path = data_dir.join(CACHE_CONFIG_FILENAME);
    let parsed = fs::read_to_string(&path).ok().and_then(|raw| serde_json::from_str::<KafkaCacheConfig>(&raw).ok());
    normalize_cache_config(parsed.unwrap_or(KafkaCacheConfig {
        enabled: false,
        max_entries: DEFAULT_CACHE_MAX_ENTRIES,
        max_bytes: DEFAULT_CACHE_MAX_BYTES,
    }))
}

pub fn save_cache_config(data_dir: &Path, cfg: &KafkaCacheConfig) -> Result<KafkaCacheConfig, String> {
    let normalized = normalize_cache_config(cfg.clone());
    fs::create_dir_all(data_dir).map_err(|e| format!("Failed to create data dir: {e}"))?;
    let path = data_dir.join(CACHE_CONFIG_FILENAME);
    let json = serde_json::to_string_pretty(&normalized).map_err(|e| format!("Serialize cache config: {e}"))?;
    fs::write(&path, json).map_err(|e| format!("Write cache config: {e}"))?;
    Ok(normalized)
}

fn set_private_db_permissions(db_path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::Permissions::from_mode(0o600);
        let _ = fs::set_permissions(db_path, mode.clone());
        if let Some(base) = db_path.to_str() {
            for suffix in ["-wal", "-shm"] {
                let sidecar = PathBuf::from(format!("{base}{suffix}"));
                if sidecar.exists() {
                    let _ = fs::set_permissions(&sidecar, mode.clone());
                }
            }
        }
    }
    #[cfg(not(unix))]
    let _ = db_path;
}

pub struct KafkaCacheStore {
    conn: Connection,
    db_path: PathBuf,
    data_dir: PathBuf,
    cfg: KafkaCacheConfig,
}

impl KafkaCacheStore {
    pub fn stats_readonly(data_dir: &Path) -> Result<KafkaCacheStats, String> {
        let cfg = load_cache_config(data_dir);
        let db_path = data_dir.join(CACHE_DB_FILENAME);
        if !db_path.exists() {
            return Ok(KafkaCacheStats {
                enabled: cfg.enabled,
                total_entries: 0,
                total_bytes: 0,
                physical_bytes: 0,
                max_entries: cfg.max_entries,
                max_bytes: cfg.max_bytes,
                total_hits: 0,
                total_fetches: 0,
                total_evicted: 0,
                topic_count: 0,
                corrupt_files: 0,
            });
        }
        let store = Self::open_with_config(data_dir, cfg)?;
        store.stats()
    }

    pub fn open(data_dir: &Path) -> Result<Self, String> {
        let cfg = load_cache_config(data_dir);
        Self::open_with_config(data_dir, cfg)
    }

    pub fn open_with_config(data_dir: &Path, cfg: KafkaCacheConfig) -> Result<Self, String> {
        fs::create_dir_all(data_dir).map_err(|e| format!("Failed to create cache dir: {e}"))?;
        let db_path = data_dir.join(CACHE_DB_FILENAME);
        let cfg = normalize_cache_config(cfg);

        let conn = Connection::open(&db_path).map_err(|e| format!("Open Kafka cache DB: {e}"))?;
        let had_meta_table: bool = conn
            .query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='cache_meta')", [], |r| {
                r.get(0)
            })
            .unwrap_or(false);

        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA synchronous = NORMAL;
             PRAGMA auto_vacuum = INCREMENTAL;",
        )
        .map_err(|e| format!("Configure Kafka cache pragmas: {e}"))?;

        set_private_db_permissions(&db_path);

        let mut store = Self { conn, db_path, data_dir: data_dir.to_path_buf(), cfg };
        store.init_schema()?;
        if !had_meta_table || store.needs_reconcile() {
            store.reconcile_meta()?;
        }
        let _ = store.maybe_gc_stale_topics();
        let _ = store.enforce();
        Ok(store)
    }

    pub fn config(&self) -> &KafkaCacheConfig {
        &self.cfg
    }

    fn init_schema(&self) -> Result<(), String> {
        self.conn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS cache_topics (
                    cluster_key TEXT NOT NULL,
                    topic_id    TEXT NOT NULL,
                    topic       TEXT NOT NULL,
                    last_hit_at INTEGER NOT NULL,
                    PRIMARY KEY (cluster_key, topic_id)
                );
                CREATE TABLE IF NOT EXISTS cache_messages (
                    cluster_key  TEXT    NOT NULL,
                    topic_id     TEXT    NOT NULL,
                    partition    INTEGER NOT NULL,
                    offset       INTEGER NOT NULL,
                    ts           INTEGER NOT NULL,
                    key          BLOB,
                    value        BLOB,
                    headers_json TEXT    NOT NULL DEFAULT '[]',
                    size         INTEGER NOT NULL,
                    PRIMARY KEY (cluster_key, topic_id, partition, offset)
                );
                CREATE INDEX IF NOT EXISTS idx_cache_messages_group
                    ON cache_messages (cluster_key, topic_id);
                CREATE TABLE IF NOT EXISTS cache_segments (
                    cluster_key  TEXT    NOT NULL,
                    topic_id     TEXT    NOT NULL,
                    partition    INTEGER NOT NULL,
                    start_offset INTEGER NOT NULL,
                    end_offset   INTEGER NOT NULL,
                    PRIMARY KEY (cluster_key, topic_id, partition, start_offset)
                );
                CREATE TABLE IF NOT EXISTS cache_meta (
                    id            INTEGER PRIMARY KEY CHECK (id = 1),
                    total_entries INTEGER NOT NULL DEFAULT 0,
                    total_bytes   INTEGER NOT NULL DEFAULT 0,
                    total_hits    INTEGER NOT NULL DEFAULT 0,
                    total_fetches INTEGER NOT NULL DEFAULT 0,
                    total_evicted INTEGER NOT NULL DEFAULT 0,
                    last_gc_at    INTEGER NOT NULL DEFAULT 0
                );
                INSERT OR IGNORE INTO cache_meta (id) VALUES (1);",
            )
            .map_err(|e| format!("Init Kafka cache schema: {e}"))
    }

    fn needs_reconcile(&self) -> bool {
        let row: Result<(i64, i64), _> =
            self.conn.query_row("SELECT total_entries, total_bytes FROM cache_meta WHERE id = 1", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            });
        match row {
            Ok((entries, bytes)) => entries < 0 || bytes < 0,
            Err(_) => true,
        }
    }

    fn reconcile_meta(&mut self) -> Result<(), String> {
        let tx = self.conn.transaction().map_err(|e| format!("Begin reconcile tx: {e}"))?;
        let (cnt, bytes): (i64, i64) = tx
            .query_row("SELECT COUNT(*), COALESCE(SUM(size), 0) FROM cache_messages", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .map_err(|e| format!("Aggregate cache_messages: {e}"))?;
        tx.execute("UPDATE cache_meta SET total_entries = ?1, total_bytes = ?2 WHERE id = 1", params![cnt, bytes])
            .map_err(|e| format!("Update cache_meta reconcile: {e}"))?;
        tx.commit().map_err(|e| format!("Commit reconcile tx: {e}"))
    }

    fn maybe_gc_stale_topics(&mut self) -> Result<(), String> {
        let now = now_ms();
        let last_gc: i64 =
            self.conn.query_row("SELECT last_gc_at FROM cache_meta WHERE id = 1", [], |r| r.get(0)).unwrap_or(0);
        if now - last_gc < GC_INTERVAL_MS {
            return Ok(());
        }
        let cutoff = now - TOPIC_TTL_MS;
        let stale_groups: Vec<(String, String)> = {
            let mut stmt = self
                .conn
                .prepare("SELECT cluster_key, topic_id FROM cache_topics WHERE last_hit_at < ?1")
                .map_err(|e| format!("Prepare stale topic query: {e}"))?;
            let rows = stmt
                .query_map(params![cutoff], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| format!("Query stale topics: {e}"))?;
            rows.filter_map(Result::ok).collect()
        };

        let tx = self.conn.transaction().map_err(|e| format!("Begin GC tx: {e}"))?;
        for (ck, tid) in stale_groups {
            let (cnt, bytes): (i64, i64) = tx
                .query_row(
                    "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM cache_messages WHERE cluster_key = ?1 AND topic_id = ?2",
                    params![ck, tid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap_or((0, 0));
            tx.execute("DELETE FROM cache_messages WHERE cluster_key = ?1 AND topic_id = ?2", params![ck, tid])
                .map_err(|e| format!("GC delete messages: {e}"))?;
            tx.execute("DELETE FROM cache_segments WHERE cluster_key = ?1 AND topic_id = ?2", params![ck, tid])
                .map_err(|e| format!("GC delete segments: {e}"))?;
            tx.execute("DELETE FROM cache_topics WHERE cluster_key = ?1 AND topic_id = ?2", params![ck, tid])
                .map_err(|e| format!("GC delete topic: {e}"))?;
            if cnt > 0 {
                tx.execute(
                    "UPDATE cache_meta SET total_entries = MAX(0, total_entries - ?1), total_bytes = MAX(0, total_bytes - ?2), total_evicted = total_evicted + ?1 WHERE id = 1",
                    params![cnt, bytes],
                )
                .map_err(|e| format!("GC update meta: {e}"))?;
            }
        }
        tx.execute("UPDATE cache_meta SET last_gc_at = ?1 WHERE id = 1", params![now])
            .map_err(|e| format!("Update last_gc_at: {e}"))?;
        tx.commit().map_err(|e| format!("Commit GC tx: {e}"))
    }

    /// Evicts records below `log_start` and shrinks affected segments (I3).
    pub fn evict_below(
        &mut self,
        cluster_key: &str,
        topic_id: &str,
        partition: i32,
        log_start: i64,
    ) -> Result<u64, String> {
        if log_start <= 0 {
            return Ok(0);
        }
        let tx = self.conn.transaction().map_err(|e| format!("Begin evict_below tx: {e}"))?;
        let (cnt, bytes): (i64, i64) = tx
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM cache_messages
                 WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3 AND offset < ?4",
                params![cluster_key, topic_id, partition, log_start],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| format!("Count evict_below: {e}"))?;

        if cnt > 0 {
            tx.execute(
                "DELETE FROM cache_messages
                 WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3 AND offset < ?4",
                params![cluster_key, topic_id, partition, log_start],
            )
            .map_err(|e| format!("Delete evict_below: {e}"))?;
            tx.execute(
                "UPDATE cache_meta
                 SET total_entries = MAX(0, total_entries - ?1),
                     total_bytes = MAX(0, total_bytes - ?2),
                     total_evicted = total_evicted + ?1
                 WHERE id = 1",
                params![cnt, bytes],
            )
            .map_err(|e| format!("Update meta evict_below: {e}"))?;
        }

        // Always shrink segments whose start < log_start (even if sparse interval had 0 rows).
        shrink_segments_below(&tx, cluster_key, topic_id, partition, log_start)?;
        tx.commit().map_err(|e| format!("Commit evict_below tx: {e}"))?;
        Ok(cnt as u64)
    }

    /// Drops all cached messages and segments for a single partition (e.g. abnormal HWM regression).
    pub fn evict_partition(&mut self, cluster_key: &str, topic_id: &str, partition: i32) -> Result<u64, String> {
        let tx = self.conn.transaction().map_err(|e| format!("Begin evict_partition tx: {e}"))?;
        let (cnt, bytes): (i64, i64) = tx
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM cache_messages
                 WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3",
                params![cluster_key, topic_id, partition],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| format!("Count evict_partition: {e}"))?;
        if cnt > 0 {
            tx.execute(
                "DELETE FROM cache_messages WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3",
                params![cluster_key, topic_id, partition],
            )
            .map_err(|e| format!("Delete messages evict_partition: {e}"))?;
            tx.execute(
                "UPDATE cache_meta
                 SET total_entries = MAX(0, total_entries - ?1),
                     total_bytes = MAX(0, total_bytes - ?2),
                     total_evicted = total_evicted + ?1
                 WHERE id = 1",
                params![cnt, bytes],
            )
            .map_err(|e| format!("Update meta evict_partition: {e}"))?;
        }
        tx.execute(
            "DELETE FROM cache_segments WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3",
            params![cluster_key, topic_id, partition],
        )
        .map_err(|e| format!("Delete segments evict_partition: {e}"))?;
        tx.commit().map_err(|e| format!("Commit evict_partition tx: {e}"))?;
        Ok(cnt as u64)
    }

    /// Returns the maximum cached segment end offset for a partition (for HWM regression check).
    pub fn max_segment_end(&self, cluster_key: &str, topic_id: &str, partition: i32) -> Result<Option<i64>, String> {
        self.conn
            .query_row(
                "SELECT MAX(end_offset) FROM cache_segments
                 WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3",
                params![cluster_key, topic_id, partition],
                |r| r.get::<_, Option<i64>>(0),
            )
            .map_err(|e| format!("Query max_segment_end: {e}"))
    }

    /// Computes uncovered `[gap_start, gap_end)` sub-intervals inside `[from_offset, to_offset)`.
    pub fn compute_gaps(
        &self,
        cluster_key: &str,
        topic_id: &str,
        partition: i32,
        from_offset: i64,
        to_offset: i64,
    ) -> Result<Vec<(i64, i64)>, String> {
        if to_offset <= from_offset {
            return Ok(Vec::new());
        }
        let mut stmt = self
            .conn
            .prepare(
                "SELECT start_offset, end_offset FROM cache_segments
                 WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3
                   AND end_offset > ?4 AND start_offset < ?5
                 ORDER BY start_offset ASC",
            )
            .map_err(|e| format!("Prepare compute_gaps: {e}"))?;

        let segments: Vec<(i64, i64)> = stmt
            .query_map(params![cluster_key, topic_id, partition, from_offset, to_offset], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })
            .map_err(|e| format!("Query segments: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Read segments: {e}"))?;

        let mut gaps = Vec::new();
        let mut cursor = from_offset;
        for (seg_start, seg_end) in segments {
            if seg_start > cursor {
                gaps.push((cursor, seg_start.min(to_offset)));
            }
            if seg_end > cursor {
                cursor = seg_end.min(to_offset);
            }
            if cursor >= to_offset {
                break;
            }
        }
        if cursor < to_offset {
            gaps.push((cursor, to_offset));
        }
        Ok(gaps)
    }

    /// Atomically appends fetched records and merges `[seg_start, seg_end)` into `cache_segments` (I2/I4),
    /// then enforces dual bounds (I5) and the 1.6x physical guard.
    pub fn append_segment(
        &mut self,
        cluster_key: &str,
        topic_id: &str,
        topic: &str,
        partition: i32,
        seg_start: i64,
        seg_end: i64,
        records: &[RawKafkaRecord],
    ) -> Result<AppendOutcome, String> {
        if seg_end <= seg_start && records.is_empty() {
            return Ok(AppendOutcome::default());
        }
        let now = now_ms();
        let tx = self.conn.transaction().map_err(|e| format!("Begin append tx: {e}"))?;

        tx.execute(
            "INSERT INTO cache_topics (cluster_key, topic_id, topic, last_hit_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(cluster_key, topic_id) DO UPDATE SET topic = excluded.topic, last_hit_at = excluded.last_hit_at",
            params![cluster_key, topic_id, topic, now],
        )
        .map_err(|e| format!("Upsert cache_topics: {e}"))?;

        let mut added_count: i64 = 0;
        let mut added_bytes: i64 = 0;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT OR IGNORE INTO cache_messages
                     (cluster_key, topic_id, partition, offset, ts, key, value, headers_json, size)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                )
                .map_err(|e| format!("Prepare insert cache_messages: {e}"))?;

            let b64 = base64::engine::general_purpose::STANDARD;
            for rec in records {
                // Skip records whose raw value was truncated at the 16 MiB wire guard so cache stays exact.
                if rec.raw_value_truncated {
                    continue;
                }
                let hdrs: Vec<SerializedHeader> =
                    rec.headers.iter().map(|(k, v)| SerializedHeader { k: k.clone(), v: b64.encode(v) }).collect();
                let headers_json = serde_json::to_string(&hdrs).unwrap_or_else(|_| "[]".to_string());
                let size = rec.logical_size() as i64;
                let changed = stmt
                    .execute(params![
                        cluster_key,
                        topic_id,
                        rec.partition,
                        rec.offset,
                        rec.timestamp,
                        rec.key.as_deref(),
                        rec.value.as_deref(),
                        headers_json,
                        size,
                    ])
                    .map_err(|e| format!("Insert cache_message: {e}"))?;
                if changed > 0 {
                    added_count += 1;
                    added_bytes += size;
                }
            }
        }

        // Only advance segment coverage if no record in this batch was truncated at wire level.
        let has_wire_truncated = records.iter().any(|r| r.raw_value_truncated);
        if seg_end > seg_start && !has_wire_truncated {
            merge_segment_in_tx(&tx, cluster_key, topic_id, partition, seg_start, seg_end)?;
        }

        if added_count > 0 {
            tx.execute(
                "UPDATE cache_meta
                 SET total_entries = total_entries + ?1,
                     total_bytes = total_bytes + ?2
                 WHERE id = 1",
                params![added_count, added_bytes],
            )
            .map_err(|e| format!("Update cache_meta append: {e}"))?;
        }
        tx.commit().map_err(|e| format!("Commit append tx: {e}"))?;

        let mut outcome = AppendOutcome { added_entries: added_count as u64, ..Default::default() };
        outcome.evicted_entries += self.enforce()?;
        if self.apply_physical_guard()? {
            outcome.trimmed_by_physical_guard = true;
        }
        Ok(outcome)
    }

    /// Cursor-based batched streaming over `[from_offset, to_offset)`. Never materializes the full window.
    pub fn stream_range<F>(
        &self,
        cluster_key: &str,
        topic_id: &str,
        partition: i32,
        from_offset: i64,
        to_offset: i64,
        mut on_record: F,
    ) -> Result<u64, String>
    where
        F: FnMut(RawKafkaRecord) -> Result<bool, String>,
    {
        if to_offset <= from_offset {
            return Ok(0);
        }
        let b64 = base64::engine::general_purpose::STANDARD;
        let mut cursor = from_offset;
        let mut read_count = 0u64;

        let mut stmt = self
            .conn
            .prepare(
                "SELECT partition, offset, ts, key, value, headers_json
                 FROM cache_messages
                 WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3
                   AND offset >= ?4 AND offset < ?5
                 ORDER BY offset ASC
                 LIMIT ?6",
            )
            .map_err(|e| format!("Prepare stream_range: {e}"))?;

        loop {
            let batch: Vec<RawKafkaRecord> = stmt
                .query_map(params![cluster_key, topic_id, partition, cursor, to_offset, STREAM_BATCH_SIZE], |row| {
                    let p: i32 = row.get(0)?;
                    let off: i64 = row.get(1)?;
                    let ts: i64 = row.get(2)?;
                    let key: Option<Vec<u8>> = row.get(3)?;
                    let value: Option<Vec<u8>> = row.get(4)?;
                    let hdr_json: String = row.get(5)?;
                    let headers = serde_json::from_str::<Vec<SerializedHeader>>(&hdr_json)
                        .unwrap_or_default()
                        .into_iter()
                        .map(|h| {
                            let bytes = b64.decode(h.v.as_bytes()).unwrap_or_default();
                            (h.k, bytes)
                        })
                        .collect();
                    let raw_value_size = value.as_ref().map_or(0, Vec::len);
                    Ok(RawKafkaRecord {
                        partition: p,
                        offset: off,
                        timestamp: ts,
                        key,
                        value,
                        raw_value_size,
                        raw_value_truncated: false,
                        headers,
                    })
                })
                .map_err(|e| format!("Query stream_range: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("Decode stream_range row: {e}"))?;

            if batch.is_empty() {
                break;
            }
            let batch_len = batch.len();
            let last_offset = batch.last().map(|r| r.offset).unwrap_or(cursor);
            for rec in batch {
                read_count += 1;
                if !on_record(rec)? {
                    return Ok(read_count);
                }
            }
            cursor = last_offset + 1;
            if (batch_len as i64) < STREAM_BATCH_SIZE || cursor >= to_offset {
                break;
            }
        }
        Ok(read_count)
    }

    pub fn record_scan_metrics(
        &mut self,
        cluster_key: &str,
        topic_id: &str,
        topic: &str,
        hits: u64,
        fetches: u64,
    ) -> Result<(), String> {
        let now = now_ms();
        let tx = self.conn.transaction().map_err(|e| format!("Begin metrics tx: {e}"))?;
        tx.execute(
            "INSERT INTO cache_topics (cluster_key, topic_id, topic, last_hit_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(cluster_key, topic_id) DO UPDATE SET topic = excluded.topic, last_hit_at = excluded.last_hit_at",
            params![cluster_key, topic_id, topic, now],
        )
        .map_err(|e| format!("Touch cache_topics: {e}"))?;
        tx.execute(
            "UPDATE cache_meta SET total_hits = total_hits + ?1, total_fetches = total_fetches + ?2 WHERE id = 1",
            params![hits as i64, fetches as i64],
        )
        .map_err(|e| format!("Update cache_meta hits/fetches: {e}"))?;
        tx.commit().map_err(|e| format!("Commit metrics tx: {e}"))
    }

    /// Enforces both `max_entries` and `max_bytes` by evicting oldest prefixes and shrinking segments (I3/I5).
    pub fn enforce(&mut self) -> Result<u64, String> {
        let mut total_evicted = 0u64;
        loop {
            let (cur_entries, cur_bytes): (i64, i64) = self
                .conn
                .query_row("SELECT total_entries, total_bytes FROM cache_meta WHERE id = 1", [], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .map_err(|e| format!("Read cache_meta: {e}"))?;

            let over_e = cur_entries as u64 > self.cfg.max_entries;
            let over_b = cur_bytes as u64 > self.cfg.max_bytes;
            if !over_e && !over_b {
                break;
            }

            let del_limit = if over_e {
                ((cur_entries as u64 - self.cfg.max_entries) as i64).min(EVICT_BATCH_SIZE)
            } else {
                let need = (cur_bytes as u64 - self.cfg.max_bytes) as i64;
                let mut stmt = self
                    .conn
                    .prepare(
                        "SELECT size FROM cache_messages
                         ORDER BY cluster_key, topic_id, partition, offset ASC
                         LIMIT ?1",
                    )
                    .map_err(|e| format!("Prepare byte-cap probe: {e}"))?;
                let mut rows = stmt.query(params![EVICT_BATCH_SIZE]).map_err(|e| format!("Query byte-cap: {e}"))?;
                let mut freed = 0i64;
                let mut n = 0i64;
                while let Some(row) = rows.next().map_err(|e| format!("Next byte-cap: {e}"))? {
                    let sz: i64 = row.get(0).unwrap_or(0);
                    freed += sz;
                    n += 1;
                    if freed >= need {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
                n
            };

            let evicted = self.evict_oldest_n(del_limit)?;
            if evicted == 0 {
                break;
            }
            total_evicted += evicted;
        }
        if total_evicted > 0 {
            let _ = self.conn.execute_batch("PRAGMA incremental_vacuum(1024);");
        }
        Ok(total_evicted)
    }

    fn evict_oldest_n(&mut self, limit: i64) -> Result<u64, String> {
        if limit <= 0 {
            return Ok(0);
        }
        let tx = self.conn.transaction().map_err(|e| format!("Begin evict tx: {e}"))?;
        let victims: Vec<(i64, String, String, i32, i64, i64)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT rowid, cluster_key, topic_id, partition, offset, size
                     FROM cache_messages
                     ORDER BY cluster_key, topic_id, partition, offset ASC
                     LIMIT ?1",
                )
                .map_err(|e| format!("Prepare evict query: {e}"))?;
            let rows = stmt
                .query_map(params![limit], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i32>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, i64>(5)?,
                    ))
                })
                .map_err(|e| format!("Query evict victims: {e}"))?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| format!("Collect evict victims: {e}"))?
        };

        if victims.is_empty() {
            return Ok(0);
        }

        let mut freed_bytes = 0i64;
        let mut affected_partitions: BTreeSet<(String, String, i32)> = BTreeSet::new();
        let mut max_deleted_offset: std::collections::HashMap<(String, String, i32), i64> =
            std::collections::HashMap::new();

        {
            let mut del_stmt = tx
                .prepare("DELETE FROM cache_messages WHERE rowid = ?1")
                .map_err(|e| format!("Prepare delete victim: {e}"))?;
            for (rowid, ck, tid, part, off, sz) in &victims {
                del_stmt.execute(params![rowid]).map_err(|e| format!("Delete victim: {e}"))?;
                freed_bytes += *sz;
                let key = (ck.clone(), tid.clone(), *part);
                affected_partitions.insert(key.clone());
                max_deleted_offset
                    .entry(key)
                    .and_modify(|m| {
                        if *off > *m {
                            *m = *off;
                        }
                    })
                    .or_insert(*off);
            }
        }

        let cnt = victims.len() as i64;
        tx.execute(
            "UPDATE cache_meta
             SET total_entries = MAX(0, total_entries - ?1),
                 total_bytes = MAX(0, total_bytes - ?2),
                 total_evicted = total_evicted + ?1
             WHERE id = 1",
            params![cnt, freed_bytes],
        )
        .map_err(|e| format!("Update meta after evict: {e}"))?;

        // Prefix deletion invariant (I3): advance segments past the highest evicted offset in each affected partition.
        for key in affected_partitions {
            let floor = max_deleted_offset[&key] + 1;
            shrink_segments_below(&tx, &key.0, &key.1, key.2, floor)?;
        }

        tx.commit().map_err(|e| format!("Commit evict tx: {e}"))?;
        Ok(cnt as u64)
    }

    fn apply_physical_guard(&mut self) -> Result<bool, String> {
        let guard_bytes = ((self.cfg.max_bytes as f64) * 1.6).ceil() as u64;
        if self.physical_bytes() <= guard_bytes {
            return Ok(false);
        }
        let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum(4096);");
        if self.physical_bytes() <= guard_bytes {
            return Ok(false);
        }
        let cur_entries: i64 =
            self.conn.query_row("SELECT total_entries FROM cache_meta WHERE id = 1", [], |r| r.get(0)).unwrap_or(0);
        let extra = ((cur_entries as f64) * 0.1).ceil() as i64;
        if extra > 0 {
            let _ = self.evict_oldest_n(extra.min(EVICT_BATCH_SIZE));
            let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum(4096);");
        }
        if self.physical_bytes() > guard_bytes {
            let _ = self.conn.execute_batch("VACUUM;");
        }
        Ok(true)
    }

    pub fn update_config(&mut self, new_cfg: KafkaCacheConfig) -> Result<KafkaCacheStats, String> {
        let saved = save_cache_config(&self.data_dir, &new_cfg)?;
        self.cfg = saved;
        self.enforce()?;
        self.stats()
    }

    pub fn clear(&mut self) -> Result<KafkaCacheClearResult, String> {
        let before = self.physical_bytes() + self.corrupt_files_bytes();
        let tx = self.conn.transaction().map_err(|e| format!("Begin clear tx: {e}"))?;
        tx.execute("DELETE FROM cache_messages", []).map_err(|e| format!("Clear messages: {e}"))?;
        tx.execute("DELETE FROM cache_segments", []).map_err(|e| format!("Clear segments: {e}"))?;
        tx.execute("DELETE FROM cache_topics", []).map_err(|e| format!("Clear topics: {e}"))?;
        tx.execute(
            "UPDATE cache_meta SET total_entries = 0, total_bytes = 0, total_hits = 0, total_fetches = 0, total_evicted = 0 WHERE id = 1",
            [],
        )
        .map_err(|e| format!("Reset cache_meta: {e}"))?;
        tx.commit().map_err(|e| format!("Commit clear tx: {e}"))?;

        let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
        let removed_corrupt = self.remove_corrupt_files();
        let after = self.physical_bytes();
        Ok(KafkaCacheClearResult {
            freed_bytes: before.saturating_sub(after),
            physical_bytes_before: before,
            physical_bytes_after: after,
            removed_corrupt_files: removed_corrupt,
        })
    }

    pub fn stats(&self) -> Result<KafkaCacheStats, String> {
        let (total_entries, total_bytes, total_hits, total_fetches, total_evicted): (i64, i64, i64, i64, i64) = self
            .conn
            .query_row(
                "SELECT total_entries, total_bytes, total_hits, total_fetches, total_evicted FROM cache_meta WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .map_err(|e| format!("Read cache stats: {e}"))?;

        let topic_count: i64 = self.conn.query_row("SELECT COUNT(*) FROM cache_topics", [], |r| r.get(0)).unwrap_or(0);

        Ok(KafkaCacheStats {
            enabled: self.cfg.enabled,
            total_entries: total_entries.max(0) as u64,
            total_bytes: total_bytes.max(0) as u64,
            physical_bytes: self.physical_bytes(),
            max_entries: self.cfg.max_entries,
            max_bytes: self.cfg.max_bytes,
            total_hits: total_hits.max(0) as u64,
            total_fetches: total_fetches.max(0) as u64,
            total_evicted: total_evicted.max(0) as u64,
            topic_count: topic_count.max(0) as u64,
            corrupt_files: self.corrupt_files().len() as u64,
        })
    }

    pub fn physical_bytes(&self) -> u64 {
        let base = self.db_path.to_string_lossy();
        let mut total = 0u64;
        for suffix in ["", "-wal", "-shm"] {
            let p = PathBuf::from(format!("{base}{suffix}"));
            if let Ok(meta) = fs::metadata(p) {
                total += meta.len();
            }
        }
        total
    }

    fn corrupt_files(&self) -> Vec<PathBuf> {
        let prefix = format!("{CACHE_DB_FILENAME}.corrupt-");
        fs::read_dir(&self.data_dir)
            .ok()
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(&prefix)))
            .collect()
    }

    fn corrupt_files_bytes(&self) -> u64 {
        self.corrupt_files().into_iter().filter_map(|p| fs::metadata(p).ok()).map(|m| m.len()).sum()
    }

    fn remove_corrupt_files(&self) -> u64 {
        let mut removed = 0u64;
        for p in self.corrupt_files() {
            if fs::remove_file(p).is_ok() {
                removed += 1;
            }
        }
        removed
    }
}

fn shrink_segments_below(
    tx: &rusqlite::Transaction<'_>,
    cluster_key: &str,
    topic_id: &str,
    partition: i32,
    floor: i64,
) -> Result<(), String> {
    // Delete segments completely below floor.
    tx.execute(
        "DELETE FROM cache_segments
         WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3 AND end_offset <= ?4",
        params![cluster_key, topic_id, partition, floor],
    )
    .map_err(|e| format!("Delete expired segments: {e}"))?;

    // Shrink any segment straddling floor.
    let straddling: Option<(i64, i64)> = tx
        .query_row(
            "SELECT start_offset, end_offset FROM cache_segments
             WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3
               AND start_offset < ?4 AND end_offset > ?4
             LIMIT 1",
            params![cluster_key, topic_id, partition, floor],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("Find straddling segment: {e}"))?;

    if let Some((old_start, end_offset)) = straddling {
        tx.execute(
            "DELETE FROM cache_segments
             WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3 AND start_offset = ?4",
            params![cluster_key, topic_id, partition, old_start],
        )
        .map_err(|e| format!("Delete straddling segment: {e}"))?;
        merge_segment_in_tx(tx, cluster_key, topic_id, partition, floor, end_offset)?;
    }
    Ok(())
}

fn merge_segment_in_tx(
    tx: &rusqlite::Transaction<'_>,
    cluster_key: &str,
    topic_id: &str,
    partition: i32,
    new_start: i64,
    new_end: i64,
) -> Result<(), String> {
    if new_end <= new_start {
        return Ok(());
    }
    let overlapping: Vec<(i64, i64)> = {
        let mut stmt = tx
            .prepare(
                "SELECT start_offset, end_offset FROM cache_segments
                 WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3
                   AND end_offset >= ?4 AND start_offset <= ?5
                 ORDER BY start_offset ASC",
            )
            .map_err(|e| format!("Query overlapping segments: {e}"))?;
        let rows = stmt
            .query_map(params![cluster_key, topic_id, partition, new_start, new_end], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })
            .map_err(|e| format!("Map overlapping segments: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| format!("Collect overlapping segments: {e}"))?
    };

    let mut merged_start = new_start;
    let mut merged_end = new_end;
    for (s, e) in &overlapping {
        merged_start = merged_start.min(*s);
        merged_end = merged_end.max(*e);
        tx.execute(
            "DELETE FROM cache_segments
             WHERE cluster_key = ?1 AND topic_id = ?2 AND partition = ?3 AND start_offset = ?4",
            params![cluster_key, topic_id, partition, s],
        )
        .map_err(|e| format!("Delete merged segment: {e}"))?;
    }
    tx.execute(
        "INSERT INTO cache_segments (cluster_key, topic_id, partition, start_offset, end_offset)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![cluster_key, topic_id, partition, merged_start, merged_end],
    )
    .map_err(|e| format!("Insert merged segment: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn make_rec(partition: i32, offset: i64, payload: &str) -> RawKafkaRecord {
        RawKafkaRecord {
            partition,
            offset,
            timestamp: 1_700_000_000_000 + offset,
            key: Some(format!("k-{offset}").into_bytes()),
            value: Some(payload.as_bytes().to_vec()),
            raw_value_size: payload.len(),
            raw_value_truncated: false,
            headers: vec![("h".into(), b"v1".to_vec()), ("h".into(), b"v2".to_vec())],
        }
    }

    #[test]
    fn segment_merge_gap_computation_and_header_order_roundtrip() {
        let dir = tempdir().unwrap();
        let mut store = KafkaCacheStore::open_with_config(
            dir.path(),
            KafkaCacheConfig {
                enabled: true,
                max_entries: DEFAULT_CACHE_MAX_ENTRIES,
                max_bytes: DEFAULT_CACHE_MAX_BYTES,
            },
        )
        .unwrap();

        let batch1: Vec<_> = (10..15).map(|o| make_rec(0, o, "hello")).collect();
        store.append_segment("ck1", "tid1", "orders", 0, 10, 15, &batch1).unwrap();
        let batch2: Vec<_> = (20..25).map(|o| make_rec(0, o, "world")).collect();
        store.append_segment("ck1", "tid1", "orders", 0, 20, 25, &batch2).unwrap();

        let gaps = store.compute_gaps("ck1", "tid1", 0, 5, 30).unwrap();
        assert_eq!(gaps, vec![(5, 10), (15, 20), (25, 30)]);

        // Fill middle gap and confirm segments merge seamlessly.
        let middle: Vec<_> = (15..20).map(|o| make_rec(0, o, "mid")).collect();
        store.append_segment("ck1", "tid1", "orders", 0, 15, 20, &middle).unwrap();
        assert_eq!(store.compute_gaps("ck1", "tid1", 0, 10, 25).unwrap(), Vec::<(i64, i64)>::new());

        let mut seen = Vec::new();
        store
            .stream_range("ck1", "tid1", 0, 10, 12, |rec| {
                seen.push(rec);
                Ok(true)
            })
            .unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].headers, vec![("h".into(), b"v1".to_vec()), ("h".into(), b"v2".to_vec())]);
    }

    #[test]
    fn enforce_shrinks_segments_preserving_invariant_i3_and_i5() {
        let dir = tempdir().unwrap();
        let mut store = KafkaCacheStore::open_with_config(
            dir.path(),
            KafkaCacheConfig { enabled: true, max_entries: 5, max_bytes: 1024 * 1024 },
        )
        .unwrap();

        let recs: Vec<_> = (0..10).map(|o| make_rec(0, o, "payload")).collect();
        let out = store.append_segment("ck1", "tid1", "orders", 0, 0, 10, &recs).unwrap();
        assert_eq!(out.evicted_entries, 5);

        let stats = store.stats().unwrap();
        assert_eq!(stats.total_entries, 5);

        // Offsets 0..5 were evicted, so segments must now only claim [5, 10).
        let gaps = store.compute_gaps("ck1", "tid1", 0, 0, 10).unwrap();
        assert_eq!(gaps, vec![(0, 5)]);
    }

    #[test]
    fn clear_wipes_all_rows_and_resets_stats() {
        let dir = tempdir().unwrap();
        let mut store = KafkaCacheStore::open_with_config(
            dir.path(),
            KafkaCacheConfig {
                enabled: true,
                max_entries: DEFAULT_CACHE_MAX_ENTRIES,
                max_bytes: DEFAULT_CACHE_MAX_BYTES,
            },
        )
        .unwrap();
        let recs: Vec<_> = (0..5).map(|o| make_rec(0, o, "abc")).collect();
        store.append_segment("ck1", "tid1", "orders", 0, 0, 5, &recs).unwrap();

        let cleared = store.clear().unwrap();
        assert!(cleared.physical_bytes_before >= cleared.physical_bytes_after);
        let stats = store.stats().unwrap();
        assert_eq!(stats.total_entries, 0);
        assert_eq!(stats.total_bytes, 0);
    }

    #[test]
    fn stats_readonly_does_not_create_db_when_absent() {
        let dir = tempdir().unwrap();
        let stats = KafkaCacheStore::stats_readonly(dir.path()).unwrap();
        assert!(!stats.enabled);
        assert_eq!(stats.total_entries, 0);
        assert!(!dir.path().join(CACHE_DB_FILENAME).exists());
    }
}
