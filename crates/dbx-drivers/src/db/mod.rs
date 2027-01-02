pub use dbx_driver_agent::agent_driver;
pub mod clickhouse_driver;
pub mod cloudberry;
pub mod cloudflare_d1;
pub use cloudflare_d1 as cloudflare_d1_driver;
pub mod couchdb_driver;
pub use dbx_driver_mysql::{dolt, doris};
pub use dbx_driver_support::{ddl_scan, document_result};
pub mod duckdb_sql;
#[cfg(feature = "duckdb-sidecar")]
pub mod duckdb_worker_process;
#[cfg(feature = "duckdb-sidecar")]
pub mod duckdb_worker_protocol;
#[cfg(feature = "dynamodb")]
#[path = "dynamodb_driver.rs"]
pub mod dynamodb_driver;
#[cfg(not(feature = "dynamodb"))]
#[path = "dynamodb_driver_disabled.rs"]
pub mod dynamodb_driver;
pub mod easysearch_driver;
pub mod external_config;
pub use dbx_driver_elasticsearch as elasticsearch_driver;
pub use dbx_driver_support::{elasticsearch_sql, file_validator};
pub mod greenplum;
pub mod hbase_driver;
pub use dbx_driver_support::http_tunnel;
pub mod influxdb3_driver;
pub mod influxdb_driver;
pub use dbx_driver_mysql::manticoresearch;
pub mod meilisearch_driver;
pub use dbx_driver_mongodb::mongo_driver;
pub use dbx_driver_mysql::{mysql, mysql_compatible, ob_oracle, oceanbase_mysql};
pub mod opentenbase;
pub use dbx_driver_postgres as postgres;
pub mod proxy_tunnel;
pub mod questdb;
pub use dbx_driver_redis as redis_driver;
pub mod rqlite_driver;
pub mod salesforce_driver;
pub mod solr_driver;
pub mod sqlite;
pub mod sqlite_worker;
pub use dbx_driver_sqlserver as sqlserver;
pub use dbx_driver_support::ssh_host_key;
pub mod ssh_key_pem;
pub use dbx_platform::ssh_prompt;
pub mod ssh_proxy_command;
pub mod ssh_tunnel;
pub use dbx_driver_mysql::starrocks;
pub use dbx_driver_mysql::tidb;
pub use dbx_sql_core::tdsql_mysql;
pub mod transport_layer_tunnel;
pub mod turso_driver;
pub mod vector_driver;
pub mod victoriametrics_driver;
pub use dbx_driver_support::wkb;

pub use crate::mysql_event_sql::MysqlEventInfo;
pub use dbx_driver_support::db::*;

/// `PRAGMA table_xinfo` marks columns in `hidden`: 1 is a hidden column of a virtual table, which `table_info`
/// leaves out too; 2 and 3 are generated columns, which `table_info` also leaves out but belong to the table.
const SQLITE_HIDDEN_COLUMN: i64 = 1;

fn sqlite_generated_column_extra(hidden: i64) -> Option<String> {
    match hidden {
        2 => Some("generated always as virtual".to_string()),
        3 => Some("generated always as stored".to_string()),
        _ => None,
    }
}

#[derive(Default)]
struct SqliteBlobLocators {
    budget: dbx_sqlite_worker::protocol::SqliteBlobLocatorBudget,
    cells: Vec<crate::types::RawBlobCell>,
}

impl SqliteBlobLocators {
    fn record(&mut self, row_index: usize, column_index: usize, bytes: Option<&[u8]>) {
        self.record_sqlite(row_index, column_index, bytes, None);
    }

    fn record_sqlite(
        &mut self,
        row_index: usize,
        column_index: usize,
        bytes: Option<&[u8]>,
        display: Option<crate::types::SqliteBlobDisplay>,
    ) {
        if let Some(cell) = self.budget.admit(row_index, column_index, bytes, None, hex_encode) {
            let sqlite_display = cell.hex.is_none().then_some(display).flatten();
            self.cells.push(crate::types::RawBlobCell { row_index, column_index, hex: cell.hex, sqlite_display });
        }
    }

    fn finish(self) -> Option<Vec<crate::types::RawBlobCell>> {
        (!self.budget.exhausted()).then_some(self.cells)
    }
}

fn sqlite_blob_bytes_from_json(value: &serde_json::Value) -> Option<Vec<u8>> {
    value.as_array()?.iter().map(|byte| u8::try_from(byte.as_u64()?).ok()).collect()
}
