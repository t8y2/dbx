use super::*;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Clone)]
struct MockColumn {
    name: &'static str,
    oid: u32,
}

#[derive(Clone)]
enum MockCell {
    Null,
    Text(String),
    Int8(i64),
}

#[derive(Clone)]
enum MockQueryReply {
    Rows { param_oids: Vec<u32>, columns: Vec<MockColumn>, rows: Vec<Vec<MockCell>> },
    Error { sqlstate: &'static str, message: String },
}

#[derive(Clone)]
struct MockPgServerConfig {
    allowed_databases: Vec<String>,
    responder: Arc<dyn Fn(&str) -> MockQueryReply + Send + Sync>,
}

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

fn encode_parameter_description(param_oids: &[u32]) -> Vec<u8> {
    let mut payload = Vec::with_capacity(2 + param_oids.len() * 4);
    payload.extend_from_slice(&(u16::try_from(param_oids.len()).unwrap()).to_be_bytes());
    for oid in param_oids {
        payload.extend_from_slice(&oid.to_be_bytes());
    }
    pg_frame(b't', &payload)
}

fn encode_row_description(columns: &[MockColumn]) -> Vec<u8> {
    let mut payload = Vec::new();
    payload.extend_from_slice(&(u16::try_from(columns.len()).unwrap()).to_be_bytes());
    for column in columns {
        payload.extend_from_slice(column.name.as_bytes());
        payload.push(0);
        payload.extend_from_slice(&0_u32.to_be_bytes()); // table OID
        payload.extend_from_slice(&0_i16.to_be_bytes()); // column attr
        payload.extend_from_slice(&column.oid.to_be_bytes()); // type OID
        let type_len: i16 = if column.oid == 20 { 8 } else { -1 };
        payload.extend_from_slice(&type_len.to_be_bytes());
        payload.extend_from_slice(&(-1_i32).to_be_bytes()); // type modifier
        payload.extend_from_slice(&0_i16.to_be_bytes()); // format code (Describe)
    }
    pg_frame(b'T', &payload)
}

fn encode_data_row(row: &[MockCell], result_formats: &[i16]) -> Vec<u8> {
    let mut payload = Vec::new();
    payload.extend_from_slice(&(u16::try_from(row.len()).unwrap()).to_be_bytes());
    for (idx, cell) in row.iter().enumerate() {
        let format = match result_formats.len() {
            0 => 0,
            1 => result_formats[0],
            _ => *result_formats.get(idx).unwrap_or(&0),
        };
        match cell {
            MockCell::Null => payload.extend_from_slice(&(-1_i32).to_be_bytes()),
            MockCell::Text(text) => {
                let bytes = text.as_bytes();
                payload.extend_from_slice(&(i32::try_from(bytes.len()).unwrap()).to_be_bytes());
                payload.extend_from_slice(bytes);
            }
            MockCell::Int8(value) => {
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

async fn handle_mock_pg_connection(
    mut socket: TcpStream,
    config: MockPgServerConfig,
    seen_databases: Arc<Mutex<Vec<String>>>,
) {
    let startup_body = loop {
        let Ok(len) = socket.read_u32().await else { return };
        if len < 8 {
            return;
        }
        let Ok(code) = socket.read_u32().await else { return };
        if len == 8 && code == 80_877_103 {
            // SSLRequest -> decline TLS so tests stay plaintext.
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
    if !config.allowed_databases.iter().any(|allowed| allowed == &startup_db) {
        let _ = socket.write_all(&pg_error_frame("FATAL", "08P01", &format!("no such database: {startup_db}"))).await;
        return;
    }

    let mut greeting = Vec::new();
    greeting.extend_from_slice(&[b'R', 0, 0, 0, 8, 0, 0, 0, 0]); // AuthenticationOk
    greeting.extend_from_slice(&[b'K', 0, 0, 0, 12, 0, 0, 0, 1, 0, 0, 0, 2]); // BackendKeyData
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
                if let MockQueryReply::Error { sqlstate, message } = (config.responder)(&sql) {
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
                match (config.responder)(&sql) {
                    MockQueryReply::Rows { param_oids, columns, .. } => {
                        let mut out = Vec::new();
                        if kind == b'S' {
                            out.extend_from_slice(&encode_parameter_description(&param_oids));
                        }
                        out.extend_from_slice(&encode_row_description(&columns));
                        if socket.write_all(&out).await.is_err() {
                            break;
                        }
                    }
                    MockQueryReply::Error { sqlstate, message } => {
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
                match (config.responder)(&sql) {
                    MockQueryReply::Rows { rows, .. } => {
                        let mut out = Vec::new();
                        for row in &rows {
                            out.extend_from_slice(&encode_data_row(row, &result_formats));
                        }
                        let tag_payload = format!("SELECT {}\0", rows.len());
                        out.extend_from_slice(&pg_frame(b'C', tag_payload.as_bytes()));
                        if socket.write_all(&out).await.is_err() {
                            break;
                        }
                    }
                    MockQueryReply::Error { sqlstate, message } => {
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

async fn spawn_mock_pg_server(
    config: MockPgServerConfig,
) -> (u16, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen_databases = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = Arc::clone(&seen_databases);
    let handle = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let cfg = config.clone();
            let seen = Arc::clone(&seen_clone);
            tokio::spawn(handle_mock_pg_connection(socket, cfg, seen));
        }
    });
    (port, seen_databases, handle)
}

fn identity_query_reply() -> MockQueryReply {
    MockQueryReply::Rows {
        param_oids: vec![],
        columns: vec![
            MockColumn { name: "pid", oid: 25 },
            MockColumn { name: "addr", oid: 25 },
            MockColumn { name: "port", oid: 25 },
        ],
        rows: vec![vec![
            MockCell::Text("1001".into()),
            MockCell::Text("127.0.0.1".into()),
            MockCell::Text("6432".into()),
        ]],
    }
}

#[test]
fn resolve_database_list_collapses_pgbouncer_remapped_alias_and_preserves_metadata() {
    let catalog = vec![
        DatabaseInfo {
            name: "current".into(),
            size_bytes: Some(128),
            comment: Some("Unrelated backend DB".into()),
            default_charset: Some("SQL_ASCII".into()),
            compatibility_mode: Some("PG".into()),
            ..Default::default()
        },
        DatabaseInfo { name: "postgres".into(), size_bytes: Some(256), ..Default::default() },
        DatabaseInfo {
            name: "prod_2026".into(),
            size_bytes: Some(8192),
            comment: Some("Production 2026".into()),
            default_charset: Some("UTF8".into()),
            compatibility_mode: Some("A".into()),
            ..Default::default()
        },
    ];

    let resolved =
        resolve_postgres_database_list(catalog, Some("current"), Some("prod_2026"), PostgresDatabaseAliasMode::Exact);

    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].name, "current");
    assert_eq!(resolved[0].size_bytes, Some(8192));
    assert_eq!(resolved[0].comment.as_deref(), Some("Production 2026"));
    assert_eq!(resolved[0].default_charset.as_deref(), Some("UTF8"));
    assert_eq!(resolved[0].compatibility_mode.as_deref(), Some("A"));
}

#[test]
fn resolve_database_list_keeps_full_catalog_for_direct_connections_and_redshift_case_folding() {
    let direct = vec![
        DatabaseInfo { name: "app".into(), ..Default::default() },
        DatabaseInfo { name: "postgres".into(), ..Default::default() },
    ];
    let resolved =
        resolve_postgres_database_list(direct.clone(), Some("app"), Some("app"), PostgresDatabaseAliasMode::Exact);
    assert_eq!(resolved.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["app", "postgres"]);

    let redshift = vec![
        DatabaseInfo { name: "analytics".into(), ..Default::default() },
        DatabaseInfo { name: "dev".into(), ..Default::default() },
    ];
    let folded = resolve_postgres_database_list(
        redshift.clone(),
        Some("Analytics"),
        Some("analytics"),
        PostgresDatabaseAliasMode::AsciiCaseInsensitive,
    );
    assert_eq!(folded.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["analytics", "dev"]);

    let remapped_redshift = resolve_postgres_database_list(
        redshift,
        Some("current"),
        Some("analytics"),
        PostgresDatabaseAliasMode::AsciiCaseInsensitive,
    );
    assert_eq!(remapped_redshift.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["current"]);
}

#[test]
fn resolve_database_list_handles_disabled_mode_and_fallback_edge_cases() {
    let questdb = vec![DatabaseInfo { name: "qdb".into(), ..Default::default() }];
    let disabled =
        resolve_postgres_database_list(questdb, Some("postgres"), Some("qdb"), PostgresDatabaseAliasMode::Disabled);
    assert_eq!(disabled.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["qdb"]);

    let fallback_missing_alias = resolve_postgres_database_list(
        vec![
            DatabaseInfo { name: "postgres".into(), ..Default::default() },
            DatabaseInfo { name: "prod_2026".into(), ..Default::default() },
        ],
        Some("current"),
        None,
        PostgresDatabaseAliasMode::Exact,
    );
    assert_eq!(fallback_missing_alias.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["current"]);

    let fallback_present = resolve_postgres_database_list(
        vec![
            DatabaseInfo { name: "app".into(), ..Default::default() },
            DatabaseInfo { name: "postgres".into(), ..Default::default() },
        ],
        Some("app"),
        None,
        PostgresDatabaseAliasMode::Exact,
    );
    assert_eq!(fallback_present.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["app", "postgres"]);

    let empty_catalog =
        resolve_postgres_database_list(vec![], Some("current"), Some("prod_2026"), PostgresDatabaseAliasMode::Exact);
    assert_eq!(empty_catalog.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["current"]);
}

#[test]
fn resolve_database_storage_maps_remapped_alias_to_backing_database_size() {
    let rows = vec![
        DatabaseStorageInfo { name: "current".into(), size_bytes: Some(128) },
        DatabaseStorageInfo { name: "prod_2026".into(), size_bytes: Some(8192) },
    ];
    let resolved = resolve_postgres_database_storage(
        rows,
        &["current".into()],
        Some("current"),
        Some("prod_2026"),
        PostgresDatabaseAliasMode::Exact,
    );
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].name, "current");
    assert_eq!(resolved[0].size_bytes, Some(8192));

    let direct_rows = vec![
        DatabaseStorageInfo { name: "app".into(), size_bytes: Some(1024) },
        DatabaseStorageInfo { name: "other".into(), size_bytes: Some(2048) },
    ];
    let direct_resolved = resolve_postgres_database_storage(
        direct_rows,
        &["app".into(), "other".into()],
        Some("app"),
        Some("app"),
        PostgresDatabaseAliasMode::Exact,
    );
    assert_eq!(direct_resolved.len(), 2);
    assert_eq!(direct_resolved[0].name, "app");
    assert_eq!(direct_resolved[1].name, "other");
}

#[test]
fn database_current_sql_helpers_stay_permission_guarded_and_select_current_database() {
    assert!(list_databases_with_current_sql().contains("current_database()"));
    assert!(!list_databases_with_current_sql().contains("pg_database_size"));
    assert!(list_opengauss_databases_with_current_sql().contains("current_database()"));
    assert!(list_opengauss_databases_with_current_sql().contains("datcompatibility"));

    let metadata_sql = database_metadata_with_current_sql(true);
    assert!(metadata_sql.contains("current_database()"));
    assert!(metadata_sql.contains("shobj_description(d.oid, 'pg_database') AS comment"));
    assert!(metadata_sql.contains("has_database_privilege"));

    let storage_sql = database_storage_with_current_sql();
    assert!(storage_sql.contains("current_database()"));
    assert!(storage_sql.contains("d.datname = ANY($1::text[]) OR d.datname = current_database()"));
    assert!(storage_sql.contains("has_database_privilege"));
}

#[tokio::test]
async fn pgbouncer_virtual_alias_wire_protocol_lists_metadata_and_storage_under_configured_name() {
    let config = MockPgServerConfig {
        allowed_databases: vec!["current".into()],
        responder: Arc::new(|sql| {
            if sql.contains("pg_backend_pid()") {
                return identity_query_reply();
            }
            if sql == list_databases_with_current_sql() {
                return MockQueryReply::Rows {
                    param_oids: vec![],
                    columns: vec![
                        MockColumn { name: "datname", oid: 19 },
                        MockColumn { name: "current_database", oid: 19 },
                    ],
                    rows: vec![
                        vec![MockCell::Text("current".into()), MockCell::Text("prod_2026".into())],
                        vec![MockCell::Text("postgres".into()), MockCell::Text("prod_2026".into())],
                        vec![MockCell::Text("prod_2026".into()), MockCell::Text("prod_2026".into())],
                        vec![MockCell::Text("template1".into()), MockCell::Text("prod_2026".into())],
                    ],
                };
            }
            if sql == list_opengauss_databases_with_current_sql() {
                return MockQueryReply::Rows {
                    param_oids: vec![],
                    columns: vec![
                        MockColumn { name: "datname", oid: 19 },
                        MockColumn { name: "datcompatibility", oid: 25 },
                        MockColumn { name: "current_database", oid: 19 },
                    ],
                    rows: vec![
                        vec![
                            MockCell::Text("postgres".into()),
                            MockCell::Text("PG".into()),
                            MockCell::Text("prod_2026".into()),
                        ],
                        vec![
                            MockCell::Text("prod_2026".into()),
                            MockCell::Text("A".into()),
                            MockCell::Text("prod_2026".into()),
                        ],
                    ],
                };
            }
            if sql == database_metadata_with_current_sql(true) {
                return MockQueryReply::Rows {
                    param_oids: vec![],
                    columns: vec![
                        MockColumn { name: "datname", oid: 19 },
                        MockColumn { name: "size_bytes", oid: 20 },
                        MockColumn { name: "comment", oid: 25 },
                        MockColumn { name: "default_charset", oid: 25 },
                        MockColumn { name: "current_database", oid: 19 },
                    ],
                    rows: vec![
                        vec![
                            MockCell::Text("current".into()),
                            MockCell::Int8(128),
                            MockCell::Text("Stale physical DB".into()),
                            MockCell::Text("SQL_ASCII".into()),
                            MockCell::Text("prod_2026".into()),
                        ],
                        vec![
                            MockCell::Text("postgres".into()),
                            MockCell::Null,
                            MockCell::Null,
                            MockCell::Text("UTF8".into()),
                            MockCell::Text("prod_2026".into()),
                        ],
                        vec![
                            MockCell::Text("prod_2026".into()),
                            MockCell::Int8(8192),
                            MockCell::Text("Live 2026".into()),
                            MockCell::Text("UTF8".into()),
                            MockCell::Text("prod_2026".into()),
                        ],
                    ],
                };
            }
            if sql == database_storage_with_current_sql() {
                return MockQueryReply::Rows {
                    param_oids: vec![1009],
                    columns: vec![
                        MockColumn { name: "datname", oid: 19 },
                        MockColumn { name: "size_bytes", oid: 20 },
                        MockColumn { name: "current_database", oid: 19 },
                    ],
                    rows: vec![
                        vec![MockCell::Text("current".into()), MockCell::Int8(128), MockCell::Text("prod_2026".into())],
                        vec![
                            MockCell::Text("prod_2026".into()),
                            MockCell::Int8(8192),
                            MockCell::Text("prod_2026".into()),
                        ],
                    ],
                };
            }
            MockQueryReply::Error { sqlstate: "42601", message: format!("unexpected test SQL: {sql}") }
        }),
    };
    let (port, seen, server) = spawn_mock_pg_server(config).await;

    let url = format!("postgres://appuser:secret@127.0.0.1:{port}/current?sslmode=disable");
    let pool = connect_with_max_connections(&url, Duration::from_secs(5), 1).await.unwrap();

    let databases = list_databases(&pool).await.unwrap();
    assert_eq!(databases.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["current"]);

    let metadata = list_database_metadata(&pool, true).await.unwrap();
    assert_eq!(metadata.len(), 1);
    assert_eq!(metadata[0].name, "current");
    assert_eq!(metadata[0].size_bytes, Some(8192));
    assert_eq!(metadata[0].comment.as_deref(), Some("Live 2026"));
    assert_eq!(metadata[0].default_charset.as_deref(), Some("UTF8"));

    let storage = list_database_storage(&pool, &["current".into()]).await.unwrap();
    assert_eq!(storage.len(), 1);
    assert_eq!(storage[0].name, "current");
    assert_eq!(storage[0].size_bytes, Some(8192));

    let opengauss = list_opengauss_databases(&pool).await.unwrap();
    assert_eq!(opengauss.len(), 1);
    assert_eq!(opengauss[0].name, "current");
    assert_eq!(opengauss[0].compatibility_mode.as_deref(), Some("A"));

    // Opening the backend physical database name directly against PgBouncer fails.
    let bad_url = format!("postgres://appuser:secret@127.0.0.1:{port}/prod_2026?sslmode=disable");
    let err = connect_with_max_connections(&bad_url, Duration::from_secs(5), 1).await.unwrap_err();
    assert!(err.contains("no such database: prod_2026"), "unexpected error: {err}");
    assert_eq!(*seen.lock().unwrap(), vec!["current".to_string(), "prod_2026".to_string()]);

    server.abort();
}

#[tokio::test]
async fn pgbouncer_dbname_query_param_override_uses_wire_startup_database_name() {
    let config = MockPgServerConfig {
        allowed_databases: vec!["current".into()],
        responder: Arc::new(|sql| {
            if sql.contains("pg_backend_pid()") {
                return identity_query_reply();
            }
            if sql == list_databases_with_current_sql() {
                return MockQueryReply::Rows {
                    param_oids: vec![],
                    columns: vec![
                        MockColumn { name: "datname", oid: 19 },
                        MockColumn { name: "current_database", oid: 19 },
                    ],
                    rows: vec![
                        vec![MockCell::Text("postgres".into()), MockCell::Text("prod_2026".into())],
                        vec![MockCell::Text("prod_2026".into()), MockCell::Text("prod_2026".into())],
                    ],
                };
            }
            MockQueryReply::Error { sqlstate: "42601", message: format!("unexpected test SQL: {sql}") }
        }),
    };
    let (port, seen, server) = spawn_mock_pg_server(config).await;

    let url = format!("postgres://appuser:secret@127.0.0.1:{port}/postgres?dbname=current&sslmode=disable");
    let pool = connect_with_max_connections(&url, Duration::from_secs(5), 1).await.unwrap();
    let databases = list_databases(&pool).await.unwrap();
    assert_eq!(databases.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["current"]);
    assert_eq!(*seen.lock().unwrap(), vec!["current".to_string()]);

    server.abort();
}

#[tokio::test]
async fn direct_postgres_wire_protocol_keeps_full_database_list_and_storage() {
    let config = MockPgServerConfig {
        allowed_databases: vec!["app".into()],
        responder: Arc::new(|sql| {
            if sql.contains("pg_backend_pid()") {
                return identity_query_reply();
            }
            if sql == list_databases_with_current_sql() {
                return MockQueryReply::Rows {
                    param_oids: vec![],
                    columns: vec![
                        MockColumn { name: "datname", oid: 19 },
                        MockColumn { name: "current_database", oid: 19 },
                    ],
                    rows: vec![
                        vec![MockCell::Text("app".into()), MockCell::Text("app".into())],
                        vec![MockCell::Text("other".into()), MockCell::Text("app".into())],
                        vec![MockCell::Text("postgres".into()), MockCell::Text("app".into())],
                    ],
                };
            }
            if sql == database_storage_with_current_sql() {
                return MockQueryReply::Rows {
                    param_oids: vec![1009],
                    columns: vec![
                        MockColumn { name: "datname", oid: 19 },
                        MockColumn { name: "size_bytes", oid: 20 },
                        MockColumn { name: "current_database", oid: 19 },
                    ],
                    rows: vec![
                        vec![MockCell::Text("app".into()), MockCell::Int8(1024), MockCell::Text("app".into())],
                        vec![MockCell::Text("other".into()), MockCell::Int8(2048), MockCell::Text("app".into())],
                    ],
                };
            }
            MockQueryReply::Error { sqlstate: "42601", message: format!("unexpected test SQL: {sql}") }
        }),
    };
    let (port, _, server) = spawn_mock_pg_server(config).await;

    let url = format!("postgres://appuser:secret@127.0.0.1:{port}/app?sslmode=disable");
    let pool = connect_with_max_connections(&url, Duration::from_secs(5), 1).await.unwrap();

    let databases = list_databases(&pool).await.unwrap();
    assert_eq!(databases.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["app", "other", "postgres"]);

    let storage = list_database_storage(&pool, &["app".into(), "other".into()]).await.unwrap();
    assert_eq!(storage.len(), 2);
    assert_eq!(storage[0].name, "app");
    assert_eq!(storage[0].size_bytes, Some(1024));
    assert_eq!(storage[1].name, "other");
    assert_eq!(storage[1].size_bytes, Some(2048));

    server.abort();
}

#[tokio::test]
async fn pg_database_permission_denied_falls_back_to_configured_database() {
    let config = MockPgServerConfig {
        allowed_databases: vec!["current".into()],
        responder: Arc::new(|sql| {
            if sql.contains("pg_backend_pid()") {
                return identity_query_reply();
            }
            MockQueryReply::Error { sqlstate: "42501", message: "permission denied for table pg_database".into() }
        }),
    };
    let (port, _, server) = spawn_mock_pg_server(config).await;

    let url = format!("postgres://appuser:secret@127.0.0.1:{port}/current?sslmode=disable");
    let pool = connect_with_max_connections(&url, Duration::from_secs(5), 1).await.unwrap();

    assert_eq!(
        list_databases(&pool).await.unwrap().iter().map(|d| d.name.as_str()).collect::<Vec<_>>(),
        vec!["current"]
    );
    assert_eq!(
        list_database_metadata(&pool, true).await.unwrap().iter().map(|d| d.name.as_str()).collect::<Vec<_>>(),
        vec!["current"]
    );
    assert_eq!(
        list_opengauss_databases(&pool).await.unwrap().iter().map(|d| d.name.as_str()).collect::<Vec<_>>(),
        vec!["current"]
    );

    server.abort();
}

#[tokio::test]
async fn canceled_database_queries_never_retry_without_the_alias_mapping() {
    let queries = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&queries);
    let config = MockPgServerConfig {
        allowed_databases: vec!["current".into()],
        responder: Arc::new(move |sql| {
            if sql.contains("pg_backend_pid()") {
                return identity_query_reply();
            }
            seen.lock().unwrap().push(sql.to_owned());
            if sql == database_storage_sql() {
                // A physical homonym is not the database behind the virtual alias.
                return MockQueryReply::Rows {
                    param_oids: vec![1009],
                    columns: vec![MockColumn { name: "datname", oid: 19 }, MockColumn { name: "size_bytes", oid: 20 }],
                    rows: vec![vec![MockCell::Text("current".into()), MockCell::Int8(128)]],
                };
            }
            MockQueryReply::Error { sqlstate: "57014", message: "canceling statement due to user request".into() }
        }),
    };
    let (port, _, server) = spawn_mock_pg_server(config).await;
    let url = format!("postgres://appuser:secret@127.0.0.1:{port}/current?sslmode=disable");
    let pool = connect_with_max_connections(&url, Duration::from_secs(5), 1).await.unwrap();

    let errors = [
        list_databases(&pool).await.unwrap_err(),
        list_database_metadata(&pool, true).await.unwrap_err(),
        list_opengauss_databases(&pool).await.unwrap_err(),
        list_database_storage(&pool, &["current".into()]).await.unwrap_err(),
    ];
    for error in errors {
        assert!(error.contains("canceling statement due to user request"), "{error}");
    }
    // The mock rejects each statement during Parse, before Describe or Execute.
    assert_eq!(
        *queries.lock().unwrap(),
        vec![
            list_databases_with_current_sql().to_owned(),
            database_metadata_with_current_sql(true),
            list_opengauss_databases_with_current_sql().to_owned(),
            database_storage_with_current_sql().to_owned(),
        ]
    );
    server.abort();
}

#[tokio::test]
async fn missing_opengauss_datcompatibility_keeps_the_virtual_database_alias() {
    let config = MockPgServerConfig {
        allowed_databases: vec!["current".into()],
        responder: Arc::new(|sql| {
            if sql.contains("pg_backend_pid()") {
                return identity_query_reply();
            }
            if sql == list_opengauss_databases_with_current_sql() {
                return MockQueryReply::Error {
                    sqlstate: "42703",
                    message: "column datcompatibility does not exist".into(),
                };
            }
            if sql == list_databases_with_current_sql() {
                return MockQueryReply::Rows {
                    param_oids: vec![],
                    columns: vec![
                        MockColumn { name: "datname", oid: 19 },
                        MockColumn { name: "current_database", oid: 19 },
                    ],
                    rows: vec![vec![MockCell::Text("prod_2026".into()), MockCell::Text("prod_2026".into())]],
                };
            }
            MockQueryReply::Error { sqlstate: "42601", message: format!("unexpected test SQL: {sql}") }
        }),
    };
    let (port, _, server) = spawn_mock_pg_server(config).await;
    let url = format!("postgres://appuser:secret@127.0.0.1:{port}/current?sslmode=disable");
    let pool = connect_with_max_connections(&url, Duration::from_secs(5), 1).await.unwrap();

    let databases = list_opengauss_databases(&pool).await.unwrap();
    assert_eq!(databases.len(), 1);
    assert_eq!(databases[0].name, "current");
    assert_eq!(databases[0].compatibility_mode, None);
    server.abort();
}

#[tokio::test]
async fn missing_current_database_function_falls_back_to_legacy_pg_database_query() {
    let config = MockPgServerConfig {
        allowed_databases: vec!["current".into(), "app".into()],
        responder: Arc::new(|sql| {
            if sql.contains("pg_backend_pid()") {
                return identity_query_reply();
            }
            if sql == list_databases_with_current_sql() {
                return MockQueryReply::Error {
                    sqlstate: "42883",
                    message: "function current_database() does not exist".into(),
                };
            }
            if sql == list_databases_sql() {
                return MockQueryReply::Rows {
                    param_oids: vec![],
                    columns: vec![MockColumn { name: "datname", oid: 19 }],
                    rows: vec![vec![MockCell::Text("app".into())], vec![MockCell::Text("prod_2026".into())]],
                };
            }
            MockQueryReply::Error { sqlstate: "42601", message: format!("unexpected test SQL: {sql}") }
        }),
    };
    let (port, _, server) = spawn_mock_pg_server(config).await;

    let alias_url = format!("postgres://appuser:secret@127.0.0.1:{port}/current?sslmode=disable");
    let alias_pool = connect_with_max_connections(&alias_url, Duration::from_secs(5), 1).await.unwrap();
    assert_eq!(
        list_databases(&alias_pool).await.unwrap().iter().map(|d| d.name.as_str()).collect::<Vec<_>>(),
        vec!["current"]
    );

    let direct_url = format!("postgres://appuser:secret@127.0.0.1:{port}/app?sslmode=disable");
    let direct_pool = connect_with_max_connections(&direct_url, Duration::from_secs(5), 1).await.unwrap();
    assert_eq!(
        list_databases(&direct_pool).await.unwrap().iter().map(|d| d.name.as_str()).collect::<Vec<_>>(),
        vec!["app", "prod_2026"]
    );

    server.abort();
}

#[tokio::test]
async fn questdb_disabled_and_redshift_case_insensitive_modes_work_over_wire_protocol() {
    let config = MockPgServerConfig {
        allowed_databases: vec!["postgres".into(), "Analytics".into(), "current".into()],
        responder: Arc::new(|sql| {
            if sql.contains("pg_backend_pid()") {
                return identity_query_reply();
            }
            if sql == list_databases_sql() {
                return MockQueryReply::Rows {
                    param_oids: vec![],
                    columns: vec![MockColumn { name: "datname", oid: 19 }],
                    rows: vec![vec![MockCell::Text("qdb".into())]],
                };
            }
            if sql == list_databases_with_current_sql() {
                return MockQueryReply::Rows {
                    param_oids: vec![],
                    columns: vec![
                        MockColumn { name: "datname", oid: 19 },
                        MockColumn { name: "current_database", oid: 19 },
                    ],
                    rows: vec![
                        vec![MockCell::Text("analytics".into()), MockCell::Text("analytics".into())],
                        vec![MockCell::Text("dev".into()), MockCell::Text("analytics".into())],
                    ],
                };
            }
            MockQueryReply::Error { sqlstate: "42601", message: format!("unexpected test SQL: {sql}") }
        }),
    };
    let (port, _, server) = spawn_mock_pg_server(config).await;

    // QuestDB connects with normalized startup dbname "postgres" but disables alias collapsing.
    let quest_url = format!("postgres://admin:quest@127.0.0.1:{port}/postgres?sslmode=disable");
    let quest_pool = connect_with_max_connections(&quest_url, Duration::from_secs(5), 1).await.unwrap();
    assert_eq!(
        list_databases_with_alias_mode(&quest_pool, PostgresDatabaseAliasMode::Disabled)
            .await
            .unwrap()
            .iter()
            .map(|d| d.name.as_str())
            .collect::<Vec<_>>(),
        vec!["qdb"]
    );

    // Redshift folds "Analytics" -> "analytics" and keeps all databases visible.
    let redshift_url = format!("postgres://awsuser:secret@127.0.0.1:{port}/Analytics?sslmode=disable");
    let redshift_pool = connect_with_max_connections(&redshift_url, Duration::from_secs(5), 1).await.unwrap();
    assert_eq!(
        list_databases_with_alias_mode(&redshift_pool, PostgresDatabaseAliasMode::AsciiCaseInsensitive)
            .await
            .unwrap()
            .iter()
            .map(|d| d.name.as_str())
            .collect::<Vec<_>>(),
        vec!["analytics", "dev"]
    );

    // A genuine proxy alias in front of Redshift still collapses to the configured alias.
    let alias_url = format!("postgres://awsuser:secret@127.0.0.1:{port}/current?sslmode=disable");
    let alias_pool = connect_with_max_connections(&alias_url, Duration::from_secs(5), 1).await.unwrap();
    assert_eq!(
        list_databases_with_alias_mode(&alias_pool, PostgresDatabaseAliasMode::AsciiCaseInsensitive)
            .await
            .unwrap()
            .iter()
            .map(|d| d.name.as_str())
            .collect::<Vec<_>>(),
        vec!["current"]
    );

    server.abort();
}
