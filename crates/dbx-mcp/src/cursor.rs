use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dbx_core::db::{QueryResult, QuerySnapshotBudget};
use dbx_core::types::{QueryMessage, SpatialColumn};
use serde_json::Value;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::http_auth::HttpAuth;

/// Idle time after which an unread query cursor expires and its buffered rows
/// are reclaimed.
pub const CURSOR_IDLE_TTL: Duration = Duration::from_secs(5 * 60);

/// Maximum number of concurrent server-side query cursors kept in memory.
/// Matches `MAX_SESSIONS` and evicts the least-recently-used cursor when full.
pub const MAX_ACTIVE_CURSORS: usize = 32;

/// Maximum rows captured in a single deterministic cursor snapshot. Matches
/// DBX's single-query row budget (`MAX_ROWS = 10_000`).
pub const CURSOR_MAX_BUFFER_ROWS: usize = dbx_core::query::MAX_ROWS;

/// Maximum estimated memory retained for remaining rows of one cursor (16 MiB).
pub const CURSOR_MAX_BUFFER_BYTES: usize = QuerySnapshotBudget::MAX_BYTES;

/// Maximum estimated memory retained across all active cursors combined (64 MiB).
pub const CURSOR_STORE_MAX_BYTES: usize = 64 * 1024 * 1024;

/// Upper bound on recently-expired cursor IDs remembered so callers receive
/// `CURSOR_EXPIRED` instead of a generic `CURSOR_NOT_FOUND`.
const MAX_RECENT_EXPIRED_IDS: usize = 256;

/// Security and scope context captured when a cursor is created and re-verified
/// on every subsequent page fetch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CursorOwnerContext {
    pub connection_id: String,
    pub database: String,
    pub tool_name: String,
    pub session_id: Option<String>,
    pub schema: Option<String>,
    pub sql: String,
    pub allow_database_switch: bool,
    pub was_read_only_sql: bool,
    pub auth_generation: Option<u64>,
    pub masking_policy: dbx_core::mcp_masking::McpMaskingPolicy,
}

/// One page served by [`QueryCursorStore`] together with pagination signals.
#[derive(Debug, Clone)]
pub struct CursorPageResult {
    pub result: QueryResult,
    pub next_cursor: Option<String>,
    pub rows_scanned: u64,
    pub cursor_unsupported: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CursorLookupError {
    Expired,
    NotFound,
}

struct BufferedRow {
    values: Vec<Value>,
    estimated_bytes: usize,
}

struct QueryCursorEntry {
    owner: CursorOwnerContext,
    columns: Vec<String>,
    column_types: Vec<String>,
    column_sortables: Vec<bool>,
    spatial_columns: Vec<SpatialColumn>,
    remaining_rows: VecDeque<BufferedRow>,
    remaining_spatial_values: VecDeque<Vec<Option<u32>>>,
    messages: Vec<QueryMessage>,
    rows_scanned_from_source: u64,
    source_truncated: bool,
    buffered_bytes: usize,
    last_used: Instant,
    last_used_seq: u64,
}

#[derive(Default)]
struct QueryCursorState {
    entries: HashMap<String, QueryCursorEntry>,
    expired_ids: VecDeque<String>,
    expired_set: HashSet<String>,
    total_buffered_bytes: usize,
    seq: u64,
}

impl QueryCursorState {
    fn next_seq(&mut self) -> u64 {
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    fn record_expired(&mut self, id: String) {
        if self.expired_set.insert(id.clone()) {
            self.expired_ids.push_back(id);
            while self.expired_ids.len() > MAX_RECENT_EXPIRED_IDS {
                if let Some(evicted) = self.expired_ids.pop_front() {
                    self.expired_set.remove(&evicted);
                }
            }
        }
    }

    fn sweep_expired(&mut self, idle_ttl: Duration) {
        let now = Instant::now();
        let expired = self
            .entries
            .iter()
            .filter(|(_, entry)| now.duration_since(entry.last_used) >= idle_ttl)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in expired {
            if let Some(entry) = self.entries.remove(&id) {
                self.total_buffered_bytes = self.total_buffered_bytes.saturating_sub(entry.buffered_bytes);
                self.record_expired(id);
            }
        }
    }

    fn evict_lru(&mut self) -> bool {
        let oldest = self
            .entries
            .iter()
            .min_by_key(|(_, entry)| (entry.last_used, entry.last_used_seq))
            .map(|(id, _)| id.clone());
        let Some(id) = oldest else {
            return false;
        };
        if let Some(entry) = self.entries.remove(&id) {
            self.total_buffered_bytes = self.total_buffered_bytes.saturating_sub(entry.buffered_bytes);
        }
        true
    }
}

/// Bounded in-memory store for deterministic server-side query result cursors.
///
/// One store is shared across requests on Streamable HTTP endpoints (matching
/// [`crate::McpSessionStore`]), so stateless HTTP clients can paginate across
/// calls while memory, cursor count, and idle lifetime stay strictly bounded.
pub struct QueryCursorStore {
    state: Mutex<QueryCursorState>,
    idle_ttl: Duration,
    max_active_cursors: usize,
    max_buffer_rows: usize,
    max_buffer_bytes: usize,
    max_store_bytes: usize,
}

impl Default for QueryCursorStore {
    fn default() -> Self {
        Self {
            state: Mutex::new(QueryCursorState::default()),
            idle_ttl: CURSOR_IDLE_TTL,
            max_active_cursors: MAX_ACTIVE_CURSORS,
            max_buffer_rows: CURSOR_MAX_BUFFER_ROWS,
            max_buffer_bytes: CURSOR_MAX_BUFFER_BYTES,
            max_store_bytes: CURSOR_STORE_MAX_BYTES,
        }
    }
}

impl QueryCursorStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn with_limits(
        idle_ttl: Duration,
        max_active_cursors: usize,
        max_buffer_rows: usize,
        max_buffer_bytes: usize,
        max_store_bytes: usize,
    ) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(QueryCursorState::default()),
            idle_ttl,
            max_active_cursors: max_active_cursors.max(1),
            max_buffer_rows: max_buffer_rows.max(1),
            max_buffer_bytes: max_buffer_bytes.max(1),
            max_store_bytes: max_store_bytes.max(1),
        })
    }

    pub fn max_buffer_rows(&self) -> usize {
        self.max_buffer_rows
    }

    pub(crate) fn read_budget(&self) -> QuerySnapshotBudget {
        QuerySnapshotBudget::new(self.max_buffer_rows, self.max_buffer_bytes.min(self.max_store_bytes))
    }

    /// Slice the initial page out of a single-execution query snapshot and store
    /// any remaining rows under a fresh opaque cursor token.
    pub async fn paginate_initial(
        &self,
        owner: CursorOwnerContext,
        snapshot: QueryResult,
        page_size: usize,
    ) -> CursorPageResult {
        self.paginate_initial_checked(owner, snapshot, page_size, None).await.expect("no HTTP authentication")
    }

    pub(crate) async fn paginate_initial_checked(
        &self,
        owner: CursorOwnerContext,
        mut snapshot: QueryResult,
        page_size: usize,
        auth: Option<&HttpAuth>,
    ) -> Result<CursorPageResult, CursorLookupError> {
        let page_size = page_size.max(1);
        let rows_scanned = snapshot.rows.len() as u64;
        let source_truncated = snapshot.truncated || snapshot.has_more;

        // Never expose an internal driver result-session ID as an MCP cursor.
        snapshot.session_id = None;

        if snapshot.rows.len() <= page_size {
            snapshot.has_more = source_truncated;
            snapshot.truncated = source_truncated;
            return Ok(CursorPageResult {
                result: snapshot,
                next_cursor: None,
                rows_scanned,
                cursor_unsupported: source_truncated,
            });
        }

        let remaining_raw_rows = snapshot.rows.split_off(page_size);
        let remaining_raw_spatial = if snapshot.spatial_values.len() > page_size {
            snapshot.spatial_values.split_off(page_size)
        } else {
            Vec::new()
        };

        // Row-indexed preview metadata is only valid for the full un-sliced result.
        snapshot.deferred_large_value_cells.clear();
        snapshot.raw_key_cells.clear();
        snapshot.raw_blob_cells = None;

        let budget = self.read_budget();
        let byte_cap = budget.remaining_bytes;
        let mut remaining_rows = VecDeque::new();
        let mut remaining_spatial_values = VecDeque::new();
        let mut buffered_bytes = cursor_metadata_bytes(&snapshot, &owner);
        let mut snapshot_cap_hit = false;

        let mut spatial_iter = remaining_raw_spatial.into_iter();
        for row in remaining_raw_rows {
            let spatial = spatial_iter.next();
            let estimated_bytes = QuerySnapshotBudget::row_bytes(&row, spatial.as_deref().unwrap_or_default())
                .saturating_add(size_of::<usize>());
            if page_size.saturating_add(remaining_rows.len()) >= budget.max_rows
                || buffered_bytes.saturating_add(estimated_bytes) > byte_cap
            {
                snapshot_cap_hit = true;
                break;
            }
            buffered_bytes = buffered_bytes.saturating_add(estimated_bytes);
            remaining_rows.push_back(BufferedRow { values: row, estimated_bytes });
            if let Some(spatial) = spatial {
                remaining_spatial_values.push_back(spatial);
            }
        }

        if remaining_rows.is_empty() {
            // Even the first buffered row exceeds the configured byte budget;
            // report honesty instead of truncating silently or omitting `has_more`.
            snapshot.has_more = true;
            snapshot.truncated = true;
            return Ok(CursorPageResult {
                result: snapshot,
                next_cursor: None,
                rows_scanned,
                cursor_unsupported: true,
            });
        }

        let cursor_id = new_cursor_id();
        {
            let mut state = self.state.lock().await;
            let _generation = auth
                .map(|auth| auth.guard_generation(owner.auth_generation).ok_or(CursorLookupError::Expired))
                .transpose()?;
            state.sweep_expired(self.idle_ttl);
            while state.entries.len() >= self.max_active_cursors
                || (state.total_buffered_bytes.saturating_add(buffered_bytes) > self.max_store_bytes
                    && !state.entries.is_empty())
            {
                if !state.evict_lru() {
                    break;
                }
            }
            let seq = state.next_seq();
            state.total_buffered_bytes = state.total_buffered_bytes.saturating_add(buffered_bytes);
            state.entries.insert(
                cursor_id.clone(),
                QueryCursorEntry {
                    owner,
                    columns: snapshot.columns.clone(),
                    column_types: snapshot.column_types.clone(),
                    column_sortables: snapshot.column_sortables.clone(),
                    spatial_columns: snapshot.spatial_columns.clone(),
                    remaining_rows,
                    remaining_spatial_values,
                    messages: snapshot.messages.clone(),
                    rows_scanned_from_source: rows_scanned,
                    source_truncated: source_truncated || snapshot_cap_hit,
                    buffered_bytes,
                    last_used: Instant::now(),
                    last_used_seq: seq,
                },
            );
        }

        snapshot.has_more = true;
        snapshot.truncated = true;
        Ok(CursorPageResult { result: snapshot, next_cursor: Some(cursor_id), rows_scanned, cursor_unsupported: false })
    }

    /// Peek at a cursor's ownership metadata without consuming or advancing it.
    pub async fn inspect_owner(&self, cursor_id: &str) -> Result<CursorOwnerContext, CursorLookupError> {
        let mut state = self.state.lock().await;
        state.sweep_expired(self.idle_ttl);
        if let Some(entry) = state.entries.get(cursor_id) {
            return Ok(entry.owner.clone());
        }
        if state.expired_set.contains(cursor_id) {
            Err(CursorLookupError::Expired)
        } else {
            Err(CursorLookupError::NotFound)
        }
    }

    /// Remove a cursor explicitly (for example, when its HTTP auth token
    /// rotated or its owning MCP session expired).
    pub async fn invalidate(&self, cursor_id: &str, mark_expired: bool) {
        let mut state = self.state.lock().await;
        if let Some(entry) = state.entries.remove(cursor_id) {
            state.total_buffered_bytes = state.total_buffered_bytes.saturating_sub(entry.buffered_bytes);
        }
        if mark_expired {
            state.record_expired(cursor_id.to_string());
        }
    }

    /// Atomically consume `cursor_id`, advance by `page_size` rows, and either
    /// rotate to a new cursor token (when more rows remain) or release the
    /// cursor immediately on the final page.
    pub async fn take_next_page(
        &self,
        cursor_id: &str,
        expected_owner: &CursorOwnerContext,
        page_size: usize,
    ) -> Result<CursorPageResult, CursorLookupError> {
        self.take_next_page_checked(cursor_id, expected_owner, page_size, None).await
    }

    pub(crate) async fn take_next_page_checked(
        &self,
        cursor_id: &str,
        expected_owner: &CursorOwnerContext,
        page_size: usize,
        auth: Option<&HttpAuth>,
    ) -> Result<CursorPageResult, CursorLookupError> {
        let page_size = page_size.max(1);
        let mut state = self.state.lock().await;
        let _generation = auth
            .map(|auth| auth.guard_generation(expected_owner.auth_generation).ok_or(CursorLookupError::Expired))
            .transpose()?;
        state.sweep_expired(self.idle_ttl);
        match state.entries.get(cursor_id) {
            Some(entry) if &entry.owner == expected_owner => {}
            Some(_) => return Err(CursorLookupError::NotFound),
            None => {
                return if state.expired_set.contains(cursor_id) {
                    Err(CursorLookupError::Expired)
                } else {
                    Err(CursorLookupError::NotFound)
                };
            }
        }

        let mut entry = state.entries.remove(cursor_id).expect("checked present above");
        state.total_buffered_bytes = state.total_buffered_bytes.saturating_sub(entry.buffered_bytes);

        let take = page_size.min(entry.remaining_rows.len());
        let mut rows = Vec::with_capacity(take);
        let mut drained_bytes = 0usize;
        for row in entry.remaining_rows.drain(..take) {
            drained_bytes = drained_bytes.saturating_add(row.estimated_bytes);
            rows.push(row.values);
        }
        entry.buffered_bytes = entry.buffered_bytes.saturating_sub(drained_bytes);

        let spatial_take = take.min(entry.remaining_spatial_values.len());
        let spatial_values = entry.remaining_spatial_values.drain(..spatial_take).collect::<Vec<_>>();

        let more_in_buffer = !entry.remaining_rows.is_empty();
        let has_more = more_in_buffer || entry.source_truncated;
        let cursor_unsupported = !more_in_buffer && entry.source_truncated;
        let rows_scanned = entry.rows_scanned_from_source;

        let result = QueryResult {
            deferred_large_value_cells: Vec::new(),
            columns: entry.columns.clone(),
            column_types: entry.column_types.clone(),
            column_sortables: entry.column_sortables.clone(),
            spatial_columns: entry.spatial_columns.clone(),
            spatial_values,
            rows,
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: has_more,
            session_id: None,
            has_more,
            elasticsearch_raw_body: None,
            messages: entry.messages.clone(),
        };

        let next_cursor = if more_in_buffer {
            let rotated = new_cursor_id();
            entry.last_used = Instant::now();
            entry.last_used_seq = state.next_seq();
            state.total_buffered_bytes = state.total_buffered_bytes.saturating_add(entry.buffered_bytes);
            state.entries.insert(rotated.clone(), entry);
            Some(rotated)
        } else {
            None
        };

        Ok(CursorPageResult { result, next_cursor, rows_scanned, cursor_unsupported })
    }

    #[cfg(test)]
    pub(crate) async fn expire_for_test(&self, cursor_id: &str) {
        let mut state = self.state.lock().await;
        if let Some(entry) = state.entries.get_mut(cursor_id) {
            entry.last_used = Instant::now() - self.idle_ttl - Duration::from_secs(1);
        }
    }

    #[cfg(test)]
    pub(crate) async fn active_count_for_test(&self) -> usize {
        self.state.lock().await.entries.len()
    }
}

fn new_cursor_id() -> String {
    format!("mcp-cursor-{}", Uuid::new_v4())
}

fn cursor_metadata_bytes(snapshot: &QueryResult, owner: &CursorOwnerContext) -> usize {
    let mut bytes = QuerySnapshotBudget::column_bytes(&snapshot.columns, &snapshot.column_types)
        .saturating_add(snapshot.column_sortables.len())
        .saturating_add(std::mem::size_of_val(snapshot.spatial_columns.as_slice()))
        .saturating_add(std::mem::size_of_val(snapshot.messages.as_slice()))
        .saturating_add(owner.connection_id.len())
        .saturating_add(owner.database.len())
        .saturating_add(owner.tool_name.len())
        .saturating_add(owner.sql.len())
        .saturating_add(owner.schema.as_ref().map_or(0, String::len))
        .saturating_add(owner.session_id.as_ref().map_or(0, String::len));
    for message in &snapshot.messages {
        bytes = bytes.saturating_add(message.message.len()).saturating_add(message.severity.len());
        for field in [&message.code, &message.detail, &message.hint] {
            bytes = bytes.saturating_add(field.as_ref().map_or(0, String::len));
        }
    }
    bytes
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn owner(connection_id: &str) -> CursorOwnerContext {
        CursorOwnerContext {
            connection_id: connection_id.to_string(),
            database: "app".to_string(),
            tool_name: "dbx_execute_query".to_string(),
            session_id: None,
            schema: None,
            sql: "SELECT id FROM items".to_string(),
            allow_database_switch: false,
            was_read_only_sql: true,
            auth_generation: None,
            masking_policy: dbx_core::mcp_masking::McpMaskingPolicy::default(),
        }
    }

    fn snapshot_with_rows(count: usize, truncated: bool) -> QueryResult {
        QueryResult {
            deferred_large_value_cells: Vec::new(),
            columns: vec!["id".to_string()],
            column_types: vec!["integer".to_string()],
            column_sortables: vec![true],
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: (1..=count).map(|id| vec![json!(id)]).collect(),
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            affected_rows: 0,
            execution_time_ms: 3,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        }
    }

    #[tokio::test]
    async fn paginates_all_rows_and_cleans_up_on_final_page() {
        let store = QueryCursorStore::new();
        let owner = owner("conn-1");

        let page1 = store.paginate_initial(owner.clone(), snapshot_with_rows(5, false), 2).await;
        assert_eq!(page1.result.rows, vec![vec![json!(1)], vec![json!(2)]]);
        assert!(page1.result.has_more);
        assert_eq!(page1.rows_scanned, 5);
        assert!(!page1.cursor_unsupported);
        let cursor1 = page1.next_cursor.expect("page 1 must yield next_cursor");
        assert_eq!(store.active_count_for_test().await, 1);

        let page2 = store.take_next_page(&cursor1, &owner, 2).await.expect("page 2");
        assert_eq!(page2.result.rows, vec![vec![json!(3)], vec![json!(4)]]);
        assert!(page2.result.has_more);
        assert_eq!(page2.rows_scanned, 5);
        let cursor2 = page2.next_cursor.expect("page 2 must yield rotated cursor");
        assert_ne!(cursor1, cursor2, "cursor token must rotate per page");
        assert_eq!(
            store.inspect_owner(&cursor1).await,
            Err(CursorLookupError::NotFound),
            "consumed cursor must not be reusable"
        );

        let page3 = store.take_next_page(&cursor2, &owner, 2).await.expect("page 3");
        assert_eq!(page3.result.rows, vec![vec![json!(5)]]);
        assert!(!page3.result.has_more);
        assert!(!page3.result.truncated);
        assert!(page3.next_cursor.is_none());
        assert!(!page3.cursor_unsupported);
        assert_eq!(store.active_count_for_test().await, 0, "final page must immediately free cursor");
        assert_eq!(store.take_next_page(&cursor2, &owner, 2).await.unwrap_err(), CursorLookupError::NotFound);
    }

    #[tokio::test]
    async fn expired_cursor_reports_expired_distinct_from_unknown() {
        let store = QueryCursorStore::with_limits(Duration::from_secs(60), 8, 100, 1024 * 1024, 2 * 1024 * 1024);
        let owner = owner("conn-1");
        let page1 = store.paginate_initial(owner.clone(), snapshot_with_rows(4, false), 2).await;
        let cursor = page1.next_cursor.unwrap();

        store.expire_for_test(&cursor).await;
        assert_eq!(store.inspect_owner(&cursor).await, Err(CursorLookupError::Expired));
        assert_eq!(store.take_next_page(&cursor, &owner, 2).await.unwrap_err(), CursorLookupError::Expired);
        assert_eq!(store.inspect_owner("mcp-cursor-does-not-exist").await, Err(CursorLookupError::NotFound));
    }

    #[tokio::test]
    async fn max_active_cursors_evicts_least_recently_used_cursor() {
        let store = QueryCursorStore::with_limits(Duration::from_secs(300), 2, 100, 1024 * 1024, 4 * 1024 * 1024);
        let owner = owner("conn-1");

        let c1 = store.paginate_initial(owner.clone(), snapshot_with_rows(4, false), 2).await.next_cursor.unwrap();
        let c2 = store.paginate_initial(owner.clone(), snapshot_with_rows(4, false), 2).await.next_cursor.unwrap();
        // Touch c1 by advancing a single row so c2 becomes LRU.
        let c1_next = store.take_next_page(&c1, &owner, 1).await.unwrap().next_cursor.unwrap();

        let c3 = store.paginate_initial(owner.clone(), snapshot_with_rows(4, false), 2).await.next_cursor.unwrap();
        assert_eq!(store.active_count_for_test().await, 2);
        assert_eq!(store.inspect_owner(&c2).await, Err(CursorLookupError::NotFound), "LRU cursor must be evicted");
        assert!(store.inspect_owner(&c1_next).await.is_ok());
        assert!(store.inspect_owner(&c3).await.is_ok());
    }

    #[tokio::test]
    async fn source_or_byte_cap_truncation_signals_cursor_unsupported_when_buffer_exhausts() {
        let store = QueryCursorStore::with_limits(Duration::from_secs(300), 4, 4, 1024 * 1024, 2 * 1024 * 1024);
        let owner = owner("conn-1");

        let page1 = store.paginate_initial(owner.clone(), snapshot_with_rows(4, true), 2).await;
        assert!(page1.result.has_more);
        assert!(!page1.cursor_unsupported);
        let cursor = page1.next_cursor.expect("first page still has buffered rows");

        let page2 = store.take_next_page(&cursor, &owner, 2).await.unwrap();
        assert_eq!(page2.result.rows, vec![vec![json!(3)], vec![json!(4)]]);
        assert!(page2.result.has_more, "source had more rows beyond buffer cap");
        assert!(page2.next_cursor.is_none());
        assert!(page2.cursor_unsupported, "must honestly signal cursor_unsupported at snapshot cap");
    }

    #[tokio::test]
    async fn cursor_rotation_after_owner_lookup_cannot_advance_the_page() {
        let auth = HttpAuth::new("first".into(), Vec::<String>::new(), true).unwrap();
        let store = QueryCursorStore::new();
        let mut context = owner("conn-1");
        context.auth_generation = Some(auth.token_generation());
        let first =
            store.paginate_initial_checked(context, snapshot_with_rows(3, false), 1, Some(&auth)).await.unwrap();
        let cursor = first.next_cursor.unwrap();
        let inspected = store.inspect_owner(&cursor).await.unwrap();
        auth.reconfigure(Some("second".into()), Vec::<String>::new(), Vec::<String>::new()).unwrap();
        let page = store.take_next_page_checked(&cursor, &inspected, 1, Some(&auth)).await;
        assert_eq!(page.unwrap_err(), CursorLookupError::Expired);
        assert_eq!(store.inspect_owner(&cursor).await.unwrap(), inspected);
    }

    #[tokio::test]
    async fn cursor_budget_accounts_for_spatial_values_and_releases_metadata_on_drain() {
        let owner = owner("conn-1");
        let mut snapshot = snapshot_with_rows(3, false);
        snapshot.spatial_columns = vec![SpatialColumn { column_index: 0, srid: Some(4326) }];
        snapshot.spatial_values = vec![vec![Some(4326)], vec![Some(3857)], vec![None]];
        let bytes = cursor_metadata_bytes(&snapshot, &owner)
            + QuerySnapshotBudget::row_bytes(&snapshot.rows[1], &snapshot.spatial_values[1])
            + size_of::<usize>();

        let small = QueryCursorStore::with_limits(Duration::from_secs(60), 2, 100, bytes - 1, 4096);
        let first = small.paginate_initial(owner.clone(), snapshot.clone(), 1).await;
        assert!(first.cursor_unsupported);
        assert!(first.next_cursor.is_none());
        assert_eq!(small.state.lock().await.total_buffered_bytes, 0);

        let store = QueryCursorStore::with_limits(Duration::from_secs(60), 2, 100, 4096, bytes);
        let first = store.paginate_initial(owner.clone(), snapshot, 1).await;
        assert_eq!(first.result.spatial_values, vec![vec![Some(4326)]]);
        assert_eq!(store.state.lock().await.total_buffered_bytes, bytes);
        let next = store.take_next_page(&first.next_cursor.unwrap(), &owner, 1).await.unwrap();
        assert_eq!(next.result.spatial_values, vec![vec![Some(3857)]]);
        assert!(next.cursor_unsupported);
        assert_eq!(store.state.lock().await.total_buffered_bytes, 0);
    }

    #[test]
    fn cursor_read_budget_includes_spatial_keys_and_preview_references() {
        use dbx_core::db::{LargeValueCell, OriginalKeyCell};

        let row = vec![json!({"nested": ["value"]})];
        let bytes = QuerySnapshotBudget::row_bytes(&row, &[]);
        let mut budget = QuerySnapshotBudget::new(10_000, bytes);
        let keys = [OriginalKeyCell { row_index: 0, column_index: 0, value: json!("original") }];
        let previews = [LargeValueCell {
            row_index: 0,
            column_index: 0,
            original_bytes: 65536,
            value_ref: Some("reference".into()),
            pending_decode: None,
        }];
        assert!(!budget.accept_row(&row, &[Some(4326)], &[], &[]));
        assert!(!budget.accept_row(&row, &[], &keys, &[]));
        assert!(!budget.accept_row(&row, &[], &[], &previews));
        assert!(budget.accept_row(&row, &[], &[], &[]));
        assert_eq!(budget.remaining_bytes, 0);
    }

    #[tokio::test]
    async fn byte_budget_trims_excess_rows_and_marks_final_buffered_page_unsupported() {
        // Each row is ~40 bytes; allow ~90 bytes so only 2 of 4 remaining rows fit.
        let owner = owner("conn-1");
        let snapshot = snapshot_with_rows(6, false);
        // 元数据与行对象共享上限，按当前平台的实际布局精确容纳两行。
        let bytes = cursor_metadata_bytes(&snapshot, &owner)
            + 2 * (QuerySnapshotBudget::row_bytes(&snapshot.rows[0], &[]) + size_of::<usize>());
        let store = QueryCursorStore::with_limits(Duration::from_secs(300), 4, 100, bytes, 1024);

        let page1 = store.paginate_initial(owner.clone(), snapshot, 2).await;
        assert_eq!(page1.rows_scanned, 6);
        let cursor = page1.next_cursor.expect("some rows should still fit within byte cap");

        let page2 = store.take_next_page(&cursor, &owner, 10).await.unwrap();
        assert_eq!(page2.result.rows, vec![vec![json!(3)], vec![json!(4)]]);
        assert!(page2.result.has_more);
        assert!(page2.cursor_unsupported);
        assert!(page2.next_cursor.is_none());
    }
}
