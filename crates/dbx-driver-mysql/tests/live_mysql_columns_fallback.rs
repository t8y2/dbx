//! Run against a disposable MySQL database with CREATE TEMPORARY TABLES access.
//! Set `DBX_LIVE_MYSQL_COLUMNS_URL` to a connection URL that selects the database.
use dbx_driver_mysql::mysql;
use mysql_async::prelude::Queryable;
use std::time::Duration;

#[tokio::test]
#[ignore = "requires DBX_LIVE_MYSQL_COLUMNS_URL pointing at a disposable MySQL database"]
async fn get_columns_falls_back_with_one_pooled_connection() {
    let url = std::env::var("DBX_LIVE_MYSQL_COLUMNS_URL").expect("set DBX_LIVE_MYSQL_COLUMNS_URL");
    let pool = mysql::connect_with_ca_cert_and_pool_limit(&url, None, Duration::from_secs(2), 1).await.unwrap();

    let mut conn = mysql::get_conn_with_health_check(&pool).await.unwrap();
    let database: String = conn.query_first("SELECT DATABASE()").await.unwrap().expect("select a test database");
    conn.query_drop("CREATE TEMPORARY TABLE dbx_columns_fallback_probe (id INT PRIMARY KEY COMMENT 'probe column')")
        .await
        .unwrap();
    // Temporary tables are visible to SHOW COLUMNS in this session only.
    let metadata_count: u64 = conn
        .exec_first(
            "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
            (&database, "dbx_columns_fallback_probe"),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(metadata_count, 0);
    drop(conn);

    let columns = mysql::get_columns(&pool, &database, "dbx_columns_fallback_probe").await.unwrap();
    assert_eq!(columns.len(), 1);
    assert_eq!(columns[0].name, "id");
    assert!(columns[0].is_primary_key);
    assert_eq!(columns[0].comment.as_deref(), Some("probe column"));
    pool.disconnect().await.unwrap();
}
