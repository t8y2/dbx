//! Kafka scan orchestration: positioning, cache reconciliation, batched broker fetching,
//! unified three-layer filtering, per-partition fair truncation, and cooperative cancellation.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{Duration, Instant};

use base64::Engine as _;
use tokio_util::sync::CancellationToken;

use crate::mq::kafka_scan::cache::{compute_cluster_key, KafkaCacheStore};
use crate::mq::kafka_scan::filter::{CompiledKafkaFilter, RawKafkaRecord};
use crate::mq::kafka_scan::murmur2::key_partition;
use crate::mq::port::MessageQueueAdmin;
use crate::mq::types::{
    KafkaScanCacheSummary, KafkaScanMode, KafkaScanPartitionRange, KafkaScanRequest, KafkaScanResult,
    KafkaScanSortOrder, KafkaScannedMessage,
};

pub const DEFAULT_SCAN_LAST_PER_PARTITION: u32 = 100;
pub const MAX_SCAN_LAST_PER_PARTITION: u32 = 10_000;
pub const DEFAULT_MAX_RESULT_MESSAGES: u32 = 10_000;
pub const HARD_MAX_RESULT_MESSAGES: u32 = 100_000;
pub const DEFAULT_SCAN_TIMEOUT_MS: u64 = 30_000;
pub const MIN_SCAN_TIMEOUT_MS: u64 = 1_000;
pub const MAX_SCAN_TIMEOUT_MS: u64 = 300_000;

const FETCH_BATCH_MAX_RECORDS: u32 = 2_000;
const FETCH_BATCH_MAX_BYTES: u32 = 4 * 1024 * 1024;
const FETCH_BATCH_TIMEOUT_MS: u64 = 1_500;

/// Wire payload returned by `mq_kafka_scan_open`.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KafkaScanOpenResponse {
    pub scan_id: String,
    pub topic: String,
    pub topic_id: Option<String>,
    pub cleanup_policy: Option<String>,
    pub partition_count: i32,
    pub partitions: Vec<KafkaScanPartitionMeta>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KafkaScanPartitionMeta {
    pub partition: i32,
    pub beginning_offset: i64,
    pub end_offset: i64,
    pub since_offset: Option<i64>,
    pub until_offset: Option<i64>,
}

/// Wire payload returned by `mq_kafka_scan_fetch`.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KafkaScanFetchResponse {
    pub scan_id: String,
    #[serde(default)]
    pub records: Vec<WireKafkaRecord>,
    #[serde(default)]
    pub positions: HashMap<String, i64>,
    #[serde(default)]
    pub exhausted: HashMap<String, bool>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireKafkaRecord {
    pub partition: i32,
    pub offset: i64,
    pub timestamp: i64,
    pub key_base64: Option<String>,
    pub value_base64: Option<String>,
    #[serde(default)]
    pub raw_value_size: usize,
    #[serde(default)]
    pub raw_value_truncated: bool,
    #[serde(default)]
    pub headers: Vec<WireKafkaHeader>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireKafkaHeader {
    pub k: String,
    #[serde(default)]
    pub v_base64: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchPartitionRange {
    pub partition: i32,
    pub start_offset: i64,
    pub end_offset: i64,
}

/// Validates request parameters before touching the broker.
pub fn validate_scan_request(req: &KafkaScanRequest) -> Result<(), String> {
    if req.topic.trim().is_empty() {
        return Err("topic is required".to_string());
    }
    if let Some(last) = req.last_per_partition {
        if last == 0 || last > MAX_SCAN_LAST_PER_PARTITION {
            return Err(format!("lastPerPartition must be between 1 and {MAX_SCAN_LAST_PER_PARTITION}"));
        }
    }
    if let Some(max_res) = req.max_result_messages {
        if max_res == 0 || max_res > HARD_MAX_RESULT_MESSAGES {
            return Err(format!("maxResultMessages must be between 1 and {HARD_MAX_RESULT_MESSAGES}"));
        }
    }
    if let Some(timeout) = req.timeout_ms {
        if !(MIN_SCAN_TIMEOUT_MS..=MAX_SCAN_TIMEOUT_MS).contains(&timeout) {
            return Err(format!("timeoutMs must be between {MIN_SCAN_TIMEOUT_MS} and {MAX_SCAN_TIMEOUT_MS}"));
        }
    }
    if let Some(parts) = &req.partitions {
        if parts.iter().any(|&p| p < 0) {
            return Err("partitions must contain non-negative integers".to_string());
        }
    }
    if req.key_partition {
        let has_exact_key = req.filter.key.as_deref().is_some_and(|k| !k.is_empty());
        let has_regex = req.filter.key_regex.as_deref().is_some_and(|r| !r.is_empty());
        if !has_exact_key || has_regex {
            return Err("keyPartition requires a non-empty exact key and cannot be combined with keyRegex".to_string());
        }
    }
    match req.mode {
        KafkaScanMode::OffsetRange => {
            if req.last_per_partition.is_some() {
                return Err("offsetRange mode cannot be combined with lastPerPartition".to_string());
            }
            if req.since_ms.is_some() || req.until_ms.is_some() {
                return Err("offsetRange mode cannot be combined with sinceMs/untilMs".to_string());
            }
            if req.offset_from.is_none() && req.offset_to.is_none() {
                return Err("offsetRange mode requires offsetFrom or offsetTo".to_string());
            }
            if req.offset_from.is_some_and(|v| v < 0) || req.offset_to.is_some_and(|v| v < 0) {
                return Err("offsetFrom and offsetTo must be non-negative".to_string());
            }
            if let (Some(f), Some(t)) = (req.offset_from, req.offset_to) {
                if t < f {
                    return Err("offsetTo must be greater than or equal to offsetFrom".to_string());
                }
            }
        }
        KafkaScanMode::TimeWindow => {
            if req.since_ms.is_none() && req.until_ms.is_none() {
                return Err("timeWindow mode requires sinceMs or untilMs".to_string());
            }
            if req.since_ms.is_some_and(|v| v < 0) || req.until_ms.is_some_and(|v| v < 0) {
                return Err("sinceMs and untilMs must be non-negative".to_string());
            }
            if let (Some(s), Some(u)) = (req.since_ms, req.until_ms) {
                if u < s {
                    return Err("untilMs must not be earlier than sinceMs".to_string());
                }
            }
        }
        KafkaScanMode::Last | KafkaScanMode::Earliest => {}
    }
    Ok(())
}

/// Executes a Kafka scan with optional SQLite segment caching and cooperative cancellation.
pub async fn execute_kafka_scan(
    adapter: &dyn MessageQueueAdmin,
    cluster_cfg: Option<&crate::mq::config::MqAdminConfig>,
    data_dir: Option<&Path>,
    req: KafkaScanRequest,
    cancel_token: CancellationToken,
) -> Result<KafkaScanResult, String> {
    let started = Instant::now();
    validate_scan_request(&req)?;
    let filter = std::sync::Arc::new(CompiledKafkaFilter::compile(&req.filter)?);

    let timeout_ms = req.timeout_ms.unwrap_or(DEFAULT_SCAN_TIMEOUT_MS);
    let max_result_messages = req.max_result_messages.unwrap_or(DEFAULT_MAX_RESULT_MESSAGES) as usize;
    let deadline = started + Duration::from_millis(timeout_ms);

    let mut warnings: Vec<String> = Vec::new();
    let effective_last = match req.mode {
        KafkaScanMode::Last => Some(req.last_per_partition.unwrap_or(DEFAULT_SCAN_LAST_PER_PARTITION)),
        KafkaScanMode::Earliest => Some(req.last_per_partition.unwrap_or(DEFAULT_SCAN_LAST_PER_PARTITION)),
        KafkaScanMode::TimeWindow => req.last_per_partition,
        KafkaScanMode::OffsetRange => None,
    };
    if effective_last.is_some_and(|n| n > 1_000) {
        push_warning(&mut warnings, "scan>1000");
    }

    if cancel_token.is_cancelled() {
        return Ok(empty_cancelled_result(&req.topic, started));
    }

    // 1. Open single-slot scan session on the Java agent.
    let open_partitions = if req.key_partition { None } else { req.partitions.clone() };
    let opened = adapter
        .kafka_scan_open(&req.topic, open_partitions.as_deref(), req.since_ms, req.until_ms, timeout_ms, true)
        .await?;

    let scan_id = opened.scan_id.clone();

    // Ensure the Java consumer session is always closed before returning.
    let run_result = run_opened_scan(
        adapter,
        cluster_cfg,
        data_dir,
        &req,
        &filter,
        &opened,
        effective_last,
        max_result_messages,
        timeout_ms,
        started,
        deadline,
        warnings,
        cancel_token,
    )
    .await;

    let _ = adapter.kafka_scan_close(&scan_id).await;
    run_result
}

#[allow(clippy::too_many_arguments)]
async fn run_opened_scan(
    adapter: &dyn MessageQueueAdmin,
    cluster_cfg: Option<&crate::mq::config::MqAdminConfig>,
    data_dir: Option<&Path>,
    req: &KafkaScanRequest,
    filter: &std::sync::Arc<CompiledKafkaFilter>,
    opened: &KafkaScanOpenResponse,
    effective_last: Option<u32>,
    max_result_messages: usize,
    timeout_ms: u64,
    started: Instant,
    deadline: Instant,
    mut warnings: Vec<String>,
    cancel_token: CancellationToken,
) -> Result<KafkaScanResult, String> {
    // 2. Apply explicit key-partition narrowing if requested.
    let mut key_partition_used: Option<i32> = None;
    let mut key_partition_count: Option<i32> = None;
    let target_metas: Vec<&KafkaScanPartitionMeta> = if req.key_partition {
        let exact_key = req.filter.key.as_deref().unwrap_or("");
        if opened.partition_count <= 0 {
            return Err(format!("Topic '{}' has no partitions", req.topic));
        }
        let target_p = key_partition(exact_key.as_bytes(), opened.partition_count);
        key_partition_used = Some(target_p);
        key_partition_count = Some(opened.partition_count);
        push_warning(&mut warnings, "key-partition");
        opened.partitions.iter().filter(|m| m.partition == target_p).collect()
    } else {
        opened.partitions.iter().collect()
    };

    // 3. Calculate target [from, to) offset windows per partition.
    let mut windows: Vec<(i32, i64, i64, i64, i64)> = Vec::with_capacity(target_metas.len());
    for meta in &target_metas {
        let (from, to) = compute_partition_window(req, meta, effective_last);
        windows.push((meta.partition, from, to, meta.beginning_offset, meta.end_offset));
    }
    windows.sort_by_key(|w| w.0);

    let partition_ranges: Vec<KafkaScanPartitionRange> = windows
        .iter()
        .map(|&(p, from, to, _, _)| KafkaScanPartitionRange { partition: p, from_offset: from, to_offset: to })
        .collect();

    let has_any_data = windows.iter().any(|&(_, from, to, _, _)| to > from);
    if !has_any_data {
        return Ok(KafkaScanResult {
            scan_id: opened.scan_id.clone(),
            topic: req.topic.clone(),
            total_scanned: 0,
            matched: 0,
            matched_raw: None,
            truncated: false,
            cancelled: false,
            warnings,
            elapsed_ms: started.elapsed().as_millis() as u64,
            messages: Vec::new(),
            partition_ranges,
            skipped_non_utf8_key: 0,
            key_partition: key_partition_used,
            key_partition_count,
            served_from_cache: false,
            cache_summary: None,
        });
    }

    // 4. Strict cache admission check (DE-8 fail-open), offloaded from Tokio runtime.
    let (mut cache_store, cluster_key, topic_id_for_cache, mut cache_summary) =
        evaluate_cache_admission_async(cluster_cfg, data_dir, req, opened, &mut warnings).await;

    let mut total_scanned: u64 = 0;
    let mut skipped_non_utf8_key: u64 = 0;
    let mut matched_messages: Vec<KafkaScannedMessage> = Vec::new();
    let mut cancelled = false;
    let mut timed_out = false;
    let mut hit_messages: u64 = 0;
    let mut fetched_messages: u64 = 0;
    let mut evicted_entries: u64 = 0;

    // Track per-partition cached sub-intervals vs missing broker gap intervals.
    let mut broker_gaps: HashMap<i32, Vec<(i64, i64)>> = HashMap::new();
    let mut cached_intervals: HashMap<i32, Vec<(i64, i64)>> = HashMap::new();

    if let (Some(mut store), Some(ck), Some(tid)) =
        (cache_store.take(), cluster_key.clone(), topic_id_for_cache.clone())
    {
        let windows_for_gaps = windows.clone();
        let (returned_store, gap_res) = tokio::task::spawn_blocking(move || {
            let mut local_evicted: u64 = 0;
            let mut local_warnings: Vec<String> = Vec::new();
            let mut local_broker_gaps: HashMap<i32, Vec<(i64, i64)>> = HashMap::new();
            let mut local_cached: HashMap<i32, Vec<(i64, i64)>> = HashMap::new();
            for &(part, from, to, log_start, end_offset) in &windows_for_gaps {
                if to <= from {
                    continue;
                }
                match store.max_segment_end(&ck, &tid, part) {
                    Ok(Some(max_end)) if max_end > end_offset => {
                        let _ = store.evict_partition(&ck, &tid, part);
                        push_warning(&mut local_warnings, "cache-degraded");
                    }
                    Ok(_) => {}
                    Err(_) => {
                        push_warning(&mut local_warnings, "cache-degraded");
                    }
                }
                if let Ok(ev) = store.evict_below(&ck, &tid, part, log_start) {
                    local_evicted += ev;
                }
                match store.compute_gaps(&ck, &tid, part, from, to) {
                    Ok(gaps) => {
                        let covered = subtract_intervals(from, to, &gaps);
                        if !gaps.is_empty() {
                            local_broker_gaps.insert(part, gaps);
                        }
                        if !covered.is_empty() {
                            local_cached.insert(part, covered);
                        }
                    }
                    Err(_) => {
                        push_warning(&mut local_warnings, "cache-degraded");
                        local_broker_gaps.insert(part, vec![(from, to)]);
                    }
                }
            }
            (store, (local_evicted, local_warnings, local_broker_gaps, local_cached))
        })
        .await
        .map_err(|e| format!("Kafka cache gap task failed: {e}"))?;

        cache_store = Some(returned_store);
        evicted_entries += gap_res.0;
        for w in gap_res.1 {
            push_warning(&mut warnings, &w);
        }
        broker_gaps = gap_res.2;
        cached_intervals = gap_res.3;
    } else {
        for &(part, from, to, _, _) in &windows {
            if to > from {
                broker_gaps.insert(part, vec![(from, to)]);
            }
        }
    }

    // 5. Fetch missing gaps from broker in bounded batches (checking cancellation & deadline between batches).
    let write_budget = Duration::from_millis((timeout_ms / 6).clamp(500, 5_000));
    let mut write_elapsed = Duration::ZERO;
    let mut write_aborted = false;

    // Flatten gap rounds: each round takes the next pending gap per partition so multi-partition fetches stay parallel.
    while !broker_gaps.is_empty() {
        if cancel_token.is_cancelled() {
            cancelled = true;
            break;
        }
        if Instant::now() >= deadline {
            timed_out = true;
            break;
        }

        // Build current active gap slice per partition.
        let mut active_slice: HashMap<i32, (i64, i64)> = HashMap::new();
        for (&part, queue) in &mut broker_gaps {
            if let Some(gap) = queue.first().copied() {
                active_slice.insert(part, gap);
            }
        }
        if active_slice.is_empty() {
            break;
        }

        // Loop fetching until all slices in `active_slice` finish (or cancel/timeout).
        let mut cursors: HashMap<i32, i64> = active_slice.iter().map(|(&p, &(s, _))| (p, s)).collect();
        let mut slice_done: HashSet<i32> = HashSet::new();

        while slice_done.len() < active_slice.len() {
            if cancel_token.is_cancelled() {
                cancelled = true;
                break;
            }
            let now = Instant::now();
            if now >= deadline {
                timed_out = true;
                break;
            }
            let remaining_ms = deadline.saturating_duration_since(now).as_millis() as u64;
            let batch_wait_ms = remaining_ms.clamp(100, FETCH_BATCH_TIMEOUT_MS);

            let mut req_ranges: Vec<FetchPartitionRange> = active_slice
                .iter()
                .filter(|(p, _)| !slice_done.contains(p))
                .map(|(&p, &(_, end))| FetchPartitionRange { partition: p, start_offset: cursors[&p], end_offset: end })
                .collect();
            req_ranges.sort_by_key(|r| r.partition);

            let prev_cursors = cursors.clone();
            let batch = adapter
                .kafka_scan_fetch(
                    &opened.scan_id,
                    &req_ranges,
                    FETCH_BATCH_MAX_RECORDS,
                    FETCH_BATCH_MAX_BYTES,
                    batch_wait_ms,
                )
                .await?;

            // Decode wire records grouped by partition.
            let mut by_part: HashMap<i32, Vec<RawKafkaRecord>> = HashMap::new();
            for wire in batch.records {
                let raw = decode_wire_record(wire);
                fetched_messages += 1;
                by_part.entry(raw.partition).or_default().push(raw);
            }

            // Advance cursors and write confirmed segments into cache (within write budget).
            for range in &req_ranges {
                let p = range.partition;
                let prev = prev_cursors[&p];
                let p_key = p.to_string();
                let next_pos = batch.positions.get(&p_key).copied().unwrap_or(prev).clamp(prev, range.end_offset);
                let is_exhausted =
                    batch.exhausted.get(&p_key).copied().unwrap_or(false) || next_pos >= range.end_offset;

                let part_recs = by_part.remove(&p).unwrap_or_default();

                // Persist into SQLite cache if admitted and within write budget (offloaded from Tokio runtime).
                if let (Some(mut store), Some(ck), Some(tid)) =
                    (cache_store.take(), cluster_key.clone(), topic_id_for_cache.clone())
                {
                    if next_pos > prev && !write_aborted && write_elapsed < write_budget {
                        let w_start = Instant::now();
                        let topic_name = req.topic.clone();
                        let recs_for_cache = part_recs.clone();
                        let (returned_store, write_res) = tokio::task::spawn_blocking(move || {
                            let res = store.append_segment(&ck, &tid, &topic_name, p, prev, next_pos, &recs_for_cache);
                            (store, res)
                        })
                        .await
                        .map_err(|e| format!("Kafka cache write task failed: {e}"))?;
                        cache_store = Some(returned_store);
                        match write_res {
                            Ok(out) => {
                                evicted_entries += out.evicted_entries;
                                if out.trimmed_by_physical_guard {
                                    push_warning(&mut warnings, "cache-trimmed");
                                }
                            }
                            Err(_) => {
                                push_warning(&mut warnings, "cache-degraded");
                            }
                        }
                        write_elapsed += w_start.elapsed();
                    } else {
                        cache_store = Some(store);
                        if next_pos > prev && write_elapsed >= write_budget {
                            write_aborted = true;
                        }
                    }
                }

                // Run unified three-layer filter + time-window check on fetched records.
                for rec in &part_recs {
                    if !matches_time_window(req, rec.timestamp) {
                        continue;
                    }
                    total_scanned += 1;
                    if let Some(msg) = filter.apply(rec, &mut skipped_non_utf8_key) {
                        matched_messages.push(msg);
                    }
                }

                cursors.insert(p, next_pos);
                if is_exhausted {
                    slice_done.insert(p);
                }
            }

            // Keep polling until partitions exhaust, deadline is reached, or cancelled.
            let any_progress = req_ranges.iter().any(|r| {
                let p = r.partition;
                cursors[&p] > prev_cursors[&p] || slice_done.contains(&p)
            });
            if !any_progress && Instant::now() >= deadline {
                timed_out = true;
                break;
            }
        }

        if cancelled || timed_out {
            break;
        }

        // Pop completed slices from broker_gaps.
        let completed_parts: Vec<i32> = active_slice.keys().copied().collect();
        for p in completed_parts {
            if let Some(queue) = broker_gaps.get_mut(&p) {
                if !queue.is_empty() {
                    queue.remove(0);
                }
                if queue.is_empty() {
                    broker_gaps.remove(&p);
                }
            }
        }
    }

    // 6. Stream cached covered intervals in batches through the exact same filter pipeline (offloaded from Tokio runtime).
    if !cancelled && !timed_out {
        if let (Some(mut store), Some(ck), Some(tid)) =
            (cache_store.take(), cluster_key.clone(), topic_id_for_cache.clone())
        {
            let filter_arc = std::sync::Arc::clone(filter);
            let cancel_clone = cancel_token.clone();
            let since_ms = req.since_ms;
            let until_ms = req.until_ms;
            let topic_name = req.topic.clone();
            let intervals = std::mem::take(&mut cached_intervals);

            let (returned_store, read_out) = tokio::task::spawn_blocking(move || {
                let mut sorted_parts: Vec<i32> = intervals.keys().copied().collect();
                sorted_parts.sort_unstable();
                let mut fallback_ranges: Vec<(i32, i64, i64)> = Vec::new();
                let mut local_hits: u64 = 0;
                let mut local_scanned: u64 = 0;
                let mut local_skipped_non_utf8: u64 = 0;
                let mut local_matched: Vec<KafkaScannedMessage> = Vec::new();
                let mut local_cancelled = false;
                let mut local_timed_out = false;
                let mut local_degraded = false;

                'cache_loop: for p in sorted_parts {
                    for (cov_start, cov_end) in intervals.get(&p).cloned().unwrap_or_default() {
                        if cancel_clone.is_cancelled() {
                            local_cancelled = true;
                            break 'cache_loop;
                        }
                        if Instant::now() >= deadline {
                            local_timed_out = true;
                            break 'cache_loop;
                        }

                        let stream_res = store.stream_range(&ck, &tid, p, cov_start, cov_end, |rec| {
                            if cancel_clone.is_cancelled() {
                                local_cancelled = true;
                                return Ok(false);
                            }
                            if Instant::now() >= deadline {
                                local_timed_out = true;
                                return Ok(false);
                            }
                            local_hits += 1;
                            if let Some(s) = since_ms {
                                if rec.timestamp < s {
                                    return Ok(true);
                                }
                            }
                            if let Some(u) = until_ms {
                                if rec.timestamp > u {
                                    return Ok(true);
                                }
                            }
                            local_scanned += 1;
                            if let Some(msg) = filter_arc.apply(&rec, &mut local_skipped_non_utf8) {
                                local_matched.push(msg);
                            }
                            Ok(true)
                        });

                        if stream_res.is_err() {
                            local_degraded = true;
                            fallback_ranges.push((p, cov_start, cov_end));
                        }
                        if local_cancelled || local_timed_out {
                            break 'cache_loop;
                        }
                    }
                }

                let _ = store.record_scan_metrics(&ck, &tid, &topic_name, local_hits, fetched_messages);
                let stats_opt = store.stats().ok();
                (
                    store,
                    (
                        local_hits,
                        local_scanned,
                        local_skipped_non_utf8,
                        local_matched,
                        local_cancelled,
                        local_timed_out,
                        local_degraded,
                        fallback_ranges,
                        stats_opt,
                    ),
                )
            })
            .await
            .map_err(|e| format!("Kafka cache read task failed: {e}"))?;

            cache_store = Some(returned_store);
            let (
                local_hits,
                local_scanned,
                local_skipped_non_utf8,
                mut local_matched,
                local_cancelled,
                local_timed_out,
                local_degraded,
                fallback_ranges,
                stats_opt,
            ) = read_out;
            hit_messages += local_hits;
            total_scanned += local_scanned;
            skipped_non_utf8_key += local_skipped_non_utf8;
            matched_messages.append(&mut local_matched);
            cancelled |= local_cancelled;
            timed_out |= local_timed_out;
            if local_degraded {
                push_warning(&mut warnings, "cache-degraded");
            }

            // Fail-open direct fetch if SQLite read errored for any covered interval.
            for (p, fb_start, fb_end) in fallback_ranges {
                if cancel_token.is_cancelled() {
                    cancelled = true;
                    break;
                }
                if Instant::now() >= deadline {
                    timed_out = true;
                    break;
                }
                let mut cur = fb_start;
                while cur < fb_end {
                    if cancel_token.is_cancelled() {
                        cancelled = true;
                        break;
                    }
                    let now = Instant::now();
                    if now >= deadline {
                        timed_out = true;
                        break;
                    }
                    let batch = adapter
                        .kafka_scan_fetch(
                            &opened.scan_id,
                            &[FetchPartitionRange { partition: p, start_offset: cur, end_offset: fb_end }],
                            FETCH_BATCH_MAX_RECORDS,
                            FETCH_BATCH_MAX_BYTES,
                            deadline.saturating_duration_since(now).as_millis().min(FETCH_BATCH_TIMEOUT_MS as u128)
                                as u64,
                        )
                        .await?;
                    let next_pos = batch.positions.get(&p.to_string()).copied().unwrap_or(cur).clamp(cur, fb_end);
                    for wire in batch.records {
                        let raw = decode_wire_record(wire);
                        fetched_messages += 1;
                        if !matches_time_window(req, raw.timestamp) {
                            continue;
                        }
                        total_scanned += 1;
                        if let Some(msg) = filter.apply(&raw, &mut skipped_non_utf8_key) {
                            matched_messages.push(msg);
                        }
                    }
                    if next_pos <= cur || batch.exhausted.get(&p.to_string()).copied().unwrap_or(false) {
                        break;
                    }
                    cur = next_pos;
                }
            }

            if let Some(summary) = cache_summary.as_mut() {
                summary.hit_messages = hit_messages;
                summary.fetched_messages = fetched_messages;
                summary.evicted = evicted_entries;
                if write_aborted && summary.reason.is_empty() {
                    summary.reason = "write-aborted".to_string();
                }
                if let Some(stats) = stats_opt {
                    summary.total_entries = stats.total_entries;
                    summary.total_bytes = stats.total_bytes;
                    summary.physical_bytes = stats.physical_bytes;
                    summary.max_entries = stats.max_entries;
                    summary.max_bytes = stats.max_bytes;
                }
            }
            drop(cache_store);
        }
    }

    // 7. Cross-partition merge sort.
    let newest_first = matches!(req.sort_order.unwrap_or(KafkaScanSortOrder::Newest), KafkaScanSortOrder::Newest);
    matched_messages.sort_by(|a, b| {
        let by_ts = if newest_first { b.timestamp.cmp(&a.timestamp) } else { a.timestamp.cmp(&b.timestamp) };
        by_ts.then_with(|| a.partition.cmp(&b.partition)).then_with(|| a.offset.cmp(&b.offset))
    });

    // 8. Per-partition fair safety cap with water-filling redistribution (default 10,000, configurable up to 100,000).
    let mut truncated = false;
    let mut matched_raw = None;
    if matched_messages.len() > max_result_messages {
        matched_raw = Some(matched_messages.len() as u64);
        let mut part_totals: HashMap<i32, usize> = HashMap::new();
        for msg in &matched_messages {
            *part_totals.entry(msg.partition).or_insert(0) += 1;
        }
        let quotas = compute_fair_quotas(&part_totals, max_result_messages);
        let mut kept = Vec::with_capacity(max_result_messages);
        let mut counts: HashMap<i32, usize> = HashMap::with_capacity(part_totals.len());
        for msg in matched_messages {
            let limit = quotas.get(&msg.partition).copied().unwrap_or(0);
            let entry = counts.entry(msg.partition).or_insert(0);
            if *entry >= limit {
                continue;
            }
            *entry += 1;
            kept.push(msg);
            if kept.len() >= max_result_messages {
                break;
            }
        }
        matched_messages = kept;
        truncated = true;
        push_warning(&mut warnings, "result-cap");
    }

    if cancelled {
        truncated = true;
        push_warning(&mut warnings, "cancelled");
    } else if timed_out {
        truncated = true;
        push_warning(&mut warnings, "timeout");
    }

    Ok(KafkaScanResult {
        scan_id: opened.scan_id.clone(),
        topic: req.topic.clone(),
        total_scanned,
        matched: matched_messages.len() as u64,
        matched_raw,
        truncated,
        cancelled,
        warnings,
        elapsed_ms: started.elapsed().as_millis() as u64,
        messages: matched_messages,
        partition_ranges,
        skipped_non_utf8_key,
        key_partition: key_partition_used,
        key_partition_count,
        served_from_cache: hit_messages > 0,
        cache_summary,
    })
}

fn compute_partition_window(
    req: &KafkaScanRequest,
    meta: &KafkaScanPartitionMeta,
    effective_last: Option<u32>,
) -> (i64, i64) {
    let begin = meta.beginning_offset.max(0);
    let end = meta.end_offset.max(begin);
    if end <= begin {
        return (begin, begin);
    }

    let (mut from, mut to) = match req.mode {
        KafkaScanMode::OffsetRange => {
            let f = req.offset_from.unwrap_or(begin).max(begin);
            let t = req.offset_to.map(|v| v.min(end)).unwrap_or(end);
            (f, t)
        }
        KafkaScanMode::TimeWindow => {
            let f = if req.since_ms.is_some() {
                // If offsetsForTimes returned None, every record in this partition is older than sinceMs.
                meta.since_offset.map(|o| o.max(begin)).unwrap_or(end)
            } else {
                begin
            };
            let t = if req.until_ms.is_some() { meta.until_offset.map(|o| o.min(end)).unwrap_or(end) } else { end };
            let f = if let Some(last) = effective_last { f.max(t.saturating_sub(last as i64)) } else { f };
            (f, t)
        }
        KafkaScanMode::Earliest => {
            let count = effective_last.unwrap_or(DEFAULT_SCAN_LAST_PER_PARTITION) as i64;
            (begin, begin.saturating_add(count).min(end))
        }
        KafkaScanMode::Last => {
            let count = effective_last.unwrap_or(DEFAULT_SCAN_LAST_PER_PARTITION) as i64;
            (end.saturating_sub(count).max(begin), end)
        }
    };

    if from < begin {
        from = begin;
    }
    if to < from {
        to = from;
    }
    (from, to)
}

fn matches_time_window(req: &KafkaScanRequest, ts: i64) -> bool {
    if !matches!(req.mode, KafkaScanMode::TimeWindow) {
        return true;
    }
    if let Some(since) = req.since_ms {
        if ts < since {
            return false;
        }
    }
    if let Some(until) = req.until_ms {
        if ts > until {
            return false;
        }
    }
    true
}

fn compute_fair_quotas(counts: &HashMap<i32, usize>, max_total: usize) -> HashMap<i32, usize> {
    let mut sorted: Vec<(i32, usize)> = counts.iter().map(|(&p, &c)| (p, c)).collect();
    sorted.sort_by_key(|&(p, c)| (c, p));
    let mut quotas = HashMap::with_capacity(sorted.len());
    let mut remaining_budget = max_total;
    let total_parts = sorted.len();
    for (idx, (p, count)) in sorted.into_iter().enumerate() {
        let remaining_parts = total_parts - idx;
        let fair = remaining_budget / remaining_parts;
        let extra = usize::from(!remaining_budget.is_multiple_of(remaining_parts) && count > fair);
        let alloc = count.min(fair + extra);
        quotas.insert(p, alloc);
        remaining_budget = remaining_budget.saturating_sub(alloc);
    }
    quotas
}

async fn evaluate_cache_admission_async(
    cluster_cfg: Option<&crate::mq::config::MqAdminConfig>,
    data_dir: Option<&Path>,
    req: &KafkaScanRequest,
    opened: &KafkaScanOpenResponse,
    warnings: &mut Vec<String>,
) -> (Option<KafkaCacheStore>, Option<String>, Option<String>, Option<KafkaScanCacheSummary>) {
    let cluster_cfg_owned = cluster_cfg.cloned();
    let data_dir_owned = data_dir.map(Path::to_path_buf);
    let req_owned = req.clone();
    let opened_owned = opened.clone();
    match tokio::task::spawn_blocking(move || {
        let mut local_warnings = Vec::new();
        let res = evaluate_cache_admission(
            cluster_cfg_owned.as_ref(),
            data_dir_owned.as_deref(),
            &req_owned,
            &opened_owned,
            &mut local_warnings,
        );
        (res, local_warnings)
    })
    .await
    {
        Ok((res, local_warnings)) => {
            for w in local_warnings {
                push_warning(warnings, &w);
            }
            res
        }
        Err(_) => {
            push_warning(warnings, "cache-degraded");
            (None, None, None, None)
        }
    }
}

fn evaluate_cache_admission(
    cluster_cfg: Option<&crate::mq::config::MqAdminConfig>,
    data_dir: Option<&Path>,
    req: &KafkaScanRequest,
    opened: &KafkaScanOpenResponse,
    warnings: &mut Vec<String>,
) -> (Option<KafkaCacheStore>, Option<String>, Option<String>, Option<KafkaScanCacheSummary>) {
    let Some(dir) = data_dir else {
        return (None, None, None, None);
    };
    let cfg = crate::mq::kafka_scan::cache::load_cache_config(dir);
    let mut summary = KafkaScanCacheSummary {
        enabled: cfg.enabled,
        eligible: false,
        reason: String::new(),
        hit_messages: 0,
        fetched_messages: 0,
        evicted: 0,
        total_entries: 0,
        total_bytes: 0,
        physical_bytes: 0,
        max_entries: cfg.max_entries,
        max_bytes: cfg.max_bytes,
    };

    if !cfg.enabled {
        summary.reason = "disabled".to_string();
        return (None, None, None, Some(summary));
    }
    if req.no_cache {
        summary.reason = "bypassed".to_string();
        return (None, None, None, Some(summary));
    }
    let Some(mq_cfg) = cluster_cfg else {
        summary.reason = "no-cluster-key".to_string();
        push_warning(warnings, "cache-degraded");
        return (None, None, None, Some(summary));
    };
    let Some(topic_id) = opened.topic_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        summary.reason = "no-topic-id".to_string();
        push_warning(warnings, "cache-unsupported-topic-id");
        return (None, None, None, Some(summary));
    };
    let Some(policy) = opened.cleanup_policy.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        summary.reason = "policy-unknown".to_string();
        push_warning(warnings, "cache-policy-unknown");
        return (None, None, None, Some(summary));
    };
    if policy.split(',').any(|p| p.trim().eq_ignore_ascii_case("compact")) {
        summary.reason = "compacted-topic".to_string();
        push_warning(warnings, "cache-compacted-topic");
        return (None, None, None, Some(summary));
    }

    match KafkaCacheStore::open_with_config(dir, cfg) {
        Ok(store) => {
            if let Ok(stats) = store.stats() {
                summary.total_entries = stats.total_entries;
                summary.total_bytes = stats.total_bytes;
                summary.physical_bytes = stats.physical_bytes;
            }
            summary.eligible = true;
            let ck = compute_cluster_key(mq_cfg);
            (Some(store), Some(ck), Some(topic_id.to_string()), Some(summary))
        }
        Err(_) => {
            summary.reason = "unavailable".to_string();
            push_warning(warnings, "cache-degraded");
            (None, None, None, Some(summary))
        }
    }
}

fn subtract_intervals(from: i64, to: i64, gaps: &[(i64, i64)]) -> Vec<(i64, i64)> {
    let mut covered = Vec::new();
    let mut cur = from;
    for &(gs, ge) in gaps {
        if gs > cur {
            covered.push((cur, gs.min(to)));
        }
        if ge > cur {
            cur = ge.min(to);
        }
    }
    if cur < to {
        covered.push((cur, to));
    }
    covered
}

fn decode_wire_record(wire: WireKafkaRecord) -> RawKafkaRecord {
    let b64 = base64::engine::general_purpose::STANDARD;
    let key = wire.key_base64.and_then(|s| b64.decode(s.as_bytes()).ok());
    let value = wire.value_base64.and_then(|s| b64.decode(s.as_bytes()).ok());
    let raw_value_size = if wire.raw_value_size > 0 { wire.raw_value_size } else { value.as_ref().map_or(0, Vec::len) };
    let headers = wire
        .headers
        .into_iter()
        .map(|h| {
            let v =
                if h.v_base64.is_empty() { Vec::new() } else { b64.decode(h.v_base64.as_bytes()).unwrap_or_default() };
            (h.k, v)
        })
        .collect();
    RawKafkaRecord {
        partition: wire.partition,
        offset: wire.offset,
        timestamp: wire.timestamp,
        key,
        value,
        raw_value_size,
        raw_value_truncated: wire.raw_value_truncated,
        headers,
    }
}

fn push_warning(warnings: &mut Vec<String>, code: &str) {
    if !warnings.iter().any(|w| w == code) {
        warnings.push(code.to_string());
    }
}

fn empty_cancelled_result(topic: &str, started: Instant) -> KafkaScanResult {
    KafkaScanResult {
        scan_id: String::new(),
        topic: topic.to_string(),
        total_scanned: 0,
        matched: 0,
        matched_raw: None,
        truncated: true,
        cancelled: true,
        warnings: vec!["cancelled".to_string()],
        elapsed_ms: started.elapsed().as_millis() as u64,
        messages: Vec::new(),
        partition_ranges: Vec::new(),
        skipped_non_utf8_key: 0,
        key_partition: None,
        key_partition_count: None,
        served_from_cache: false,
        cache_summary: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    use async_trait::async_trait;
    use tempfile::tempdir;

    use crate::mq::auth::MqAuth;
    use crate::mq::config::MqAdminConfig;
    use crate::mq::types::*;

    struct MockKafkaAdapter {
        topic_id: Option<String>,
        cleanup_policy: Option<String>,
        records_by_partition: HashMap<i32, Vec<WireKafkaRecord>>,
        fetch_calls: AtomicUsize,
        close_calls: AtomicUsize,
        cancel_after_first_fetch: Mutex<Option<CancellationToken>>,
    }

    impl MockKafkaAdapter {
        fn new(topic_id: Option<&str>, cleanup_policy: Option<&str>, recs: HashMap<i32, Vec<WireKafkaRecord>>) -> Self {
            Self {
                topic_id: topic_id.map(String::from),
                cleanup_policy: cleanup_policy.map(String::from),
                records_by_partition: recs,
                fetch_calls: AtomicUsize::new(0),
                close_calls: AtomicUsize::new(0),
                cancel_after_first_fetch: Mutex::new(None),
            }
        }
    }

    #[async_trait]
    impl MessageQueueAdmin for MockKafkaAdapter {
        fn capabilities(&self) -> MqCapabilities {
            MqCapabilities::default()
        }
        fn system_kind(&self) -> MqSystemKind {
            MqSystemKind::Kafka
        }
        async fn test_connection(&self) -> Result<MqClusterInfo, String> {
            unimplemented!()
        }
        async fn list_tenants(&self) -> Result<Vec<TenantInfo>, String> {
            unimplemented!()
        }
        async fn get_tenant(&self, _: &str) -> Result<TenantInfo, String> {
            unimplemented!()
        }
        async fn create_tenant(&self, _: &str, _: TenantConfig) -> Result<(), String> {
            unimplemented!()
        }
        async fn update_tenant(&self, _: &str, _: TenantConfig) -> Result<(), String> {
            unimplemented!()
        }
        async fn delete_tenant(&self, _: &str, _: bool) -> Result<(), String> {
            unimplemented!()
        }
        async fn list_namespaces(&self, _: &str) -> Result<Vec<NamespaceInfo>, String> {
            unimplemented!()
        }
        async fn create_namespace(&self, _: &NamespaceRef, _: NamespaceConfig) -> Result<(), String> {
            unimplemented!()
        }
        async fn delete_namespace(&self, _: &NamespaceRef, _: bool) -> Result<(), String> {
            unimplemented!()
        }
        async fn get_namespace_policies(&self, _: &NamespaceRef) -> Result<serde_json::Value, String> {
            unimplemented!()
        }
        async fn list_topics(&self, _: &NamespaceRef, _: ListTopicsOpts) -> Result<Vec<TopicInfo>, String> {
            unimplemented!()
        }
        async fn create_topic(&self, _: &TopicRef, _: Option<u32>) -> Result<(), String> {
            unimplemented!()
        }
        async fn delete_topic(&self, _: &TopicRef, _: bool) -> Result<(), String> {
            unimplemented!()
        }
        async fn update_partitions(&self, _: &TopicRef, _: u32) -> Result<(), String> {
            unimplemented!()
        }
        async fn get_topic_stats(&self, _: &TopicRef) -> Result<TopicStats, String> {
            unimplemented!()
        }
        async fn get_topic_internal_stats(&self, _: &TopicRef) -> Result<serde_json::Value, String> {
            unimplemented!()
        }
        async fn list_subscriptions(&self, _: &TopicRef) -> Result<Vec<SubscriptionInfo>, String> {
            unimplemented!()
        }
        async fn create_subscription(&self, _: &TopicRef, _: &str, _: ResetPosition) -> Result<(), String> {
            unimplemented!()
        }
        async fn delete_subscription(&self, _: &TopicRef, _: &str, _: bool) -> Result<(), String> {
            unimplemented!()
        }
        async fn skip_messages(&self, _: &TopicRef, _: &str, _: SkipCount) -> Result<(), String> {
            unimplemented!()
        }
        async fn reset_cursor(&self, _: &TopicRef, _: &str, _: ResetPosition) -> Result<(), String> {
            unimplemented!()
        }
        async fn clear_backlog(&self, _: &TopicRef, _: &str) -> Result<(), String> {
            unimplemented!()
        }
        async fn peek_messages(
            &self,
            _: &TopicRef,
            _: &str,
            _: u32,
            _: PeekMessagesOptions,
        ) -> Result<PeekMessagesResult, String> {
            unimplemented!()
        }
        async fn expire_messages(&self, _: &TopicRef, _: &str, _: i64) -> Result<(), String> {
            unimplemented!()
        }
        async fn list_producers(&self, _: &TopicRef) -> Result<Vec<ProducerInfo>, String> {
            unimplemented!()
        }
        async fn list_consumers(&self, _: &TopicRef, _: &str) -> Result<Vec<ConsumerInfo>, String> {
            unimplemented!()
        }
        async fn unload_topic(&self, _: &TopicRef) -> Result<(), String> {
            unimplemented!()
        }
        async fn set_publish_rate(&self, _: &PolicyScope, _: PublishRate) -> Result<(), String> {
            unimplemented!()
        }
        async fn set_dispatch_rate(&self, _: &PolicyScope, _: DispatchRate) -> Result<(), String> {
            unimplemented!()
        }
        async fn set_subscribe_rate(&self, _: &PolicyScope, _: SubscribeRate) -> Result<(), String> {
            unimplemented!()
        }
        async fn set_backlog_quota(&self, _: &PolicyScope, _: BacklogQuota) -> Result<(), String> {
            unimplemented!()
        }
        async fn set_retention(&self, _: &PolicyScope, _: RetentionPolicy) -> Result<(), String> {
            unimplemented!()
        }
        async fn get_effective_policies(&self, _: &PolicyScope) -> Result<serde_json::Value, String> {
            unimplemented!()
        }
        async fn grant_permission(&self, _: &PolicyScope, _: &str, _: Vec<AuthAction>) -> Result<(), String> {
            unimplemented!()
        }
        async fn revoke_permission(&self, _: &PolicyScope, _: &str) -> Result<(), String> {
            unimplemented!()
        }
        async fn list_permissions(&self, _: &PolicyScope) -> Result<PermissionMap, String> {
            unimplemented!()
        }
        async fn get_backlog(&self, _: &TopicRef, _: Option<&str>) -> Result<BacklogStats, String> {
            unimplemented!()
        }
        async fn raw_request(&self, _: MqRawRequest) -> Result<MqRawResponse, String> {
            unimplemented!()
        }

        fn supports_kafka_message_scan(&self) -> bool {
            true
        }

        async fn kafka_scan_open(
            &self,
            topic: &str,
            partitions: Option<&[i32]>,
            _since_ms: Option<i64>,
            _until_ms: Option<i64>,
            _timeout_ms: u64,
            _replace_existing: bool,
        ) -> Result<KafkaScanOpenResponse, String> {
            let mut part_ids: Vec<i32> = self.records_by_partition.keys().copied().collect();
            part_ids.sort_unstable();
            let partition_count = part_ids.len() as i32;
            let selected: Vec<i32> = match partitions {
                Some(filter) if !filter.is_empty() => part_ids.into_iter().filter(|p| filter.contains(p)).collect(),
                _ => part_ids,
            };
            let metas = selected
                .into_iter()
                .map(|p| {
                    let list = &self.records_by_partition[&p];
                    let begin = list.first().map(|r| r.offset).unwrap_or(0);
                    let end = list.last().map(|r| r.offset + 1).unwrap_or(0);
                    KafkaScanPartitionMeta {
                        partition: p,
                        beginning_offset: begin,
                        end_offset: end,
                        since_offset: None,
                        until_offset: None,
                    }
                })
                .collect();
            Ok(KafkaScanOpenResponse {
                scan_id: "mock_scan_1".to_string(),
                topic: topic.to_string(),
                topic_id: self.topic_id.clone(),
                cleanup_policy: self.cleanup_policy.clone(),
                partition_count,
                partitions: metas,
            })
        }

        async fn kafka_scan_fetch(
            &self,
            scan_id: &str,
            ranges: &[FetchPartitionRange],
            _max_records: u32,
            _max_bytes: u32,
            _batch_timeout_ms: u64,
        ) -> Result<KafkaScanFetchResponse, String> {
            let call_num = self.fetch_calls.fetch_add(1, Ordering::SeqCst);
            let mut records = Vec::new();
            let mut positions = HashMap::new();
            let mut exhausted = HashMap::new();

            // Return at most 2 records per partition per fetch to test multi-batch & cancel behavior.
            for r in ranges {
                let list = self.records_by_partition.get(&r.partition).cloned().unwrap_or_default();
                let mut taken = 0;
                let mut last_off = r.start_offset;
                for rec in list {
                    if rec.offset < r.start_offset || rec.offset >= r.end_offset {
                        continue;
                    }
                    if taken >= 2 {
                        break;
                    }
                    last_off = rec.offset + 1;
                    records.push(rec);
                    taken += 1;
                }
                if taken < 2 || last_off >= r.end_offset {
                    positions.insert(r.partition.to_string(), r.end_offset);
                    exhausted.insert(r.partition.to_string(), true);
                } else {
                    positions.insert(r.partition.to_string(), last_off);
                    exhausted.insert(r.partition.to_string(), false);
                }
            }

            if call_num == 0 {
                if let Some(tok) = self.cancel_after_first_fetch.lock().unwrap().clone() {
                    tok.cancel();
                }
            }

            Ok(KafkaScanFetchResponse { scan_id: scan_id.to_string(), records, positions, exhausted })
        }

        async fn kafka_scan_close(&self, _scan_id: &str) -> Result<(), String> {
            self.close_calls.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    fn wire_rec(p: i32, off: i64, key: &str, val: &str) -> WireKafkaRecord {
        let b64 = base64::engine::general_purpose::STANDARD;
        WireKafkaRecord {
            partition: p,
            offset: off,
            timestamp: 1_700_000_000_000 + off * 10 + p as i64,
            key_base64: Some(b64.encode(key.as_bytes())),
            value_base64: Some(b64.encode(val.as_bytes())),
            raw_value_size: val.len(),
            raw_value_truncated: false,
            headers: vec![WireKafkaHeader { k: "src".into(), v_base64: b64.encode(b"svc-a") }],
        }
    }

    fn test_mq_cfg() -> MqAdminConfig {
        MqAdminConfig {
            system_kind: MqSystemKind::Kafka,
            admin_url: String::new(),
            auth: MqAuth::None,
            tls_skip_verify: false,
            tls: None,
            pinned_version: None,
            token_signing: None,
            connect_override: None,
            management_connect_override: None,
            socks_proxy: None,
            query_timeout_secs: 30,
            connect_timeout_secs: 10,
            extra: serde_json::json!({ "bootstrapServers": "broker1:9092" }),
        }
    }

    #[tokio::test]
    async fn cache_hot_hit_zero_broker_fetches_and_matches_direct_scan() {
        let dir = tempdir().unwrap();
        crate::mq::kafka_scan::cache::save_cache_config(
            dir.path(),
            &crate::mq::KafkaCacheConfig {
                enabled: true,
                max_entries: crate::mq::kafka_scan::cache::DEFAULT_CACHE_MAX_ENTRIES,
                max_bytes: crate::mq::kafka_scan::cache::DEFAULT_CACHE_MAX_BYTES,
            },
        )
        .unwrap();
        let mut recs = HashMap::new();
        recs.insert(
            0,
            (0..4)
                .map(|i| wire_rec(0, i, &format!("ord-{i}"), &format!(r#"{{"amount":{},"ok":true}}"#, i * 100)))
                .collect(),
        );
        recs.insert(
            1,
            (0..4)
                .map(|i| wire_rec(1, i, &format!("ord-{}", i + 10), &format!(r#"{{"amount":{},"ok":false}}"#, i * 50)))
                .collect(),
        );

        let adapter = MockKafkaAdapter::new(Some("tid-uuid-1"), Some("delete"), recs);
        let cfg = test_mq_cfg();

        // Cold scan: warms cache and filters.
        let req1 = KafkaScanRequest {
            topic: "orders".into(),
            mode: KafkaScanMode::Last,
            last_per_partition: Some(10),
            filter: KafkaScanFilter { expr: Some(".amount >= 100".into()), ..Default::default() },
            ..Default::default()
        };
        let res1 = execute_kafka_scan(&adapter, Some(&cfg), Some(dir.path()), req1.clone(), CancellationToken::new())
            .await
            .unwrap();
        assert!(!res1.served_from_cache);
        assert_eq!(res1.total_scanned, 8);
        assert_eq!(res1.matched, 5);
        let fetches_after_cold = adapter.fetch_calls.load(Ordering::SeqCst);
        assert!(fetches_after_cold > 0);

        // Hot scan with DIFFERENT filter expression: 0 broker fetches!
        let req2 = KafkaScanRequest {
            topic: "orders".into(),
            mode: KafkaScanMode::Last,
            last_per_partition: Some(10),
            filter: KafkaScanFilter { expr: Some(".ok == false and .amount > 0".into()), ..Default::default() },
            ..Default::default()
        };
        let res2 = execute_kafka_scan(&adapter, Some(&cfg), Some(dir.path()), req2.clone(), CancellationToken::new())
            .await
            .unwrap();
        assert!(res2.served_from_cache);
        assert_eq!(adapter.fetch_calls.load(Ordering::SeqCst), fetches_after_cold);
        assert_eq!(res2.total_scanned, 8);
        assert_eq!(res2.matched, 3);

        // Direct scan (--no-cache) with same filter must match cached result identically.
        let mut req_direct = req2;
        req_direct.no_cache = true;
        let res_direct =
            execute_kafka_scan(&adapter, Some(&cfg), Some(dir.path()), req_direct, CancellationToken::new())
                .await
                .unwrap();
        assert!(!res_direct.served_from_cache);
        assert_eq!(res2.matched, res_direct.matched);
        let ids_cached: Vec<_> = res2.messages.iter().map(|m| (m.partition, m.offset)).collect();
        let ids_direct: Vec<_> = res_direct.messages.iter().map(|m| (m.partition, m.offset)).collect();
        assert_eq!(ids_cached, ids_direct);
    }

    #[tokio::test]
    async fn fair_per_partition_truncation_and_cooperative_cancellation() {
        let mut recs = HashMap::new();
        recs.insert(0, (0..6).map(|i| wire_rec(0, i, "k", "{}")).collect());
        recs.insert(1, (0..6).map(|i| wire_rec(1, i, "k", "{}")).collect());

        // 1. Fair cap: maxResultMessages=4 across 2 partitions keeps 2 from P0 and 2 from P1.
        let adapter = MockKafkaAdapter::new(Some("tid-2"), Some("compact"), recs.clone());
        let cfg = test_mq_cfg();
        let dir = tempdir().unwrap();
        crate::mq::kafka_scan::cache::save_cache_config(
            dir.path(),
            &crate::mq::KafkaCacheConfig {
                enabled: true,
                max_entries: crate::mq::kafka_scan::cache::DEFAULT_CACHE_MAX_ENTRIES,
                max_bytes: crate::mq::kafka_scan::cache::DEFAULT_CACHE_MAX_BYTES,
            },
        )
        .unwrap();
        let res = execute_kafka_scan(
            &adapter,
            Some(&cfg),
            Some(dir.path()),
            KafkaScanRequest {
                topic: "t".into(),
                mode: KafkaScanMode::Last,
                last_per_partition: Some(10),
                max_result_messages: Some(4),
                ..Default::default()
            },
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert!(res.truncated);
        assert_eq!(res.matched, 4);
        assert_eq!(res.matched_raw, Some(12));
        assert!(res.warnings.contains(&"result-cap".to_string()));
        assert!(res.warnings.contains(&"cache-compacted-topic".to_string()));
        let p0_count = res.messages.iter().filter(|m| m.partition == 0).count();
        let p1_count = res.messages.iter().filter(|m| m.partition == 1).count();
        assert_eq!((p0_count, p1_count), (2, 2));

        // 2. Cooperative cancellation stops after first batch, closes session, and preserves partial hits.
        let adapter_cancel = MockKafkaAdapter::new(None, None, recs);
        let token = CancellationToken::new();
        *adapter_cancel.cancel_after_first_fetch.lock().unwrap() = Some(token.clone());
        let cancelled_res = execute_kafka_scan(
            &adapter_cancel,
            None,
            None,
            KafkaScanRequest {
                topic: "t".into(),
                mode: KafkaScanMode::Last,
                last_per_partition: Some(10),
                ..Default::default()
            },
            token,
        )
        .await
        .unwrap();
        assert!(cancelled_res.cancelled);
        assert!(cancelled_res.truncated);
        assert!(cancelled_res.warnings.contains(&"cancelled".to_string()));
        assert_eq!(cancelled_res.matched, 4); // 2 from P0 + 2 from P1 from first batch
        assert_eq!(adapter_cancel.close_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn skewed_partition_quota_redistribution_fills_up_to_cap() {
        let mut recs = HashMap::new();
        recs.insert(0, (0..200).map(|i| wire_rec(0, i, "k", "{}")).collect());
        for p in 1..=9 {
            recs.insert(p, vec![wire_rec(p, 0, "k", "{}")]);
        }
        let adapter = MockKafkaAdapter::new(None, None, recs);
        let res = execute_kafka_scan(
            &adapter,
            None,
            None,
            KafkaScanRequest {
                topic: "skewed".into(),
                mode: KafkaScanMode::Last,
                last_per_partition: Some(250),
                max_result_messages: Some(100),
                ..Default::default()
            },
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert!(res.truncated);
        assert_eq!(res.matched, 100);
        assert_eq!(res.matched_raw, Some(209));
        let p0_count = res.messages.iter().filter(|m| m.partition == 0).count();
        assert_eq!(p0_count, 91);
        for p in 1..=9 {
            assert_eq!(res.messages.iter().filter(|m| m.partition == p).count(), 1);
        }
    }

    #[test]
    fn validates_max_result_messages_up_to_100k() {
        let mut req =
            KafkaScanRequest { topic: "orders".into(), max_result_messages: Some(100_000), ..Default::default() };
        assert!(validate_scan_request(&req).is_ok());

        req.max_result_messages = Some(100_001);
        assert!(validate_scan_request(&req).is_err());
    }
}
