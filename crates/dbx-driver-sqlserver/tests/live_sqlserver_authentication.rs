//! Opt-in authentication checks; no persistent database objects are created.
//! Set DBX_LIVE_SQLSERVER_HOST and optionally PORT (1433) / DATABASE (tempdb).
//! SQL authentication also requires PASSWORD; USER defaults to sa. Windows
//! authentication uses the process identity, verifies TLS certificates by default
//! (set optional DBX_LIVE_SQLSERVER_SSL_ROOT_CERT, DBX_LIVE_SQLSERVER_CERT_HOST_NAME,
//! or DBX_LIVE_SQLSERVER_TRUST_SERVER_CERT=true), and optionally checks the login
//! against DBX_LIVE_SQLSERVER_EXPECT_WINDOWS_LOGIN (DOMAIN\\user).
//! Run the intended test by name:
//! cargo test -p dbx-driver-sqlserver --test live_sqlserver_authentication <test_name> -- --ignored
use dbx_driver_sqlserver as native;
use std::time::Duration;

#[cfg(windows)]
fn windows_auth_params() -> String {
    let mut parts = vec!["sqlserverAuth=windows".to_owned()];
    if let Ok(ca) = std::env::var("DBX_LIVE_SQLSERVER_SSL_ROOT_CERT") {
        let ca = ca.trim();
        if !ca.is_empty() {
            parts.push(format!("sslrootcert={{{}}}", ca.replace('}', "}}")));
        }
    }
    if let Ok(host_name) = std::env::var("DBX_LIVE_SQLSERVER_CERT_HOST_NAME") {
        let host_name = host_name.trim();
        if !host_name.is_empty() {
            parts.push(format!("hostNameInCertificate={host_name}"));
        }
    }
    if std::env::var("DBX_LIVE_SQLSERVER_TRUST_SERVER_CERT")
        .is_ok_and(|value| matches!(value.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes"))
    {
        parts.push("trustServerCertificate=true".to_owned());
    }
    parts.join(";")
}

struct Endpoint {
    host: String,
    port: u16,
    port_explicit: bool,
    database: String,
}

impl Endpoint {
    fn from_env() -> Self {
        let port = std::env::var("DBX_LIVE_SQLSERVER_PORT").ok();
        Self {
            host: std::env::var("DBX_LIVE_SQLSERVER_HOST").expect("explicit SQL Server test host"),
            port: port.as_deref().unwrap_or("1433").parse().expect("valid DBX_LIVE_SQLSERVER_PORT"),
            port_explicit: port.is_some(),
            database: std::env::var("DBX_LIVE_SQLSERVER_DATABASE").unwrap_or_else(|_| "tempdb".to_owned()),
        }
    }

    async fn connect(&self, user: &str, password: &str, params: Option<&str>) -> native::SqlServerClient {
        native::connect_with_port_explicit(
            &self.host,
            self.port,
            self.port_explicit,
            user,
            password,
            Some(&self.database),
            params,
            Duration::from_secs(15),
        )
        .await
        .expect("connect to SQL Server with the selected authentication mode")
    }
}

#[derive(Debug, PartialEq, Eq)]
struct LoginIdentity {
    auth_scheme: String,
    original_login: String,
    current_login: String,
}

async fn login_identity(client: &mut native::SqlServerClient) -> LoginIdentity {
    let result = native::execute_query(
        client,
        "SELECT CAST(CONNECTIONPROPERTY('auth_scheme') AS nvarchar(128)) AS auth_scheme, \
         ORIGINAL_LOGIN() AS original_login, SUSER_SNAME() AS current_login",
    )
    .await
    .expect("query the server-reported authentication scheme and identity");
    assert_eq!(result.rows.len(), 1);
    let row = &result.rows[0];
    let identity = LoginIdentity {
        auth_scheme: row[0].as_str().expect("authentication scheme").trim().to_ascii_uppercase(),
        original_login: row[1].as_str().expect("original login").to_owned(),
        current_login: row[2].as_str().expect("current login").to_owned(),
    };
    assert!(!identity.original_login.trim().is_empty());
    assert!(!identity.current_login.trim().is_empty());
    identity
}

async fn assert_transaction_rollback(client: &mut native::SqlServerClient) {
    assert_eq!(native::manual_transaction_status(client).await.expect("initial transaction state").count, 0);
    native::execute_simple_batch_with_max_rows(client, "BEGIN TRANSACTION", Some(1))
        .await
        .expect("begin a transaction");
    let active = native::manual_transaction_status(client).await.expect("active transaction state");
    native::execute_simple_batch_with_max_rows(client, "ROLLBACK TRANSACTION", Some(1))
        .await
        .expect("roll back the transaction");
    assert_eq!(active.count, 1);
    assert_eq!(native::manual_transaction_status(client).await.expect("rolled-back transaction state").count, 0);
}

#[cfg(windows)]
async fn connection_encrypted(client: &mut native::SqlServerClient) -> bool {
    let result = native::execute_query(
        client,
        "SELECT CAST(encrypt_option AS nvarchar(16)) AS encrypt_option \
         FROM sys.dm_exec_connections WHERE session_id = @@SPID",
    )
    .await
    .expect("query TLS encryption state for the active session");
    assert_eq!(result.rows.len(), 1);
    result.rows[0][0].as_str().is_some_and(|value| value.trim().eq_ignore_ascii_case("TRUE"))
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "requires a SQL Server with a trusted TLS certificate authorizing the current Windows account"]
async fn live_sqlserver_windows_authentication_uses_current_identity() {
    let endpoint = Endpoint::from_env();
    let params = windows_auth_params();
    // SQL credentials must be ignored, even when stale values remain in a saved connection.
    let invalid_user = format!("dbx_invalid_sql_login_{}", uuid::Uuid::new_v4().simple());
    let invalid_password = "not-a-valid-sql-password";
    let mut previous_identity = None;
    for _ in 0..2 {
        let mut client = endpoint.connect(&invalid_user, invalid_password, Some(&params)).await;
        assert!(connection_encrypted(&mut client).await, "Windows authentication must use TLS encryption");
        let identity = login_identity(&mut client).await;
        assert!(matches!(identity.auth_scheme.as_str(), "NTLM" | "KERBEROS"), "unexpected identity: {identity:?}");
        assert_ne!(identity.auth_scheme, "SQL");
        assert_ne!(identity.original_login, invalid_user);
        if let Ok(expected) = std::env::var("DBX_LIVE_SQLSERVER_EXPECT_WINDOWS_LOGIN") {
            assert!(identity.original_login.eq_ignore_ascii_case(expected.trim()), "unexpected identity: {identity:?}");
            assert!(identity.current_login.eq_ignore_ascii_case(expected.trim()), "unexpected identity: {identity:?}");
        }
        if let Some(previous) = &previous_identity {
            assert_eq!(&identity, previous, "reconnecting must preserve the Windows identity");
        }
        assert_transaction_rollback(&mut client).await;
        previous_identity = Some(identity);
        drop(client);
    }
}

#[cfg(windows)]
fn windows_credentials_params() -> (String, String, String) {
    let user = std::env::var("DBX_LIVE_SQLSERVER_WINDOWS_USER").expect("DBX_LIVE_SQLSERVER_WINDOWS_USER");
    let password = std::env::var("DBX_LIVE_SQLSERVER_WINDOWS_PASSWORD").expect("DBX_LIVE_SQLSERVER_WINDOWS_PASSWORD");
    let params = windows_auth_params().replacen("sqlserverAuth=windows", "sqlserverAuth=windows-credentials", 1);
    (user, password, params)
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "requires SQL Server authorizing the explicit Windows account and a trusted TLS certificate"]
async fn live_sqlserver_windows_credentials_authentication_uses_supplied_identity() {
    let endpoint = Endpoint::from_env();
    let (user, password, params) = windows_credentials_params();
    let mut client = endpoint.connect(&user, &password, Some(&params)).await;
    assert!(connection_encrypted(&mut client).await, "Windows credentials authentication must use TLS");
    let identity = login_identity(&mut client).await;
    assert!(matches!(identity.auth_scheme.as_str(), "NTLM" | "KERBEROS"), "unexpected identity: {identity:?}");
    assert_ne!(identity.auth_scheme, "SQL");
    assert!(identity.original_login.eq_ignore_ascii_case(&user), "supplied Windows account was not used: {identity:?}");
    assert!(identity.current_login.eq_ignore_ascii_case(&user), "supplied Windows account was not used: {identity:?}");
    assert_transaction_rollback(&mut client).await;
}

#[cfg(windows)]
#[tokio::test]
async fn live_sqlserver_windows_credentials_rejects_disabled_encryption() {
    let error = native::connect_with_port_explicit(
        "127.0.0.1",
        1433,
        true,
        "ignored",
        "ignored",
        None,
        Some("sqlserverAuth=windows-credentials;encrypt=false"),
        Duration::from_secs(2),
    )
    .await
    .err()
    .expect("encrypt=false must be rejected before connecting");
    assert!(error.contains("requires TLS encryption"), "unexpected encryption rejection: {error}");
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "requires a SQL Server rejecting the supplied explicit Windows account"]
async fn live_sqlserver_windows_credentials_reject_invalid_account() {
    let endpoint = Endpoint::from_env();
    let (_, _, params) = windows_credentials_params();
    let invalid_user = format!("DBX_INVALID\\{}", uuid::Uuid::new_v4().simple());
    let result = native::connect_with_port_explicit(
        &endpoint.host,
        endpoint.port,
        endpoint.port_explicit,
        &invalid_user,
        "invalid-password",
        Some(&endpoint.database),
        Some(&params),
        Duration::from_secs(15),
    )
    .await;
    assert!(result.is_err(), "invalid explicit Windows credentials must not authenticate");
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "requires a SQL Server presenting an untrusted or self-signed certificate"]
async fn live_sqlserver_windows_authentication_rejects_untrusted_certificate() {
    let endpoint = Endpoint::from_env();
    let result = native::connect_with_port_explicit(
        &endpoint.host,
        endpoint.port,
        endpoint.port_explicit,
        "",
        "",
        Some(&endpoint.database),
        Some("sqlserverAuth=windows"),
        Duration::from_secs(15),
    )
    .await;
    let error = result.err().expect("default Windows authentication must reject an untrusted server certificate");
    let lower = error.to_ascii_lowercase();
    assert!(
        lower.contains("cert") || lower.contains("tls") || lower.contains("unknownissuer") || lower.contains("invalid"),
        "expected certificate verification failure without fallback, got: {error}"
    );
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "requires a SQL Server / TDS endpoint that does not support TLS (set DBX_LIVE_SQLSERVER_NO_TLS_HOST/PORT)"]
async fn live_sqlserver_windows_authentication_rejects_server_without_tls() {
    let host = std::env::var("DBX_LIVE_SQLSERVER_NO_TLS_HOST")
        .or_else(|_| std::env::var("DBX_LIVE_SQLSERVER_HOST"))
        .expect("DBX_LIVE_SQLSERVER_NO_TLS_HOST or DBX_LIVE_SQLSERVER_HOST");
    let port: u16 = std::env::var("DBX_LIVE_SQLSERVER_NO_TLS_PORT")
        .or_else(|_| std::env::var("DBX_LIVE_SQLSERVER_PORT"))
        .unwrap_or_else(|_| "1433".to_owned())
        .parse()
        .expect("valid port");
    for params in ["sqlserverAuth=windows", "sqlserverAuth=windows;trustServerCertificate=true"] {
        let result = native::connect_with_port_explicit(
            &host,
            port,
            true,
            "",
            "",
            Some("tempdb"),
            Some(params),
            Duration::from_secs(10),
        )
        .await;
        assert!(result.is_err(), "Windows authentication must fail when the server does not support TLS ({params})");
    }
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PASSWORD for SQL authentication"]
async fn live_sqlserver_sql_authentication_default_and_explicit() {
    let endpoint = Endpoint::from_env();
    let user = std::env::var("DBX_LIVE_SQLSERVER_USER").unwrap_or_else(|_| "sa".to_owned());
    let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").expect("DBX_LIVE_SQLSERVER_PASSWORD");
    let mut previous_identity = None;
    for params in [None, Some("sqlserverAuth=sql")] {
        for _ in 0..2 {
            let mut client = endpoint.connect(&user, &password, params).await;
            let identity = login_identity(&mut client).await;
            assert_eq!(identity.auth_scheme, "SQL");
            if let Some(previous) = &previous_identity {
                assert_eq!(&identity, previous, "default, explicit SQL authentication and reconnects must agree");
            }
            assert_transaction_rollback(&mut client).await;
            previous_identity = Some(identity);
            drop(client);
        }
    }
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "requires valid SQL credentials and an endpoint rejecting the current Windows account, such as Linux SQL Server without AD"]
async fn live_sqlserver_rejected_windows_identity_does_not_fall_back_to_valid_sql_credentials() {
    let endpoint = Endpoint::from_env();
    let user = std::env::var("DBX_LIVE_SQLSERVER_USER").unwrap_or_else(|_| "sa".to_owned());
    let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").expect("DBX_LIVE_SQLSERVER_PASSWORD");
    let mut sql_client = endpoint.connect(&user, &password, Some("sqlserverAuth=sql")).await;
    assert_eq!(login_identity(&mut sql_client).await.auth_scheme, "SQL");
    drop(sql_client);

    // A password fallback would succeed because these SQL credentials were just verified.
    // This rejection test does not demonstrate a successful Windows-authenticated login.
    let params = windows_auth_params();
    let result = native::connect_with_port_explicit(
        &endpoint.host,
        endpoint.port,
        endpoint.port_explicit,
        &user,
        &password,
        Some(&endpoint.database),
        Some(&params),
        Duration::from_secs(15),
    )
    .await;
    assert!(result.is_err(), "the rejected Windows identity must not fall back to the valid SQL credentials");

    // Exclude an unavailable endpoint as the reason the Windows attempt failed.
    let mut sql_client = endpoint.connect(&user, &password, Some("sqlserverAuth=sql")).await;
    assert_eq!(login_identity(&mut sql_client).await.auth_scheme, "SQL");
}
