//! Live GaussDB/openGauss scheduled-job catalog tests.
//!
//! Point `DBX_LIVE_POSTGRES_*` and `DBX_LIVE_OPENGAUSS_PW` at a writable
//! openGauss database. Jobs live in `pg_job`/`pg_job_proc`; these tests run the
//! SQL the GaussDB branch of `native_job_*_queries` produces.

use std::time::Duration;

use dbx_core::db::postgres;
use dbx_core::native_jobs::{NativeJobKind, NativeJobRef, NativeJobScope};
use dbx_sql::native_jobs::{
    native_job_catalog_queries, native_job_list_queries, NativeJobCatalogDialect, NativeJobCatalogPart,
};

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

fn cell<'a>(result: &'a dbx_core::types::QueryResult, row: usize, column: &str) -> Option<&'a serde_json::Value> {
    let index = result.columns.iter().position(|name| name == column)?;
    result.rows.get(row)?.get(index)
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_POSTGRES_* and DBX_LIVE_OPENGAUSS_PW pointing at a writable openGauss/GaussDB database"]
async fn live_opengauss_jobs_are_listed_and_read_from_pg_job() {
    let pool = postgres::connect(&live_opengauss_url(), Duration::from_secs(10)).await.expect("connect openGauss");
    let job_id = 32000_i64;
    let _ = postgres::execute_query(&pool, &format!("SELECT pkg_service.job_cancel({job_id})")).await;
    postgres::execute_query(
        &pool,
        &format!("SELECT pkg_service.job_submit({job_id}, 'select 1;', sysdate, 'interval ''1 hour''')"),
    )
    .await
    .expect("submit job");

    let list = native_job_list_queries(NativeJobCatalogDialect::Gaussdb, NativeJobKind::Legacy, None, "32000", 0, 100)
        .expect("list queries");
    let listed = postgres::execute_query(&pool, &list[0].sql).await.expect("run list query");
    assert_eq!(cell(&listed, 0, "DBX_JOB_ID").and_then(serde_json::Value::as_str), Some("32000"));
    assert_eq!(cell(&listed, 0, "BROKEN").and_then(serde_json::Value::as_str), Some("N"));

    let target = NativeJobRef::Legacy {
        scope: NativeJobScope { connection_id: "live".into(), database: String::new(), context_id: "live".into() },
        job_id: job_id.to_string(),
    };
    let definition =
        native_job_catalog_queries(NativeJobCatalogDialect::Gaussdb, &target, NativeJobCatalogPart::Definition)
            .expect("definition queries");
    let details = postgres::execute_query(&pool, &definition[0].sql).await.expect("run definition query");
    assert_eq!(cell(&details, 0, "WHAT").and_then(serde_json::Value::as_str), Some("select 1;"));

    let running = native_job_catalog_queries(NativeJobCatalogDialect::Gaussdb, &target, NativeJobCatalogPart::Running)
        .expect("running queries");
    postgres::execute_query(&pool, &running[0].sql).await.expect("run running query");

    postgres::execute_query(&pool, &format!("SELECT pkg_service.job_cancel({job_id})")).await.expect("cancel job");
}
