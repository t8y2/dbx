pub mod cloudflare_d1;
pub mod correction;
pub mod csv_export;
pub mod dameng_dump;
pub mod data_compare;
pub mod database_export;
pub mod docs;
mod duckdb_export;
pub mod export_runtime;
pub mod grid_clipboard_guard;
mod iotdb_export;
pub mod mongodb_dump;
pub mod mongodb_import_export;
pub mod navicat_nb3;
pub mod query_result_export;
mod sample_pairing;
pub mod script_generator;
pub mod sql_file_import;
pub mod sqlite_backup;
mod sqlite_export_cells;
pub mod table_export;
pub mod table_import;
pub mod transfer;
pub mod transfer_rebuild;
pub mod transfer_runner;

// Target for transient row batches, not a limit on total rows or on a
// single large value. Account for nested JSON without serializing it again.
const ROW_BATCH_TARGET_BYTES: usize = 8 * 1024 * 1024;

fn row_payload_bytes(row: &[serde_json::Value]) -> usize {
    fn value_bytes(value: &serde_json::Value) -> usize {
        use serde_json::Value;
        let extra = match value {
            Value::String(text) => text.len(),
            Value::Array(values) => values.iter().map(value_bytes).sum(),
            Value::Object(fields) => fields.iter().map(|(key, value)| key.len() + value_bytes(value)).sum(),
            _ => 0,
        };
        std::mem::size_of::<Value>() + extra
    }
    std::mem::size_of::<Vec<serde_json::Value>>() + row.iter().map(value_bytes).sum::<usize>()
}

/// Backend table reads can run without the desktop's effective JDBC dialect.
pub(crate) fn table_read_dialect(
    config: &crate::models::connection::ConnectionConfig,
) -> crate::models::connection::DatabaseType {
    use crate::models::connection::DatabaseType;
    if config.db_type == DatabaseType::Jdbc {
        let url = config.connection_string.as_deref().unwrap_or_default().trim().to_ascii_lowercase();
        if crate::sql_dialect::is_tdengine_jdbc(Some(config.db_type), config.driver_profile.as_deref())
            || ["jdbc:taos:", "jdbc:taos-ws:", "jdbc:taos-rs:"].iter().any(|prefix| url.starts_with(prefix))
            || config.jdbc_driver_class.as_deref().is_some_and(|class| class.trim().starts_with("com.taosdata.jdbc."))
        {
            return DatabaseType::Tdengine;
        }
    }
    crate::connection::sql_database_type(config)
}
