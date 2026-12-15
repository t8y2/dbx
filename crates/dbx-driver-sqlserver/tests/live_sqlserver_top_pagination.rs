use dbx_driver_sqlserver as sqlserver;
use dbx_sql_data::models::connection::DatabaseType;
use dbx_sql_data::query_result_sql::{build_paginated_query_sql, PaginatedQuerySqlOptions};
use std::time::Duration;

async fn connect_sqlserver() -> sqlserver::SqlServerClient {
    let host = std::env::var("DBX_TEST_SQLSERVER_HOST").expect("DBX_TEST_SQLSERVER_HOST");
    let port = std::env::var("DBX_TEST_SQLSERVER_PORT").ok().and_then(|value| value.parse().ok()).unwrap_or(1433);
    let user = std::env::var("DBX_TEST_SQLSERVER_USER").unwrap_or_else(|_| "sa".to_string());
    let password = std::env::var("DBX_TEST_SQLSERVER_PASSWORD").expect("DBX_TEST_SQLSERVER_PASSWORD");
    let database = std::env::var("DBX_TEST_SQLSERVER_DATABASE").unwrap_or_else(|_| "master".to_string());
    sqlserver::connect_with_port_explicit(
        &host,
        port,
        true,
        &user,
        &password,
        Some(&database),
        None,
        Duration::from_secs(15),
    )
    .await
    .expect("connect to SQL Server")
}

#[tokio::test]
#[ignore = "requires DBX_TEST_SQLSERVER_HOST and DBX_TEST_SQLSERVER_PASSWORD"]
async fn sqlserver_top_preserves_order_by_unprojected_column_across_pages() {
    let mut client = connect_sqlserver().await;
    sqlserver::execute_simple_batch_with_max_rows(
        &mut client,
        "CREATE TABLE #game_configs (id INT PRIMARY KEY, game_id INT, config VARCHAR(8), updated_at DATETIME);
         INSERT INTO #game_configs
         SELECT n, n, 'sample', DATEADD(day, n, '20260101')
         FROM (VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10),(11),(12)) AS t(n);",
        None,
    )
    .await
    .expect("create session-local pagination fixture");

    for (cols, order) in [
        ("game_id, config", "updated_at DESC"),
        ("game_id, config, [id] AS [__DBX_PK_0]", "updated_at DESC"),
        ("game_id, config, updated_at", "updated_at DESC"),
        ("game_id, config", "DATEADD(day, 1, updated_at) DESC, game_id"),
        ("game_id, config", "updated_at ASC"),
    ] {
        let sql = format!("SELECT TOP 10 {cols} FROM #game_configs ORDER BY {order}");
        let baseline = sqlserver::execute_query(&mut client, &sql).await.expect("run original TOP");
        assert_eq!(baseline.rows.len(), 10);

        for (limit, offset) in [(100, 0), (4, 0), (4, 4), (4, 8), (4, 12)] {
            let page = build_paginated_query_sql(PaginatedQuerySqlOptions {
                original_sql: sql.clone(),
                database_type: Some(DatabaseType::SqlServer),
                limit,
                offset,
            })
            .sql
            .expect("build page");
            let results =
                sqlserver::execute_batch_with_max_rows(&mut client, &page, Some(limit)).await.expect("execute page");
            let result = results.first().expect("page result");
            // Mapped later pages can carry an internal ROW_NUMBER column.
            let width = baseline.columns.len();
            assert_eq!(result.columns[..width], baseline.columns, "{page}");
            let rows = result.rows.iter().map(|row| &row[..width]).collect::<Vec<_>>();
            let expected = baseline.rows.iter().skip(offset).take(limit).map(|row| &row[..]).collect::<Vec<_>>();
            assert_eq!(rows, expected, "{page}");

            if limit == 4 && offset == 0 {
                let follow_up = sqlserver::execute_query(&mut client, "SELECT id FROM #game_configs").await.unwrap();
                assert_eq!(follow_up.rows.len(), 12, "ROWCOUNT leaked after {page}");
            }
        }
    }
}
