use super::{AppState, DatabaseType, PoolKind, TransferMode, TransferRequest};
use crate::db::ColumnInfo;

const DEFAULT_BATCH_ROWS: usize = 1_000;
const MAX_MYSQL_BATCH_ROWS: usize = 40_000;
// Bound the estimated page size before fetching, including space for decoded values.
// The existing write splitter independently caps each statement by max_allowed_packet.
const MYSQL_PAGE_BYTES: usize = 32 * 1024 * 1024;

pub(super) async fn rows_per_page(
    state: &AppState,
    request: &TransferRequest,
    source: DatabaseType,
    target: DatabaseType,
    pool_keys: [&str; 2],
    has_filter: bool,
    columns: &[ColumnInfo],
) -> usize {
    if request.batch_size != 0 {
        return request.batch_size;
    }
    if source != DatabaseType::Mysql
        || target != DatabaseType::Mysql
        || has_filter
        || request.source_connection_id == request.target_connection_id
        || !matches!(request.mode, TransferMode::Append | TransferMode::Overwrite)
    {
        return DEFAULT_BATCH_ROWS;
    }
    let batch_rows = estimated_batch_rows(columns);
    if batch_rows == DEFAULT_BATCH_ROWS {
        return batch_rows;
    }
    {
        let configs = state.configs.read().await;
        for id in [&request.source_connection_id, &request.target_connection_id] {
            if !configs.get(id).is_some_and(is_native_profile) {
                return DEFAULT_BATCH_ROWS;
            }
        }
    }
    for key in pool_keys {
        match state.pool_handle(key).await {
            Some(PoolKind::Mysql(pool, crate::connection::MysqlMode::Normal)) if !pool.is_stateless_http_tunnel() => {}
            _ => return DEFAULT_BATCH_ROWS,
        }
    }
    batch_rows
}

pub(super) fn is_native_profile(config: &crate::models::connection::ConnectionConfig) -> bool {
    config
        .driver_profile
        .as_deref()
        .is_none_or(|profile| profile.trim().is_empty() || profile.trim().eq_ignore_ascii_case("mysql"))
}

fn estimated_batch_rows(columns: &[ColumnInfo]) -> usize {
    if columns.is_empty() {
        return DEFAULT_BATCH_ROWS;
    }
    let mut row_bytes = 32usize;
    for column in columns {
        let Some(bytes) = estimated_column_bytes(column) else { return DEFAULT_BATCH_ROWS };
        row_bytes = row_bytes.saturating_add(bytes).saturating_add(48);
    }
    (MYSQL_PAGE_BYTES / row_bytes).clamp(DEFAULT_BATCH_ROWS, MAX_MYSQL_BATCH_ROWS)
}

fn estimated_column_bytes(column: &ColumnInfo) -> Option<usize> {
    let data_type = column.data_type.split(['(', ' ']).next()?.to_ascii_lowercase();
    match data_type.as_str() {
        "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "float" | "double" | "bit" | "year"
        | "date" | "time" | "datetime" | "timestamp" => Some(32),
        "decimal" | "numeric" => Some(72),
        "varchar" | "char" | "binary" | "varbinary" => {
            // Allow four UTF-8 bytes per character and room for hex-encoded binary values.
            let size = usize::try_from(column.character_maximum_length?).ok()?;
            Some(size.saturating_mul(4))
        }
        // Keep the legacy row count for text, JSON, BLOB, geometry, and unknown types.
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn column(data_type: &str, length: Option<i32>) -> ColumnInfo {
        ColumnInfo { data_type: data_type.into(), character_maximum_length: length, ..Default::default() }
    }

    #[test]
    fn mysql_automatic_batch_limits_narrow_wide_and_unbounded_rows() {
        let id = column("int unsigned", None);
        let narrow = [id.clone(), id.clone(), column("varchar(128)", Some(128))];
        assert_eq!(estimated_batch_rows(&narrow), 40_000);
        let wide = [id.clone(), column("varchar(4096)", Some(4096))];
        assert!((1_000..4_000).contains(&estimated_batch_rows(&wide)));
        assert_eq!(estimated_batch_rows(&[id.clone(), column("longblob", None)]), 1_000);
        assert_eq!(estimated_batch_rows(&[id, column("varchar(128)", None)]), 1_000);
    }
}
