use super::{
    list_database_metadata_core, list_database_storage_core, list_databases_core, list_schemas_core,
    postgres_database_alias_mode,
};
use crate::connection::AppState;
use crate::db::postgres::PostgresDatabaseAliasMode;
use crate::models::connection::{ConnectionConfig, DatabaseType};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn pg_frame(tag: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + 4 + payload.len());
    out.push(tag);
    out.extend_from_slice(&(u32::try_from(payload.len() + 4).unwrap()).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

fn pg_error_frame(severity: &str, sqlstate: &str, message: &str) -> Vec<u8> {
    let mut payload = Vec::new();
    payload.push(b'S');
    payload.extend_from_slice(severity.as_bytes());
    payload.push(0);
    payload.push(b'V');
    payload.extend_from_slice(severity.as_bytes());
    payload.push(0);
    payload.push(b'C');
    payload.extend_from_slice(sqlstate.as_bytes());
    payload.push(0);
    payload.push(b'M');
    payload.extend_from_slice(message.as_bytes());
    payload.push(0);
    payload.push(0);
    pg_frame(b'E', &payload)
}

fn pg_ready_for_query() -> Vec<u8> {
    vec![b'Z', 0, 0, 0, 5, b'I']
}

fn read_cstr<'a>(buf: &'a [u8], pos: &mut usize) -> &'a str {
    let start = *pos;
    let rel_end = buf[start..].iter().position(|b| *b == 0).unwrap_or(buf.len() - start);
    *pos = (start + rel_end + 1).min(buf.len());
    std::str::from_utf8(&buf[start..start + rel_end]).unwrap_or("")
}

fn parse_startup_database(startup_body: &[u8]) -> Option<String> {
    let mut pos = 0usize;
    while pos < startup_body.len() {
        let key = read_cstr(startup_body, &mut pos);
        if key.is_empty() {
            break;
        }
        let value = read_cstr(startup_body, &mut pos);
        if key == "database" {
            return Some(value.to_string());
        }
    }
    None
}

enum Cell {
    Null,
    Text(&'static str),
    Int8(i64),
}

struct QueryReply {
    param_oids: Vec<u32>,
    columns: Vec<(&'static str, u32)>,
    rows: Vec<Vec<Cell>>,
}

fn mock_pgbouncer_reply(sql: &str) -> Result<QueryReply, (&'static str, String)> {
    if sql.contains("pg_backend_pid()") {
        return Ok(QueryReply {
            param_oids: vec![],
            columns: vec![("pid", 25), ("addr", 25), ("port", 25)],
            rows: vec![vec![Cell::Text("1001"), Cell::Text("127.0.0.1"), Cell::Text("6432")]],
        });
    }
    if sql.contains("FROM pg_database") && sql.contains("pg_encoding_to_char") && sql.contains("current_database()") {
        return Ok(QueryReply {
            param_oids: vec![],
            columns: vec![
                ("datname", 19),
                ("size_bytes", 20),
                ("comment", 25),
                ("default_charset", 25),
                ("current_database", 19),
            ],
            rows: vec![
                vec![Cell::Text("postgres"), Cell::Int8(1024), Cell::Null, Cell::Text("UTF8"), Cell::Text("prod_2026")],
                vec![
                    Cell::Text("prod_2026"),
                    Cell::Int8(4096),
                    Cell::Text("Production 2026"),
                    Cell::Text("UTF8"),
                    Cell::Text("prod_2026"),
                ],
            ],
        });
    }
    if sql.contains("FROM pg_database") && sql.contains("ANY($1::text[])") && sql.contains("current_database()") {
        return Ok(QueryReply {
            param_oids: vec![1009],
            columns: vec![("datname", 19), ("size_bytes", 20), ("current_database", 19)],
            rows: vec![vec![Cell::Text("prod_2026"), Cell::Int8(4096), Cell::Text("prod_2026")]],
        });
    }
    if sql.contains("FROM pg_database") && sql.contains("current_database()") {
        return Ok(QueryReply {
            param_oids: vec![],
            columns: vec![("datname", 19), ("current_database", 19)],
            rows: vec![
                vec![Cell::Text("postgres"), Cell::Text("prod_2026")],
                vec![Cell::Text("prod_2026"), Cell::Text("prod_2026")],
                vec![Cell::Text("template1"), Cell::Text("prod_2026")],
            ],
        });
    }
    if sql.contains("FROM pg_catalog.pg_namespace") {
        return Ok(QueryReply {
            param_oids: vec![],
            columns: vec![("schema_name", 19), ("schema_comment", 25)],
            rows: vec![vec![Cell::Text("public"), Cell::Null]],
        });
    }
    Err(("42601", format!("unexpected PgBouncer test SQL: {sql}")))
}

fn encode_param_desc(param_oids: &[u32]) -> Vec<u8> {
    let mut payload = Vec::with_capacity(2 + param_oids.len() * 4);
    payload.extend_from_slice(&(u16::try_from(param_oids.len()).unwrap()).to_be_bytes());
    for oid in param_oids {
        payload.extend_from_slice(&oid.to_be_bytes());
    }
    pg_frame(b't', &payload)
}

fn encode_row_desc(columns: &[(&'static str, u32)]) -> Vec<u8> {
    let mut payload = Vec::new();
    payload.extend_from_slice(&(u16::try_from(columns.len()).unwrap()).to_be_bytes());
    for (name, oid) in columns {
        payload.extend_from_slice(name.as_bytes());
        payload.push(0);
        payload.extend_from_slice(&0_u32.to_be_bytes());
        payload.extend_from_slice(&0_i16.to_be_bytes());
        payload.extend_from_slice(&oid.to_be_bytes());
        let type_len: i16 = if *oid == 20 { 8 } else { -1 };
        payload.extend_from_slice(&type_len.to_be_bytes());
        payload.extend_from_slice(&(-1_i32).to_be_bytes());
        payload.extend_from_slice(&0_i16.to_be_bytes());
    }
    pg_frame(b'T', &payload)
}

fn encode_data_row(row: &[Cell], result_formats: &[i16]) -> Vec<u8> {
    let mut payload = Vec::new();
    payload.extend_from_slice(&(u16::try_from(row.len()).unwrap()).to_be_bytes());
    for (idx, cell) in row.iter().enumerate() {
        let format = match result_formats.len() {
            0 => 0,
            1 => result_formats[0],
            _ => *result_formats.get(idx).unwrap_or(&0),
        };
        match cell {
            Cell::Null => payload.extend_from_slice(&(-1_i32).to_be_bytes()),
            Cell::Text(text) => {
                let bytes = text.as_bytes();
                payload.extend_from_slice(&(i32::try_from(bytes.len()).unwrap()).to_be_bytes());
                payload.extend_from_slice(bytes);
            }
            Cell::Int8(value) => {
                if format == 1 {
                    let bytes = value.to_be_bytes();
                    payload.extend_from_slice(&(bytes.len() as i32).to_be_bytes());
                    payload.extend_from_slice(&bytes);
                } else {
                    let text = value.to_string();
                    let bytes = text.as_bytes();
                    payload.extend_from_slice(&(i32::try_from(bytes.len()).unwrap()).to_be_bytes());
                    payload.extend_from_slice(bytes);
                }
            }
        }
    }
    pg_frame(b'D', &payload)
}

async fn handle_mock_pgbouncer_client(mut socket: TcpStream, seen_databases: Arc<Mutex<Vec<String>>>) {
    let startup_body = loop {
        let Ok(len) = socket.read_u32().await else { return };
        if len < 8 {
            return;
        }
        let Ok(code) = socket.read_u32().await else { return };
        if len == 8 && code == 80_877_103 {
            if socket.write_all(b"N").await.is_err() {
                return;
            }
            continue;
        }
        let mut body = vec![0_u8; len as usize - 8];
        if socket.read_exact(&mut body).await.is_err() {
            return;
        }
        break body;
    };

    let startup_db = parse_startup_database(&startup_body).unwrap_or_default();
    seen_databases.lock().unwrap().push(startup_db.clone());
    if startup_db != "current" {
        let _ = socket.write_all(&pg_error_frame("FATAL", "08P01", &format!("no such database: {startup_db}"))).await;
        return;
    }

    let mut greeting = Vec::new();
    greeting.extend_from_slice(&[b'R', 0, 0, 0, 8, 0, 0, 0, 0]);
    greeting.extend_from_slice(&[b'K', 0, 0, 0, 12, 0, 0, 0, 1, 0, 0, 0, 2]);
    greeting.extend_from_slice(&pg_ready_for_query());
    if socket.write_all(&greeting).await.is_err() {
        return;
    }

    let mut statements: HashMap<String, String> = HashMap::new();
    let mut portals: HashMap<String, (String, Vec<i16>)> = HashMap::new();
    let mut errored_until_sync = false;

    while let Ok(tag) = socket.read_u8().await {
        let Ok(len) = socket.read_u32().await else { break };
        if len < 4 {
            break;
        }
        let mut payload = vec![0_u8; len as usize - 4];
        if socket.read_exact(&mut payload).await.is_err() {
            break;
        }
        if tag == b'X' {
            break;
        }
        if tag == b'S' {
            errored_until_sync = false;
            if socket.write_all(&pg_ready_for_query()).await.is_err() {
                break;
            }
            continue;
        }
        if errored_until_sync {
            continue;
        }

        match tag {
            b'P' => {
                let mut pos = 0usize;
                let stmt_name = read_cstr(&payload, &mut pos).to_string();
                let sql = read_cstr(&payload, &mut pos).to_string();
                if let Err((sqlstate, message)) = mock_pgbouncer_reply(&sql) {
                    errored_until_sync = true;
                    if socket.write_all(&pg_error_frame("ERROR", sqlstate, &message)).await.is_err() {
                        break;
                    }
                    continue;
                }
                statements.insert(stmt_name, sql);
                if socket.write_all(&[b'1', 0, 0, 0, 4]).await.is_err() {
                    break;
                }
            }
            b'D' => {
                let kind = *payload.first().unwrap_or(&b'S');
                let mut pos = 1usize;
                let name = read_cstr(&payload, &mut pos);
                let sql = if kind == b'P' {
                    portals.get(name).and_then(|(stmt, _)| statements.get(stmt)).cloned().unwrap_or_default()
                } else {
                    statements.get(name).cloned().unwrap_or_default()
                };
                match mock_pgbouncer_reply(&sql) {
                    Ok(reply) => {
                        let mut out = Vec::new();
                        if kind == b'S' {
                            out.extend_from_slice(&encode_param_desc(&reply.param_oids));
                        }
                        out.extend_from_slice(&encode_row_desc(&reply.columns));
                        if socket.write_all(&out).await.is_err() {
                            break;
                        }
                    }
                    Err((sqlstate, message)) => {
                        errored_until_sync = true;
                        if socket.write_all(&pg_error_frame("ERROR", sqlstate, &message)).await.is_err() {
                            break;
                        }
                    }
                }
            }
            b'B' => {
                let mut pos = 0usize;
                let portal_name = read_cstr(&payload, &mut pos).to_string();
                let stmt_name = read_cstr(&payload, &mut pos).to_string();
                let param_fmt_count = u16::from_be_bytes([payload[pos], payload[pos + 1]]) as usize;
                pos += 2 + param_fmt_count * 2;
                let param_count = u16::from_be_bytes([payload[pos], payload[pos + 1]]) as usize;
                pos += 2;
                for _ in 0..param_count {
                    let param_len = i32::from_be_bytes(payload[pos..pos + 4].try_into().unwrap());
                    pos += 4;
                    if param_len > 0 {
                        pos += param_len as usize;
                    }
                }
                let result_fmt_count = u16::from_be_bytes([payload[pos], payload[pos + 1]]) as usize;
                pos += 2;
                let mut result_formats = Vec::with_capacity(result_fmt_count);
                for _ in 0..result_fmt_count {
                    result_formats.push(i16::from_be_bytes([payload[pos], payload[pos + 1]]));
                    pos += 2;
                }
                portals.insert(portal_name, (stmt_name, result_formats));
                if socket.write_all(&[b'2', 0, 0, 0, 4]).await.is_err() {
                    break;
                }
            }
            b'E' => {
                let mut pos = 0usize;
                let portal_name = read_cstr(&payload, &mut pos);
                let Some((stmt_name, result_formats)) = portals.get(portal_name).cloned() else {
                    errored_until_sync = true;
                    let _ = socket.write_all(&pg_error_frame("ERROR", "34000", "portal does not exist")).await;
                    continue;
                };
                let sql = statements.get(&stmt_name).cloned().unwrap_or_default();
                match mock_pgbouncer_reply(&sql) {
                    Ok(reply) => {
                        let mut out = Vec::new();
                        for row in &reply.rows {
                            out.extend_from_slice(&encode_data_row(row, &result_formats));
                        }
                        let tag_payload = format!("SELECT {}\0", reply.rows.len());
                        out.extend_from_slice(&pg_frame(b'C', tag_payload.as_bytes()));
                        if socket.write_all(&out).await.is_err() {
                            break;
                        }
                    }
                    Err((sqlstate, message)) => {
                        errored_until_sync = true;
                        if socket.write_all(&pg_error_frame("ERROR", sqlstate, &message)).await.is_err() {
                            break;
                        }
                    }
                }
            }
            b'C' if socket.write_all(&[b'3', 0, 0, 0, 4]).await.is_err() => break,
            _ => {}
        }
    }
}

fn test_pg_config(id: &str, db_type: DatabaseType, port: u16) -> ConnectionConfig {
    let mut config: ConnectionConfig = serde_json::from_value(serde_json::json!({
        "id": id,
        "name": id,
        "db_type": "postgres",
        "host": "127.0.0.1",
        "port": port,
        "username": "appuser",
        "password": "secret",
        "database": "current",
        "url_params": "sslmode=disable"
    }))
    .unwrap();
    config.db_type = db_type;
    config
}

#[test]
fn postgres_database_alias_mode_matches_engine_dialects() {
    assert_eq!(postgres_database_alias_mode(None), PostgresDatabaseAliasMode::Exact);
    for (db_type, profile, expected) in [
        (DatabaseType::Postgres, None, PostgresDatabaseAliasMode::Exact),
        (DatabaseType::Postgres, Some("postgres"), PostgresDatabaseAliasMode::Exact),
        (DatabaseType::Postgres, Some("cockroachdb"), PostgresDatabaseAliasMode::Exact),
        (DatabaseType::OpenGauss, None, PostgresDatabaseAliasMode::Exact),
        (DatabaseType::Gaussdb, None, PostgresDatabaseAliasMode::Exact),
        (DatabaseType::Kwdb, None, PostgresDatabaseAliasMode::Exact),
        (DatabaseType::Redshift, None, PostgresDatabaseAliasMode::AsciiCaseInsensitive),
        (DatabaseType::Postgres, Some("redshift"), PostgresDatabaseAliasMode::AsciiCaseInsensitive),
        (DatabaseType::Questdb, None, PostgresDatabaseAliasMode::Disabled),
        (DatabaseType::Postgres, Some("questdb"), PostgresDatabaseAliasMode::Disabled),
    ] {
        let mut config = test_pg_config("conn", db_type, 5432);
        config.driver_profile = profile.map(str::to_string);
        assert_eq!(
            postgres_database_alias_mode(Some(&config)),
            expected,
            "unexpected alias mode for {db_type:?} / {profile:?}"
        );
    }
}

#[tokio::test]
async fn pgbouncer_virtual_database_end_to_end_lists_and_opens_configured_alias() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen_databases = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = Arc::clone(&seen_databases);
    let server = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let seen = Arc::clone(&seen_clone);
            tokio::spawn(handle_mock_pgbouncer_client(socket, seen));
        }
    });

    let dir = tempfile::tempdir().unwrap();
    let state = AppState::new(crate::persistence::test_storage::open(&dir.path().join("dbx.db")).await.unwrap());
    let config = test_pg_config("pgbouncer-16074", DatabaseType::Postgres, port);
    state.configs.write().await.insert(config.id.clone(), config);
    state.get_or_create_pool("pgbouncer-16074", None).await.unwrap();

    let databases = list_databases_core(&state, "pgbouncer-16074").await.unwrap();
    assert_eq!(databases.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["current"]);

    let metadata = list_database_metadata_core(&state, "pgbouncer-16074").await.unwrap();
    assert_eq!(metadata.len(), 1);
    assert_eq!(metadata[0].name, "current");
    assert_eq!(metadata[0].size_bytes, Some(4096));
    assert_eq!(metadata[0].comment.as_deref(), Some("Production 2026"));
    assert_eq!(metadata[0].default_charset.as_deref(), Some("UTF8"));

    let storage = list_database_storage_core(&state, "pgbouncer-16074", &["current".into()]).await.unwrap();
    assert_eq!(storage.len(), 1);
    assert_eq!(storage[0].name, "current");
    assert_eq!(storage[0].size_bytes, Some(4096));

    // Clicking the exposed database node dials `current` through PgBouncer and opens schemas.
    let schemas = list_schemas_core(&state, "pgbouncer-16074", &databases[0].name).await.unwrap();
    assert_eq!(schemas, vec!["public".to_string()]);

    // Confirm PgBouncer rejects dialing the physical backend database name directly.
    let physical_err = list_schemas_core(&state, "pgbouncer-16074", "prod_2026").await.unwrap_err();
    assert!(physical_err.contains("no such database: prod_2026"), "unexpected error: {physical_err}");

    let dialed = seen_databases.lock().unwrap().clone();
    assert_eq!(dialed.iter().filter(|name| name.as_str() == "current").count(), 2);
    assert!(dialed.iter().any(|name| name == "prod_2026"));

    state.shutdown(Duration::from_secs(5)).await;
    server.abort();
}
