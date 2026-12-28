//! Live GaussDB/openGauss partitioning tests.
//!
//! Point `DBX_LIVE_POSTGRES_*` at a writable openGauss database. openGauss and
//! GaussDB keep partitioning in `pg_partition`, so these tests exercise the
//! GaussDB-specific tree builder rather than the declarative PostgreSQL one.

use std::time::Duration;

use dbx_core::db::postgres;
use dbx_core::types::{PgPartitionBound, PgPartitionKind};

fn encode_url_component(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '@' => encoded.push_str("%40"),
            ':' => encoded.push_str("%3A"),
            '/' => encoded.push_str("%2F"),
            '#' => encoded.push_str("%23"),
            '%' => encoded.push_str("%25"),
            _ => encoded.push(ch),
        }
    }
    encoded
}

fn live_opengauss_url() -> String {
    let host = std::env::var("DBX_LIVE_POSTGRES_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port = std::env::var("DBX_LIVE_POSTGRES_PORT").ok().and_then(|value| value.parse().ok()).unwrap_or(5432);
    let user = encode_url_component(&std::env::var("DBX_LIVE_POSTGRES_USER").unwrap_or_else(|_| "gaussdb".to_string()));
    let password = encode_url_component(&std::env::var("DBX_LIVE_OPENGAUSS_PW").unwrap_or_default());
    let database = std::env::var("DBX_LIVE_POSTGRES_DATABASE").unwrap_or_else(|_| "postgres".to_string());
    format!("postgresql://{user}:{password}@{host}:{port}/{database}")
}

fn fixture_statements(schema: &str) -> Vec<String> {
    vec![
        format!("CREATE SCHEMA \"{schema}\""),
        format!(
            "CREATE TABLE \"{schema}\".sales (id integer, sold_on date) \
             PARTITION BY RANGE (sold_on) ( \
               PARTITION sales_2024 VALUES LESS THAN ('2025-01-01'), \
               PARTITION sales_2025 VALUES LESS THAN ('2026-01-01'), \
               PARTITION sales_max VALUES LESS THAN (MAXVALUE))"
        ),
        format!(
            "CREATE TABLE \"{schema}\".events (region integer) \
             PARTITION BY LIST (region) ( \
               PARTITION events_a VALUES (1, 2), \
               PARTITION events_default VALUES (DEFAULT))"
        ),
        format!(
            "CREATE TABLE \"{schema}\".buckets (id integer) \
             PARTITION BY HASH (id) (PARTITION buckets_0, PARTITION buckets_1, PARTITION buckets_2)"
        ),
        format!(
            "CREATE TABLE \"{schema}\".nested (a integer, b integer) \
             PARTITION BY RANGE (a) SUBPARTITION BY LIST (b) ( \
               PARTITION nested_low VALUES LESS THAN (10) ( \
                 SUBPARTITION nested_low_1 VALUES (1), SUBPARTITION nested_low_2 VALUES (2)), \
               PARTITION nested_high VALUES LESS THAN (MAXVALUE) (SUBPARTITION nested_high_1 VALUES (1)))"
        ),
        format!("CREATE TABLE \"{schema}\".plain (id integer)"),
    ]
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_POSTGRES_* pointing at a writable openGauss/GaussDB database"]
async fn live_opengauss_partitioning_is_structured() {
    let pool = postgres::connect(&live_opengauss_url(), Duration::from_secs(10)).await.expect("connect openGauss");
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let schema = format!("dbx_gauss_{}", &suffix[..8]);
    postgres::execute_batch(&pool, &fixture_statements(&schema)).await.expect("create live partition fixture");

    let sales = postgres::get_table_partitioning_gaussdb(&pool, &schema, "sales").await.expect("sales");
    assert!(sales.is_partitioned);
    assert_eq!(sales.strategy, Some(PgPartitionKind::Range));
    assert_eq!(sales.key_definition.as_deref(), Some("RANGE (sold_on)"));
    assert_eq!(sales.partitions.len(), 3);
    assert_eq!(
        sales.partitions[0].bound,
        Some(PgPartitionBound::Range { from: vec!["MINVALUE".into()], to: vec!["'2025-01-01'".into()] })
    );
    assert_eq!(
        sales.partitions[1].bound,
        Some(PgPartitionBound::Range { from: vec!["'2025-01-01'".into()], to: vec!["'2026-01-01'".into()] })
    );
    assert_eq!(
        sales.partitions[2].bound,
        Some(PgPartitionBound::Range { from: vec!["'2026-01-01'".into()], to: vec!["MAXVALUE".into()] })
    );

    let events = postgres::get_table_partitioning_gaussdb(&pool, &schema, "events").await.expect("events");
    assert_eq!(events.strategy, Some(PgPartitionKind::List));
    assert_eq!(events.partitions[0].bound, Some(PgPartitionBound::List { values: vec!["1".into(), "2".into()] }));
    assert_eq!(events.default_partition.as_deref(), Some("events_default"));

    let buckets = postgres::get_table_partitioning_gaussdb(&pool, &schema, "buckets").await.expect("buckets");
    assert_eq!(buckets.strategy, Some(PgPartitionKind::Hash));
    assert_eq!(buckets.partitions[0].bound, Some(PgPartitionBound::Hash { modulus: 3, remainder: 0 }));
    assert_eq!(buckets.partitions[2].bound, Some(PgPartitionBound::Hash { modulus: 3, remainder: 2 }));

    let nested = postgres::get_table_partitioning_gaussdb(&pool, &schema, "nested").await.expect("nested");
    assert_eq!(nested.partitions.len(), 2);
    assert_eq!(nested.partitions[0].strategy, Some(PgPartitionKind::List));
    assert_eq!(nested.partitions[0].children.len(), 2);
    assert_eq!(nested.partitions[0].children[1].bound, Some(PgPartitionBound::List { values: vec!["2".into()] }));

    let plain = postgres::get_table_partitioning_gaussdb(&pool, &schema, "plain").await.expect("plain");
    assert!(!plain.is_partitioned);
    assert!(plain.partitions.is_empty());
    assert!(!postgres::gaussdb_table_is_partitioned(&pool, &schema, "plain").await.expect("plain probe"));
    assert!(postgres::gaussdb_table_is_partitioned(&pool, &schema, "sales").await.expect("sales probe"));

    let cleanup = format!("DROP SCHEMA \"{schema}\" CASCADE");
    let _ = postgres::execute_batch(&pool, &[cleanup]).await;
}
