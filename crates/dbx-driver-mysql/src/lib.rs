#![recursion_limit = "256"]

pub use dbx_driver_support::db::*;
pub use dbx_driver_support::{db, execution, file_validator, wkb};
pub use dbx_sql_core::{mysql_event_sql, sql};
pub use dbx_sql_dialect::sql_dialect;
pub use dbx_types::{models, types};

pub mod dolt;
pub mod doris;
pub mod manticoresearch;
pub mod mysql;
pub mod mysql_compatible;
mod mysql_data_charset;
pub mod ob_oracle;
pub mod oceanbase_mysql;
pub mod starrocks;
pub mod tidb;

pub async fn checkout_mysql_transfer(pool: &mysql::MySqlPool, health_check: bool) -> Result<mysql_async::Conn, String> {
    mysql::transfer_mysql_connection(pool, health_check).await
}
