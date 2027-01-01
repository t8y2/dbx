use std::time::Duration;

use dbx_core::connection::{AppState, PoolKind};
use dbx_core::db::turso_driver::TursoClient;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::table_import::{
    import_table_file_core, TableImportProgress, TableImportRequest, TableImportStatus, TableImportSummary,
};
use dbx_core::xlsx_export::{build_xlsx_workbook, XlsxWorksheetData};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

// 仅模拟 libSQL 的 HTTP 封装，写入语句交给独立 SQLite 校验，按实际落库值和请求次数验收。
async fn serve_pipeline(
    listener: TcpListener,
    db: rusqlite::Connection,
    expected_writes: usize,
    expected_column_reads: usize,
    lose_response_at: Option<usize>,
) -> (Vec<String>, TcpListener) {
    let mut writes = Vec::new();
    let mut column_reads = 0;
    loop {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut reader = BufReader::new(&mut socket);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("POST /v2/pipeline "));
        let mut length = None;
        loop {
            line.clear();
            assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
            if line.trim().is_empty() {
                break;
            }
            if let Some((name, value)) = line.split_once(':') {
                if name.eq_ignore_ascii_case("content-length") {
                    length = Some(value.trim().parse::<usize>().unwrap());
                }
            }
        }
        let mut body = vec![0; length.unwrap()];
        reader.read_exact(&mut body).await.unwrap();
        let request: Value = serde_json::from_slice(&body).unwrap();
        let statements = request["requests"].as_array().unwrap();
        assert_eq!(statements.len(), 1);
        let sql = statements[0]["stmt"]["sql"].as_str().unwrap();
        let result = if sql.starts_with("PRAGMA table_info") {
            assert!(sql.contains("items"));
            column_reads += 1;
            json!({"type":"ok","response":{"type":"execute","result":{
                "cols":[{"name":"name"},{"name":"type"}],
                "rows":[
                    [{"type":"text","value":"id"},{"type":"text","value":"INTEGER"}],
                    [{"type":"text","value":"label"},{"type":"text","value":"TEXT"}]
                ]
            }}})
        } else {
            assert!(sql.starts_with("INSERT INTO"));
            writes.push(sql.to_string());
            let result = db.execute(sql, []);
            if lose_response_at == Some(writes.len()) {
                assert!(result.is_ok());
                assert_eq!(column_reads, expected_column_reads);
                assert_eq!(writes.len(), expected_writes);
                socket.shutdown().await.unwrap();
                return (writes, listener);
            }
            match result {
                Ok(count) => json!({"type":"ok","response":{"type":"execute","result":{"affected_row_count":count}}}),
                Err(error) => json!({"type":"error","error":{"message":error.to_string()}}),
            }
        };
        let body = json!({"results":[result]}).to_string();
        let response = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        socket.write_all(response.as_bytes()).await.unwrap();
        if writes.len() == expected_writes {
            assert_eq!(column_reads, expected_column_reads);
            return (writes, listener);
        }
    }
}

async fn import(
    state: &AppState,
    path: &std::path::Path,
    rows: Vec<Vec<Value>>,
    skip_errors: bool,
) -> (Result<TableImportSummary, String>, TableImportProgress) {
    let sheet = XlsxWorksheetData::new(None, vec!["id".into(), "label".into()], rows);
    std::fs::write(path, build_xlsx_workbook(&sheet).unwrap()).unwrap();
    let request: TableImportRequest = serde_json::from_value(json!({
        "importId":"xlsx-test","connectionId":"test","database":"main","schema":"","table":"items",
        "filePath":path,"mode":"append","batchSize":2,"continueOnError":skip_errors,
        "mappings":[{"sourceColumn":"id","targetColumn":"id"},{"sourceColumn":"label","targetColumn":"label"}]
    }))
    .unwrap();
    let mut terminal = None;
    let summary = Box::pin(import_table_file_core(
        state,
        &request,
        &DatabaseType::Turso,
        "test",
        |_| Box::pin(async { false }),
        |progress| terminal = Some(progress),
    ))
    .await;
    let terminal = terminal.unwrap();
    if let Ok(summary) = &summary {
        assert_eq!(
            (terminal.total_rows, terminal.rows_imported, terminal.rows_failed),
            (summary.total_rows, summary.rows_imported, summary.rows_failed)
        );
    }
    (summary, terminal)
}

async fn turso_state(dir: &std::path::Path, listener: &TcpListener) -> AppState {
    let base = format!("http://{}", listener.local_addr().unwrap());
    let client = TursoClient::new(&base, "example", false, Duration::from_secs(3)).unwrap();
    let state = AppState::new(dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap());
    let config: ConnectionConfig = serde_json::from_value(json!({
        "id":"test","name":"Turso","db_type":"turso","host":base,"port":0,"username":"","password":"","database":"main"
    }))
    .unwrap();
    state.configs.write().await.insert(config.id.clone(), config);
    state
        .update_connection_pools(|pools| {
            pools.insert("test".to_string(), PoolKind::Turso(client));
        })
        .await;

    state
}

#[tokio::test]
async fn read_only_turso_rejects_import_writes_before_dispatch() {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let state = turso_state(dir.path(), &listener).await;
    state.configs.write().await.get_mut("test").unwrap().read_only = true;
    let error = Box::pin(dbx_core::transfer::execute_on_pool(&state, "test", "INSERT INTO items (id) VALUES (7)"))
        .await
        .unwrap_err();
    assert!(error.contains("Read-only"), "{error}");
    assert!(tokio::time::timeout(Duration::from_millis(50), listener.accept()).await.is_err());
}

#[test]
fn turso_xlsx_import_preserves_values_and_does_not_replay_failed_writes() {
    // 调试构建中的整条 Excel 导入链需要比默认测试线程更大的栈。
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(run_xlsx_import())
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn run_xlsx_import() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("items.xlsx");
    let target = dir.path().join("target.db");
    let db = rusqlite::Connection::open(&target).unwrap();
    db.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)", []).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let state = turso_state(dir.path(), &listener).await;
    let server = tokio::spawn(serve_pipeline(listener, db, 5, 2, None));

    let rows = vec![
        vec![json!(1), json!("O'Brien;甲")],
        vec![json!(2), json!("first\nsecond")],
        vec![json!(3), json!("tail")],
    ];
    let first = import(&state, &path, rows, false).await.0.unwrap();
    assert_eq!((first.total_rows, first.rows_imported, first.rows_failed), (3, 3, 0));

    let rows =
        vec![vec![json!(4), json!("before")], vec![json!(1), json!("duplicate")], vec![json!(5), json!("after")]];
    let second = import(&state, &path, rows, true).await.0.unwrap();
    assert_eq!((second.total_rows, second.rows_imported, second.rows_failed), (3, 2, 1));
    assert_eq!(second.failures[0].row, 2);
    assert!(second.failures[0].error.contains("UNIQUE"));
    let (writes, _) = tokio::time::timeout(Duration::from_secs(3), server).await.unwrap().unwrap();
    assert_eq!(writes.iter().filter(|sql| sql.contains("duplicate")).count(), 1);
    assert!(writes[0].contains("first") && writes[0].contains("O''Brien"));
    let db = rusqlite::Connection::open(&target).unwrap();
    let labels = db
        .prepare("SELECT label FROM items ORDER BY id")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(labels, ["O'Brien;甲", "first\nsecond", "tail", "before", "after"]);
}

#[test]
fn turso_xlsx_import_stops_when_a_committed_row_loses_its_response() {
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(run_xlsx_import_with_lost_response())
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn run_xlsx_import_with_lost_response() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("items.xlsx");
    let target = dir.path().join("target.db");
    let db = rusqlite::Connection::open(&target).unwrap();
    db.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)", []).unwrap();
    db.execute("INSERT INTO items VALUES (1, 'existing')", []).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let state = turso_state(dir.path(), &listener).await;
    let server = tokio::spawn(serve_pipeline(listener, db, 3, 1, Some(3)));

    let rows = vec![
        vec![json!(1), json!("duplicate")],
        vec![json!(2), json!("confirmed")],
        vec![json!(3), json!("committed without acknowledgement")],
        vec![json!(4), json!("not submitted")],
    ];
    let (result, terminal) = import(&state, &path, rows, true).await;
    let error = result.unwrap_err();
    assert!(error.contains("Turso write outcome is unknown for source row 3"), "{error}");
    assert!(error.contains("Check the target table before retrying"), "{error}");
    assert!(matches!(terminal.status, TableImportStatus::Error));
    assert!(!terminal.total_rows_exact);
    assert_eq!((terminal.rows_imported, terminal.rows_failed), (1, 1));
    assert_eq!(terminal.failures[0].row, 1);
    assert!(terminal.failures[0].error.contains("UNIQUE"));

    let (writes, listener) = tokio::time::timeout(Duration::from_secs(3), server).await.unwrap().unwrap();
    assert_eq!(writes.iter().filter(|sql| sql.contains("committed without acknowledgement")).count(), 1);
    assert!(tokio::time::timeout(Duration::from_millis(50), listener.accept()).await.is_err());
    let db = rusqlite::Connection::open(&target).unwrap();
    let ids = db
        .prepare("SELECT id FROM items ORDER BY id")
        .unwrap()
        .query_map([], |row| row.get::<_, i64>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(ids, [1, 2, 3]);
}
