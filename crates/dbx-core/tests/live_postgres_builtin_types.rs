//! Ranges, shapes and the other PostgreSQL types that `chrono` and `serde` can't read.
//!
//! Requires DBX_LIVE_POSTGRES_HOST/PORT/USER/PASSWORD pointing at a PostgreSQL 14+ server where databases can be
//! created, with the locale DBX_LIVE_POSTGRES_MONEY_LOCALE installed (`de_DE.utf8` by default).
use std::sync::Arc;
use std::time::Duration;

use dbx_core::connection::AppState;
use dbx_core::database_export::export_database_sql_core;
use dbx_core::db::postgres;
use dbx_core::query::execute_sql_statement;
use dbx_core::query_result_export::export_query_result_core;
use dbx_core::transfer::{get_db_type, transfer_table, TransferRequest};
use serde_json::{json, Value};

const SCALARS: &[&str] = &[
    "'[1,10)'::int4range",
    "'(,5)'::int4range",
    "'empty'::int8range",
    "'[1.5,2.50]'::numrange",
    "'[2024-01-01,infinity)'::daterange",
    "'[2024-01-01 00:00,)'::tsrange",
    "'[0044-03-15 12:00:00.25 BC,294276-12-31 23:59:59.999999]'::tsrange",
    "'[-infinity,infinity]'::tsrange",
    "'[2024-01-01 00:00+00,2024-02-29 23:59:59.5+00)'::tstzrange",
    "'{[1,3),[5,7)}'::int4multirange",
    "'{}'::nummultirange",
    "'{[2024-01-01 00:00+00,2024-02-01 00:00+00)}'::tstzmultirange",
    "'((0,0),(1.5,-1))'::box",
    "'{1,2,3}'::line",
    "'[(0,0),(1,1)]'::lseg",
    "'[(0,0),(1,1)]'::path",
    "'((0,0),(1,1))'::path",
    "'((0,0),(1,1),(1,0))'::polygon",
    "'<(0,0),2>'::circle",
    "'16/B374D848'::pg_lsn",
    "'18446744073709551615'::xid8",
    "'$.a[*] ? (@.b == \"x\")'::jsonpath",
    "'10:20:10,14,15'::pg_snapshot",
    "'10:20:'::txid_snapshot",
    "''::tsquery",
    "'a & b | !c'::tsquery",
    "'(a | b) & !(c <-> d)'::tsquery",
    "'a <-> (b <2> c)'::tsquery",
    "'(a <-> b) <-> c'::tsquery",
    "'super:*AB & ''it''''s \\\\ x'':D'::tsquery",
];

const ARRAYS: &[&str] = &[
    "ARRAY['[1,10)'::int4range, NULL]",
    "ARRAY['[2024-01-01,2024-02-01)'::daterange]",
    "ARRAY['[2024-01-01 00:00,2024-02-01 00:00)'::tsrange]",
    "ARRAY['{[1,3),[5,7)}'::int4multirange]",
    "ARRAY['\\x00ff'::bytea, ''::bytea]",
    "ARRAY['(1,2)'::point]",
    "ARRAY['((1,1),(0,0))'::box]",
    "ARRAY['a:1 b'::tsvector]",
    "ARRAY['a & b'::tsquery]",
    "ARRAY['16/B374D848'::pg_lsn]",
];

fn config(id: &str, database: &str) -> dbx_core::models::connection::ConnectionConfig {
    let env = |name: &str, default: &str| std::env::var(name).unwrap_or_else(|_| default.to_string());
    serde_json::from_value(json!({
        "id": id, "name": id, "db_type": "postgres",
        "host": env("DBX_LIVE_POSTGRES_HOST", "127.0.0.1"),
        "port": env("DBX_LIVE_POSTGRES_PORT", "5432").parse::<u16>().unwrap(),
        "username": env("DBX_LIVE_POSTGRES_USER", "postgres"),
        "password": env("DBX_LIVE_POSTGRES_PASSWORD", ""),
        "database": database, "ssl": false, "connect_timeout_secs": 10,
        "query_timeout_secs": 30, "idle_timeout_secs": 60, "keepalive_interval_secs": 0
    }))
    .unwrap()
}

#[tokio::test]
#[ignore = "requires a PostgreSQL 14+ server"]
async fn postgres_builtin_types_read_as_postgres_prints_them() {
    let config = config("types", "postgres");
    let url = format!("postgresql://{}:{}@{}:{}/postgres", config.username, config.password, config.host, config.port);
    let pool = postgres::connect(&url, Duration::from_secs(5)).await.expect("connect postgres");

    // The other columns keep the types that they have without the range.
    let sql = "SELECT 42 AS id, ARRAY[1,2] AS nums, '[1,10)'::int4range AS span";
    let result = postgres::execute_query(&pool, sql).await.unwrap();
    assert_eq!(result.rows[0], [json!(42), json!([1, 2]), json!("[1,10)")]);

    for literal in SCALARS {
        let sql = format!("SELECT {literal}, ({literal})::text, 42");
        let result = postgres::execute_query(&pool, &sql).await.unwrap_or_else(|error| panic!("{literal}: {error}"));
        assert_eq!(result.rows[0][0], result.rows[0][1], "{literal}");
        assert_eq!(result.rows[0][2], json!(42), "{literal}");
    }
    // A chain that is long enough to overflow the stack of a recursive reader.
    let chain = vec!["word"; 5000].join(" & ");
    let sql = format!("SELECT q, q::text FROM to_tsquery('simple', '{chain}') q");
    let result = postgres::execute_query(&pool, &sql).await.unwrap();
    assert_eq!(result.rows[0][0], result.rows[0][1]);

    for literal in ARRAYS {
        let sql = format!("SELECT {literal}, array_to_json(({literal})::text[])::text, 42");
        let result = postgres::execute_query(&pool, &sql).await.unwrap_or_else(|error| panic!("{literal}: {error}"));
        let expected: Value = serde_json::from_str(result.rows[0][1].as_str().unwrap()).unwrap();
        assert_eq!(result.rows[0][0], expected, "{literal}");
        assert_eq!(result.rows[0][2], json!(42), "{literal}");
    }
}

#[tokio::test]
#[ignore = "requires a PostgreSQL 14+ server with the money locale"]
async fn postgres_builtin_types_survive_json_export_and_sql_restore_in_another_locale() {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let (source, target) = (format!("dbx_types_src_{}", &suffix[..8]), format!("dbx_types_dst_{}", &suffix[..8]));
    let locale = std::env::var("DBX_LIVE_POSTGRES_MONEY_LOCALE").unwrap_or_else(|_| "de_DE.utf8".to_string());
    let dir = std::env::temp_dir().join(format!("dbx-postgres-types-{suffix}"));
    std::fs::create_dir_all(&dir).unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
    let state = Arc::new(AppState::new(storage));
    for name in ["postgres", &source, &target] {
        state.configs.write().await.insert(name.to_string(), config(name, name));
    }
    let run = |database: String, sql: String| {
        let state = state.clone();
        async move {
            execute_sql_statement(&state, &database, &database, &sql, None, None)
                .await
                .unwrap_or_else(|error| panic!("{sql}: {error}"))
        }
    };
    for (database, money) in [(&source, "C"), (&target, locale.as_str())] {
        run("postgres".into(), format!("CREATE DATABASE {database}")).await;
        run("postgres".into(), format!("ALTER DATABASE {database} SET lc_monetary = '{money}'")).await;
    }

    let literals = [SCALARS, ARRAYS].concat();
    let columns = literals.iter().enumerate().map(|(i, literal)| format!("{literal} AS c{i}")).collect::<Vec<_>>();
    run(
        source.clone(),
        format!(
            "CREATE TABLE public.items AS SELECT 42 AS id, ARRAY[1,2] AS nums, \
             1234.50::numeric::money AS price, ARRAY[1234.50, -0.05, NULL]::numeric[]::money[] AS prices, \
             '{{{{1234.50}},{{NULL}}}}'::numeric[]::money[] AS price_grid, {}",
            columns.join(", ")
        ),
    )
    .await;
    run(source.clone(), "ALTER TABLE public.items ADD PRIMARY KEY (id)".into()).await;
    run(source.clone(), "INSERT INTO public.items (id) VALUES (43)".into()).await;

    let json_path = dir.join("result.json");
    let sql = "SELECT id, nums, price, prices, c0 FROM public.items ORDER BY id";
    let request = serde_json::from_value(json!({
        "exportId": "json", "connectionId": source, "database": source, "sql": sql, "queryBaseSql": sql,
        "databaseType": "postgres", "filePath": json_path, "format": "json", "pageSize": 100
    }))
    .unwrap();
    export_query_result_core(&state, &request, None, |_| {}).await.expect("JSON export");
    let exported: Value = serde_json::from_str(&std::fs::read_to_string(&json_path).unwrap()).unwrap();

    let sql_path = dir.join("export.sql");
    let request = serde_json::from_value(json!({
        "exportId": "sql", "connectionId": source, "database": source, "schema": "public", "filePath": sql_path,
        "includeStructure": true, "includeData": true, "includeObjects": false, "failOnError": true, "batchSize": 100
    }))
    .unwrap();
    export_database_sql_core(&state, &request, |_| {}).await.expect("SQL export");
    let request = serde_json::from_value(json!({
        "executionId": "restore", "connectionId": target, "database": target, "schema": "public",
        "filePath": sql_path, "continueOnError": false
    }))
    .unwrap();
    let restored = dbx_core::sql_file_import::execute_sql_file_path(
        &state,
        &request,
        &sql_path,
        tokio_util::sync::CancellationToken::new(),
        std::time::Instant::now(),
        |_| {},
    )
    .await;

    let names = (0..literals.len()).map(|i| format!("c{i}::text")).collect::<Vec<_>>().join(", ");
    let sql = format!("SELECT id, nums, price::numeric, prices::numeric[], price_grid::numeric[], {names} FROM public.items ORDER BY id");
    let expected = run(source.clone(), sql.clone()).await.rows;
    let (mut actual, mut transferred, mut copied) = (Vec::new(), Ok(0), Vec::new());
    if restored.is_ok() {
        actual = run(target.clone(), sql.clone()).await.rows;
        run(target.clone(), "TRUNCATE public.items".into()).await;
        transferred = transfer(&state, &source, &target).await;
        copied = run(target.clone(), sql).await.rows;
    }
    let dump = std::fs::read_to_string(&sql_path).unwrap();
    for database in [&source, &target] {
        run("postgres".into(), format!("DROP DATABASE {database} WITH (FORCE)")).await;
    }
    let _ = std::fs::remove_dir_all(&dir);

    assert_eq!(
        exported[0],
        json!({"id": 42, "nums": [1, 2], "price": "1234.50", "prices": ["1234.50", "-0.05", null], "c0": "[1,10)"})
    );
    assert!(restored.is_ok(), "{restored:?}\n{dump}");
    assert_eq!(expected.len(), 2);
    assert_eq!(actual, expected, "{dump}");
    assert_eq!(transferred, Ok(2));
    assert_eq!(copied, expected, "transfer");
}

/// An upsert, because a plain copy streams the server's text without reading it.
async fn transfer(state: &Arc<AppState>, source: &str, target: &str) -> Result<u64, String> {
    let request: TransferRequest = serde_json::from_value(json!({
        "transferId": format!("{source}-transfer"), "tables": ["items"], "objects": [],
        "sourceConnectionId": source, "sourceDatabase": source, "sourceSchema": "public",
        "targetConnectionId": target, "targetDatabase": target, "targetSchema": "public",
        "createTable": false, "mode": "upsert", "batchSize": 100
    }))
    .unwrap();
    transfer_table(
        state,
        &request,
        "items",
        0,
        &get_db_type(state, source).await?,
        &get_db_type(state, target).await?,
        &state.get_or_create_pool(source, Some(source)).await?,
        &state.get_or_create_pool(target, Some(target)).await?,
        &Default::default(),
        &mut Vec::new(),
        None,
        |_| {},
    )
    .await
}
