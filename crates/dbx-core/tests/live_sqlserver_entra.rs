use dbx_core::db::sqlserver;
use std::time::Duration;

#[tokio::test]
#[ignore = "requires `az login` and DBX_LIVE_AZURE_SQL_HOST/DATABASE for an Azure SQL database the account can read"]
async fn live_sqlserver_entra_default_signs_in_with_the_azure_cli_account() {
    let host = std::env::var("DBX_LIVE_AZURE_SQL_HOST").expect("DBX_LIVE_AZURE_SQL_HOST");
    let database = std::env::var("DBX_LIVE_AZURE_SQL_DATABASE").expect("DBX_LIVE_AZURE_SQL_DATABASE");
    let mut client = sqlserver::connect_with_port_explicit(
        &host,
        1433,
        true,
        "",
        "",
        Some(&database),
        Some("authentication=ActiveDirectoryDefault"),
        Duration::from_secs(30),
    )
    .await
    .expect("connect with Microsoft Entra Default");

    let result = sqlserver::execute_query(&mut client, "SELECT SUSER_SNAME() AS login, DB_NAME() AS db")
        .await
        .expect("query the signed-in login");

    let login = result.rows[0][0].as_str().unwrap_or_default();
    assert!(login.contains('@'), "expected an Entra principal, got {login:?}");
    assert_eq!(result.rows[0][1], serde_json::json!(database));
}

#[tokio::test]
#[ignore = "opens the browser for Microsoft Entra sign-in; needs DBX_LIVE_AZURE_SQL_HOST/DATABASE and optionally DBX_LIVE_AZURE_SQL_USER"]
async fn live_sqlserver_entra_interactive_signs_in_through_the_browser() {
    let host = std::env::var("DBX_LIVE_AZURE_SQL_HOST").expect("DBX_LIVE_AZURE_SQL_HOST");
    let database = std::env::var("DBX_LIVE_AZURE_SQL_DATABASE").expect("DBX_LIVE_AZURE_SQL_DATABASE");
    let user = std::env::var("DBX_LIVE_AZURE_SQL_USER").unwrap_or_default();
    let connect = || {
        sqlserver::connect_with_port_explicit(
            &host,
            1433,
            true,
            &user,
            "",
            Some(&database),
            Some("authentication=ActiveDirectoryInteractive"),
            Duration::from_secs(30),
        )
    };
    let mut client = connect().await.expect("connect with Microsoft Entra Interactive");
    let result = sqlserver::execute_query(&mut client, "SELECT SUSER_SNAME() AS login")
        .await
        .expect("query the signed-in login");
    assert!(result.rows[0][0].as_str().unwrap_or_default().contains('@'), "expected an Entra principal");
    // The second connection must reuse the cached token instead of opening the browser again.
    let started = std::time::Instant::now();
    connect().await.expect("reconnect with the cached token");
    assert!(started.elapsed() < Duration::from_secs(20));
}
