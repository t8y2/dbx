use dbx_driver_mysql::mysql;
use mysql_async::prelude::Queryable;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[tokio::test]
#[ignore = "requires DBX_LIVE_MYSQL_PARTITIONS_URL and permission to create and drop a test database"]
async fn reads_range_boundaries_and_combines_subpartitions() {
    let url = std::env::var("DBX_LIVE_MYSQL_PARTITIONS_URL").expect("set DBX_LIVE_MYSQL_PARTITIONS_URL");
    let pool = mysql::connect(&url, Duration::from_secs(15)).await.unwrap();
    let mut conn = mysql::get_conn_with_health_check(&pool).await.unwrap();
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let database = format!("dbx_partition_test_{nonce}");
    conn.query_drop(format!("CREATE DATABASE `{database}`")).await.unwrap();

    let result = async {
        conn.query_drop(format!(
            "CREATE TABLE `{database}`.events (id INT NOT NULL, occurred_on DATE NOT NULL) \
             PARTITION BY RANGE COLUMNS (occurred_on) SUBPARTITION BY HASH (id) SUBPARTITIONS 2 \
             (PARTITION p2026 VALUES LESS THAN ('2027-01-01'), PARTITION pmax VALUES LESS THAN (MAXVALUE))",
        ))
        .await
        .map_err(|e| e.to_string())?;
        conn.query_drop(format!("CREATE TABLE `{database}`.ordinary (id INT)")).await.map_err(|e| e.to_string())?;
        let partitions = mysql::list_partitions(&pool, &database, "events").await?;
        let ordinary = mysql::list_partitions(&pool, &database, "ordinary").await?;
        Ok::<_, String>((partitions, ordinary))
    }
    .await;
    conn.query_drop(format!("DROP DATABASE `{database}`")).await.unwrap();
    let (partitions, ordinary) = result.unwrap();

    assert!(ordinary.is_empty());
    assert_eq!(partitions.len(), 2);
    assert_eq!((&*partitions[0].name, partitions[0].position), ("p2026", 1));
    assert_eq!(partitions[0].partition_type, "RANGE COLUMNS");
    assert!(partitions[0].value.contains("2027-01-01"));
    assert_eq!((&*partitions[1].name, partitions[1].position), ("pmax", 2));
    assert_eq!(partitions[1].value, "MAXVALUE");
    assert_eq!(partitions[1].estimated_rows, Some(0));
}
