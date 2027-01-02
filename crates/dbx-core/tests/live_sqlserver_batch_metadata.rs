//! Schema comparison reads the columns of many tables in one query.

use std::time::Duration;

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD pointing at a writable SQL Server database"]
async fn live_sqlserver_batched_columns_match_the_columns_of_each_table() {
    let env = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("{name}"));
    let database = std::env::var("DBX_LIVE_SQLSERVER_DATABASE").unwrap_or_else(|_| "tempdb".to_string());
    let mut client = dbx_core::db::sqlserver::connect(
        &env("DBX_LIVE_SQLSERVER_HOST"),
        env("DBX_LIVE_SQLSERVER_PORT").parse().expect("valid DBX_LIVE_SQLSERVER_PORT"),
        &env("DBX_LIVE_SQLSERVER_USER"),
        &env("DBX_LIVE_SQLSERVER_PASSWORD"),
        Some(&database),
        None,
        Duration::from_secs(15),
    )
    .await
    .expect("connect SQL Server");

    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let tables = [format!("dbx_batch_a_{suffix}"), format!("dbx_batch_b_{suffix}")];
    let setup = format!(
        "CREATE TABLE dbo.[{}] (id int IDENTITY(1,1) PRIMARY KEY, name nvarchar(20) NULL);\
         CREATE TABLE dbo.[{}] (code varchar(8) NOT NULL, total decimal(10,2) NULL DEFAULT 0);",
        tables[0], tables[1]
    );
    dbx_core::db::sqlserver::execute_batch(&mut client, &setup).await.expect("create fixtures");

    let batch = dbx_core::db::sqlserver::get_columns_for_tables(&mut client, "dbo", &tables).await;
    let mut single = Vec::new();
    for table in &tables {
        single.push(dbx_core::db::sqlserver::get_columns(&mut client, "dbo", table).await);
    }
    let cleanup = format!("DROP TABLE dbo.[{}], dbo.[{}];", tables[0], tables[1]);
    dbx_core::db::sqlserver::execute_batch(&mut client, &cleanup).await.expect("drop fixtures");

    let batch = batch.expect("read batched columns");
    for (table, single) in tables.iter().zip(single) {
        let single = single.expect("read columns");
        assert_eq!(single.len(), 2, "{table}");
        assert_eq!(serde_json::to_value(&batch[table]).unwrap(), serde_json::to_value(&single).unwrap(), "{table}");
    }
}
