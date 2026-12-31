//! Live regression coverage for the MySQL object-browser row counts: MySQL 8
//! caches `information_schema.TABLES` statistics per session for
//! `information_schema_stats_expiry` seconds (86400 by default), so a table
//! that was read while still empty kept reporting `TABLE_ROWS = 0` long after
//! rows were inserted, and the sidebar/对象浏览器 showed the stale count
//! (#9736). The statistics path must clear that cache before reading.

use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::execute_sql_statement;

fn live_mysql_config(connection_id: &str, database: &str) -> ConnectionConfig {
    let host = std::env::var("DBX_LIVE_MYSQL_HOST").expect("DBX_LIVE_MYSQL_HOST");
    let port: u16 =
        std::env::var("DBX_LIVE_MYSQL_PORT").expect("DBX_LIVE_MYSQL_PORT").parse().expect("valid DBX_LIVE_MYSQL_PORT");
    let username = std::env::var("DBX_LIVE_MYSQL_USER").expect("DBX_LIVE_MYSQL_USER");
    let password = std::env::var("DBX_LIVE_MYSQL_PASSWORD").expect("DBX_LIVE_MYSQL_PASSWORD");

    serde_json::from_value::<ConnectionConfig>(serde_json::json!({
        "id": connection_id,
        "name": connection_id,
        "db_type": DatabaseType::Mysql,
        "host": host,
        "port": port,
        "username": username,
        "password": password,
        "database": database,
        "connect_timeout_secs": 15,
        "query_timeout_secs": 30,
        "idle_timeout_secs": 60,
        "keepalive_interval_secs": 0
    }))
    .expect("live MySQL config should deserialize")
}

async fn estimated_rows_for(state: &AppState, connection_id: &str, database: &str, table: &str) -> Option<i64> {
    let statistics = dbx_core::schema::list_object_statistics_core(state, connection_id, database, "")
        .await
        .expect("object statistics for a live MySQL schema");
    statistics.iter().find(|entry| entry.name == table).and_then(|entry| entry.estimated_rows)
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_MYSQL_HOST/PORT/USER/PASSWORD/DATABASE pointing at MySQL 8"]
async fn live_mysql_browser_reuses_the_connection_pool_across_databases() {
    use dbx_core::schema::{
        get_columns_core, get_table_comment_core, list_completion_objects_core, list_databases_core,
        list_foreign_keys_core, list_indexes_core, list_object_statistics_core, list_objects_core_with_loading_options,
        list_partitions_core, list_tables_core, list_triggers_core,
    };
    use std::collections::BTreeSet;

    let database = std::env::var("DBX_LIVE_MYSQL_DATABASE").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    let id = "browser";
    state.configs.write().await.insert(id.into(), live_mysql_config(id, &database));
    list_databases_core(&state, id).await.unwrap();

    let types = &["TABLE".into(), "VIEW".into()][..];
    let options = Default::default();
    for db in [database.as_str(), "information_schema"] {
        let tables = list_tables_core(&state, id, db, "", None, None, None, Some(types), None).await.unwrap();
        let names = tables.iter().map(|table| &table.name).collect::<BTreeSet<_>>();
        if db == "information_schema" {
            assert!(names.iter().any(|name| name.eq_ignore_ascii_case("TABLES")));
        }
        for lightweight in [None, Some(true), Some(false)] {
            let objects = list_objects_core_with_loading_options(
                &state,
                id,
                db,
                "",
                None,
                None,
                None,
                Some(types),
                None,
                &options,
                lightweight,
            )
            .await
            .unwrap();
            assert_eq!(objects.iter().map(|object| &object.name).collect::<BTreeSet<_>>(), names);
            assert!(objects.iter().all(|object| object.schema.as_deref() == Some(db)));
        }
        let statistics = list_object_statistics_core(&state, id, db, "").await.unwrap();
        assert!(statistics.iter().all(|entry| entry.schema.as_deref() == Some(db) && names.contains(&entry.name)));
        list_completion_objects_core(&state, id, db, "").await.unwrap();
        if db == "information_schema" {
            let table = "TABLES";
            assert!(statistics.iter().any(|entry| entry.name.eq_ignore_ascii_case(table)));
            let columns = get_columns_core(&state, id, db, "", table).await.unwrap();
            assert!(columns.iter().any(|column| column.name.eq_ignore_ascii_case("TABLE_SCHEMA")));
            list_indexes_core(&state, id, db, "", table).await.unwrap();
            list_foreign_keys_core(&state, id, db, "", table).await.unwrap();
            list_triggers_core(&state, id, db, "", table).await.unwrap();
            list_partitions_core(&state, id, db, "", table).await.unwrap();
            get_table_comment_core(&state, id, db, "", table).await.unwrap();
        }
        let pools = state.connection_pools_snapshot().await;
        assert_eq!(pools.len(), 1, "unexpected pools: {:?}", pools.keys());
        assert!(pools.contains_key(id));
    }
    state.remove_connection_pools(id).await;
}

#[tokio::test]
#[ignore = "需要 DBX_LIVE_MYSQL_HOST/PORT/USER/PASSWORD/DATABASE 指向可读取的 MySQL 8 测试库"]
async fn live_mysql_browser_selects_the_database_for_mysql_ads_metadata() {
    use dbx_core::connection::PoolKind;
    use dbx_core::models::connection::DatabaseConnectionInfo;
    use dbx_core::schema::{
        list_database_metadata_core, list_database_storage_core, list_databases_core,
        list_objects_core_with_loading_options,
    };
    use mysql_async::prelude::Queryable;

    let database = std::env::var("DBX_LIVE_MYSQL_DATABASE").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    let id = "ads-browser";
    let mut config = live_mysql_config(id, &database);
    config.read_only = true;
    config.database_info =
        Some(DatabaseConnectionInfo { product_version: Some("5.1.31-mysql-ads".into()), ..Default::default() });
    state.configs.write().await.insert(id.into(), config);
    list_databases_core(&state, id).await.unwrap();

    let types = ["TABLE".to_string()];
    list_objects_core_with_loading_options(
        &state,
        id,
        &database,
        "",
        None,
        None,
        None,
        Some(&types),
        None,
        &Default::default(),
        Some(true),
    )
    .await
    .unwrap();

    let metadata = list_database_metadata_core(&state, id).await.unwrap();
    let named = metadata.iter().find(|db| db.name == database).unwrap();
    assert!(named.default_charset.is_none());
    let sizes = list_database_storage_core(&state, id, std::slice::from_ref(&database)).await.unwrap();
    assert_eq!(sizes[0].name, database);
    let pools = state.connection_pools_snapshot().await;
    assert!(pools.contains_key(id));
    let Some(PoolKind::Mysql(pool, _)) = pools.get(&format!("{id}:{database}")) else {
        panic!("mysql-ads 的表列表需要使用目标库连接");
    };
    let mut conn = pool.get_conn().await.unwrap();
    let current: Option<String> = conn.query_first("SELECT DATABASE()").await.unwrap().unwrap();
    assert_eq!(current.as_deref(), Some(database.as_str()));
    drop(conn);
    state.remove_connection_pools(id).await;
}

#[tokio::test]
#[ignore = "requires a MySQL ADMIN-only default connection and DBX_LIVE_MYSQL_DATABASE with a nonempty orders table"]
async fn live_mysql_browser_remembers_an_admin_only_pool_without_a_version() {
    use dbx_core::query::{execute_multi_core_with_options, QueryExecutionOptions};
    use dbx_core::schema::{get_columns_core, list_databases_core, list_tables_core, metadata_batch};

    let database = std::env::var("DBX_LIVE_MYSQL_DATABASE").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    let id = "admin-only";
    let mut config = live_mysql_config(id, "");
    config.database = None;
    config.database_info = None;
    config.read_only = true;
    state.configs.write().await.insert(id.into(), config);

    let databases = Box::pin(list_databases_core(&state, id)).await.unwrap();
    assert!(databases.iter().any(|db| db.name == database));
    let tables = Box::pin(list_tables_core(&state, id, &database, "", None, None, None, None, None)).await.unwrap();
    assert!(tables.iter().any(|table| table.name == "orders"));
    let columns = Box::pin(get_columns_core(&state, id, &database, "", "orders")).await.unwrap();
    assert!(columns.iter().any(|column| column.name == "id"));

    let prefetch = || {
        metadata_batch::load(
            &state,
            metadata_batch::Request {
                connection_id: id.into(),
                database: database.clone(),
                tables: vec![metadata_batch::Table { schema: database.clone(), name: "orders".into() }],
                columns_and_indexes_only: true,
            },
        )
    };
    let metadata = Box::pin(prefetch()).await.unwrap();
    assert!(metadata[0].columns.iter().any(|column| column.name == "id"));
    assert!(!metadata[0].indexes.is_empty());

    // 从已保存的表标签恢复时，预取可能是新连接收到的第一个元数据请求。
    state.remove_connection_pools(id).await;
    let first = Box::pin(prefetch()).await.unwrap();
    assert!(first[0].columns.iter().any(|column| column.name == "id"));
    assert!(!first[0].indexes.is_empty());

    let page = Box::pin(execute_multi_core_with_options(
        &state,
        id,
        &database,
        "SELECT * FROM `orders` LIMIT 1",
        None,
        None,
        QueryExecutionOptions { max_result_bytes: Some(1024 * 1024), ..Default::default() },
    ))
    .await
    .unwrap();
    assert_eq!(page[0].rows.len(), 1);
    assert_eq!(page[0].columns[0], "id");
    assert!(state.configs.read().await[id].database_info.is_none());
    assert!(state.connection_pools_snapshot().await.contains_key(&format!("{id}:{database}")));
    state.remove_connection_pools(id).await;
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_MYSQL_HOST/PORT/USER/PASSWORD/DATABASE pointing at a writable MySQL 8 server"]
async fn live_mysql_object_statistics_refresh_after_writes() {
    let database = std::env::var("DBX_LIVE_MYSQL_DATABASE").expect("DBX_LIVE_MYSQL_DATABASE");
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let connection_id = format!("live-mysql-object-statistics-{suffix}");
    let table = format!("dbx_stats_fresh_{}", &suffix[..12]);
    let dir = std::env::temp_dir().join(format!("dbx-live-mysql-object-statistics-{suffix}"));
    std::fs::create_dir_all(&dir).unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    state.configs.write().await.insert(connection_id.clone(), live_mysql_config(&connection_id, &database));

    execute_sql_statement(&state, &connection_id, &database, &format!("DROP TABLE IF EXISTS `{table}`"), None, None)
        .await
        .expect("clean the live statistics fixture table");
    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("CREATE TABLE `{table}` (id INT PRIMARY KEY AUTO_INCREMENT, label VARCHAR(32) NOT NULL)"),
        None,
        None,
    )
    .await
    .expect("create the live statistics fixture table");

    // The desktop app reads the table list statistics right after opening a
    // database, which is what fills MySQL's session-scoped statistics cache.
    assert_eq!(
        estimated_rows_for(&state, &connection_id, &database, &table).await,
        Some(0),
        "an empty table reports zero rows before the writes"
    );

    let values = (1..=7).map(|id| format!("({id}, 'row-{id}')")).collect::<Vec<_>>().join(", ");
    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("INSERT INTO `{table}` (id, label) VALUES {values}"),
        None,
        None,
    )
    .await
    .expect("insert the live statistics rows");

    let refreshed = estimated_rows_for(&state, &connection_id, &database, &table).await;
    let cleanup = execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("DROP TABLE IF EXISTS `{table}`"),
        None,
        None,
    )
    .await;

    assert_eq!(refreshed, Some(7), "the cached row count must be refreshed after the inserts");
    cleanup.expect("drop the live statistics fixture table");
}

/// The object list keeps MySQL identifiers verbatim (a leading space is legal
/// inside backticks). Statistics must use the exact same key or the browser
/// loses the row count, engine, charset and collation for the table (#14905).
#[tokio::test]
#[ignore = "requires DBX_LIVE_MYSQL_HOST/PORT/USER/PASSWORD/DATABASE pointing at a writable MySQL 8 server"]
async fn live_mysql_object_statistics_match_space_padded_object_list() {
    let database = std::env::var("DBX_LIVE_MYSQL_DATABASE").expect("DBX_LIVE_MYSQL_DATABASE");
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let connection_id = format!("live-mysql-object-statistics-padded-{suffix}");
    // MySQL forbids a trailing space in a table name, but a leading space is
    // significant inside backticks and is enough to catch key normalization.
    let table = format!(" dbx_stats_padded_{}", &suffix[..12]);
    let dir = std::env::temp_dir().join(format!("dbx-live-mysql-object-statistics-padded-{suffix}"));
    std::fs::create_dir_all(&dir).unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    state.configs.write().await.insert(connection_id.clone(), live_mysql_config(&connection_id, &database));

    execute_sql_statement(&state, &connection_id, &database, &format!("DROP TABLE IF EXISTS `{table}`"), None, None)
        .await
        .expect("clean the live padded statistics fixture table");
    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("CREATE TABLE `{table}` (id INT PRIMARY KEY AUTO_INCREMENT, label VARCHAR(32) NOT NULL)"),
        None,
        None,
    )
    .await
    .expect("create the live padded statistics fixture table");
    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("INSERT INTO `{table}` (id, label) VALUES (1, 'row-1')"),
        None,
        None,
    )
    .await
    .expect("insert the live padded statistics fixture row");

    let object_types = vec!["TABLE".to_string()];
    let objects = dbx_core::schema::list_objects_core(
        &state,
        &connection_id,
        &database,
        "",
        None,
        None,
        None,
        Some(&object_types),
        None,
    )
    .await
    .expect("object list for a live MySQL schema");
    let object_names = objects.iter().map(|object| object.name.clone()).collect::<Vec<_>>();
    let statistics = dbx_core::schema::list_object_statistics_core(&state, &connection_id, &database, "")
        .await
        .expect("object statistics for a live MySQL schema");
    let matching_statistics = statistics
        .iter()
        .find(|entry| entry.name == table)
        .map(|entry| (entry.schema.clone(), entry.estimated_rows, entry.engine.clone(), entry.collation.clone()));
    let cleanup = execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("DROP TABLE IF EXISTS `{table}`"),
        None,
        None,
    )
    .await;

    assert!(object_names.contains(&table), "the object list must keep the exact MySQL table identifier");
    let (schema, estimated_rows, engine, collation) =
        matching_statistics.expect("statistics must use the exact object-list table name");
    assert_eq!(schema.as_deref(), Some(database.as_str()));
    assert_eq!(estimated_rows, Some(1));
    assert!(engine.is_some_and(|value| !value.trim().is_empty()), "engine must be reported for the matched table");
    assert!(
        collation.is_some_and(|value| !value.trim().is_empty()),
        "collation must be reported for the matched table"
    );
    cleanup.expect("drop the live padded statistics fixture table");
}

/// ` orders` and `orders` are two different tables. DDL generated from a row must
/// address only the row the user picked, and the refreshed list must keep showing
/// both rows with their own metadata (#14905 review).
#[tokio::test]
#[ignore = "requires DBX_LIVE_MYSQL_HOST/PORT/USER/PASSWORD/DATABASE pointing at a writable MySQL 8 server"]
async fn live_mysql_ddl_targets_only_the_selected_space_padded_table() {
    let database = std::env::var("DBX_LIVE_MYSQL_DATABASE").expect("DBX_LIVE_MYSQL_DATABASE");
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let connection_id = format!("live-mysql-padded-ddl-{suffix}");
    let plain_table = format!("dbx_pad_{}", &suffix[..12]);
    // MySQL forbids a trailing space in a table name; a leading space is
    // significant inside backticks and is the shape reported in #14905.
    let padded_table = format!(" {plain_table}");
    let dir = std::env::temp_dir().join(format!("dbx-live-mysql-padded-ddl-{suffix}"));
    std::fs::create_dir_all(&dir).unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    state.configs.write().await.insert(connection_id.clone(), live_mysql_config(&connection_id, &database));

    for table in [&padded_table, &plain_table] {
        execute_sql_statement(
            &state,
            &connection_id,
            &database,
            &format!("DROP TABLE IF EXISTS `{table}`"),
            None,
            None,
        )
        .await
        .expect("clean the live padded DDL fixture tables");
        execute_sql_statement(
            &state,
            &connection_id,
            &database,
            &format!(
                "CREATE TABLE `{table}` (id INT PRIMARY KEY AUTO_INCREMENT, label VARCHAR(32) NOT NULL) ENGINE=InnoDB"
            ),
            None,
            None,
        )
        .await
        .expect("create the live padded DDL fixture tables");
    }

    let objects = dbx_core::schema::list_objects_core(
        &state,
        &connection_id,
        &database,
        "",
        None,
        None,
        None,
        Some(&["TABLE".to_string()]),
        None,
    )
    .await
    .expect("object list for a live MySQL schema");
    let object_names = objects.iter().map(|object| object.name.clone()).collect::<Vec<_>>();

    // Exactly what the desktop does when the user changes the engine of the
    // padded row: one statement, addressed by the row's exact identifier.
    let alter = execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("ALTER TABLE `{database}`.`{padded_table}` ENGINE = MyISAM"),
        None,
        None,
    )
    .await;

    let statistics = dbx_core::schema::list_object_statistics_core(&state, &connection_id, &database, "")
        .await
        .expect("object statistics for a live MySQL schema");
    let engine_of =
        |name: &str| statistics.iter().find(|entry| entry.name == name).and_then(|entry| entry.engine.clone());
    let padded_engine = engine_of(&padded_table);
    let plain_engine = engine_of(&plain_table);

    let mut cleanup_failures = Vec::new();
    for table in [&padded_table, &plain_table] {
        if let Err(error) = execute_sql_statement(
            &state,
            &connection_id,
            &database,
            &format!("DROP TABLE IF EXISTS `{table}`"),
            None,
            None,
        )
        .await
        {
            cleanup_failures.push(format!("{table}: {error}"));
        }
    }

    assert!(object_names.contains(&padded_table), "the object list must keep the leading space of the padded table");
    assert!(object_names.contains(&plain_table), "the trimmed table must stay in the object list");
    alter.expect("altering the padded table engine must succeed on its exact identifier");
    assert_eq!(padded_engine.as_deref(), Some("MyISAM"), "the selected table must be the one whose engine changed");
    assert_eq!(plain_engine.as_deref(), Some("InnoDB"), "the neighbouring table must keep its engine");
    assert!(cleanup_failures.is_empty(), "cleanup must drop both fixture tables: {cleanup_failures:?}");
}
