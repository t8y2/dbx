//! A database export of SQL Server has to rebuild alias types, constraints and indexed views
//! in an empty database.

use std::sync::Arc;

use dbx_core::connection::AppState;
use dbx_core::database_export::export_database_sql_core;
use serde_json::json;

const SETUP: &str = "\
    CREATE TYPE dbo.Phone FROM nvarchar(20) NOT NULL;
    GO
    CREATE TABLE dbo.customers (id int NOT NULL CONSTRAINT pk_customers PRIMARY KEY NONCLUSTERED, phone dbo.Phone NULL,
        balance int NOT NULL CONSTRAINT df_balance DEFAULT 0, CONSTRAINT ck_balance CHECK (balance >= 0));
    CREATE CLUSTERED INDEX cix_customers ON dbo.customers (balance);
    ALTER TABLE dbo.customers ADD CONSTRAINT ck_off CHECK (id > 100);
    ALTER TABLE dbo.customers NOCHECK CONSTRAINT ck_off;
    INSERT INTO dbo.customers VALUES (1, N'电话', 5);
    GO
    CREATE VIEW dbo.v_totals WITH SCHEMABINDING AS
        SELECT balance, COUNT_BIG(*) AS n FROM dbo.customers GROUP BY balance;
    GO
    CREATE UNIQUE CLUSTERED INDEX cix_v_totals ON dbo.v_totals (balance);";

const CATALOG: &str = "\
    SELECT CONCAT(OBJECT_NAME(c.object_id), '.', c.name, ' ', TYPE_NAME(c.user_type_id), ' ', c.is_nullable)
        FROM sys.columns c JOIN sys.objects o ON o.object_id = c.object_id AND o.type IN ('U', 'V')
    UNION ALL SELECT CONCAT(i.name, ' ', i.type_desc, ' ', i.is_primary_key)
        FROM sys.indexes i JOIN sys.objects o ON o.object_id = i.object_id AND o.type IN ('U', 'V') WHERE i.name IS NOT NULL
    UNION ALL SELECT CONCAT(name, ' ', definition, ' ', is_disabled, is_not_trusted) FROM sys.check_constraints
    UNION ALL SELECT CONCAT(name, ' ', definition) FROM sys.default_constraints
    UNION ALL SELECT CONCAT(id, ' ', phone, ' ', balance) FROM dbo.customers
    ORDER BY 1";

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD of a server that may create databases"]
async fn live_sqlserver_database_export_restores_into_an_empty_database() {
    let env = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("{name}"));
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
    let state = Arc::new(AppState::new(storage));
    let config = serde_json::from_value(json!({
        "id": "live", "name": "live", "db_type": "sqlserver",
        "host": env("DBX_LIVE_SQLSERVER_HOST"), "port": env("DBX_LIVE_SQLSERVER_PORT").parse::<u16>().unwrap(),
        "username": env("DBX_LIVE_SQLSERVER_USER"), "password": env("DBX_LIVE_SQLSERVER_PASSWORD"),
        "database": "master"
    }))
    .unwrap();
    state.configs.write().await.insert("live".to_string(), config);

    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let (source, target) = (format!("dbx_export_{suffix}"), format!("dbx_restore_{suffix}"));
    let run = |database: String, sql: String| {
        let state = state.clone();
        async move {
            dbx_core::query::execute_multi_core(&state, "live", &database, &sql, None, Default::default())
                .await
                .unwrap_or_else(|error| panic!("{sql}: {error:?}"))
        }
    };
    run("master".into(), format!("CREATE DATABASE {source}; CREATE DATABASE {target};")).await;
    for batch in dbx_core::sql::split_sql_batches(SETUP) {
        run(source.clone(), batch).await;
    }

    let file = dir.path().join("export.sql");
    let request = serde_json::from_value(json!({
        "exportId": suffix, "connectionId": "live", "database": source, "schema": "dbo",
        "filePath": file, "includeStructure": true, "includeData": true, "includeObjects": true,
        "dropTableIfExists": false, "failOnError": true, "batchSize": 100
    }))
    .unwrap();
    export_database_sql_core(&state, &request, |_| {}).await.unwrap();

    let request = serde_json::from_value(json!({
        "executionId": suffix, "connectionId": "live", "database": target, "filePath": file,
        "continueOnError": false
    }))
    .unwrap();
    dbx_core::sql_file_import::execute_sql_file_path(
        &state,
        &request,
        &file,
        Default::default(),
        std::time::Instant::now(),
        |progress| assert!(progress.error.is_none(), "{:?}", progress.error),
    )
    .await
    .unwrap();

    let rows = |results: Vec<dbx_core::db::QueryResult>| {
        results.into_iter().flat_map(|result| result.rows).collect::<Vec<_>>()
    };
    let expected = rows(run(source.clone(), CATALOG.to_string()).await);
    let restored = rows(run(target.clone(), CATALOG.to_string()).await);
    for database in [&source, &target] {
        run(
            "master".into(),
            format!("ALTER DATABASE {database} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE {database};"),
        )
        .await;
    }
    assert_eq!(restored, expected);
}
