//! Live Microsoft Entra sign-in against Azure SQL. Needs DBX_LIVE_AZURE_SQL_HOST and
//! DBX_LIVE_AZURE_SQL_DATABASE for a database the accounts below can read.

use dbx_core::db::sqlserver;
use std::time::{Duration, Instant};

/// Connects and returns `SUSER_SNAME()`, the identity SQL Server actually sees.
async fn signed_in_login(user: &str, authentication: &str) -> String {
    let host = std::env::var("DBX_LIVE_AZURE_SQL_HOST").expect("DBX_LIVE_AZURE_SQL_HOST");
    let database = std::env::var("DBX_LIVE_AZURE_SQL_DATABASE").expect("DBX_LIVE_AZURE_SQL_DATABASE");
    let params = format!("authentication={authentication}");
    let mut client = sqlserver::connect_with_port_explicit(
        &host,
        1433,
        true,
        user,
        "",
        Some(&database),
        Some(&params),
        Duration::from_secs(30),
    )
    .await
    .unwrap_or_else(|error| panic!("connect as {user:?} with {authentication}: {error}"));
    let result = sqlserver::execute_query(&mut client, "SELECT SUSER_SNAME() AS login").await.expect("query the login");
    result.rows[0][0].as_str().expect("login name").to_owned()
}

fn azure_cli_account() -> String {
    let output = std::process::Command::new("az")
        .args(["account", "show", "--query", "user.name", "--output", "tsv"])
        .output()
        .expect("run az");
    String::from_utf8(output.stdout).expect("az output").trim().to_owned()
}

#[tokio::test]
#[ignore = "requires `az login`; run again after `az login` as another account to check that DBX follows the switch"]
async fn live_sqlserver_entra_default_uses_the_current_azure_cli_account() {
    for _ in 0..2 {
        let expected = azure_cli_account();
        let login = signed_in_login("", "ActiveDirectoryDefault").await;
        assert!(login.eq_ignore_ascii_case(&expected), "signed in as {login}, but az is signed in as {expected}");
    }
}

#[tokio::test]
#[ignore = "opens the browser; needs DBX_LIVE_AZURE_SQL_USER, and DBX_LIVE_AZURE_SQL_USER_2 for a second account"]
async fn live_sqlserver_entra_interactive_keeps_each_account_separate() {
    let first = std::env::var("DBX_LIVE_AZURE_SQL_USER").expect("DBX_LIVE_AZURE_SQL_USER");
    let login = signed_in_login(&first, "ActiveDirectoryInteractive").await;
    assert!(login.eq_ignore_ascii_case(&first), "signed in as {login}, expected {first}");

    if let Ok(second) = std::env::var("DBX_LIVE_AZURE_SQL_USER_2") {
        // Opens the browser again: the first account's session must not be reused for the second.
        let login = signed_in_login(&second, "ActiveDirectoryInteractive").await;
        assert!(login.eq_ignore_ascii_case(&second), "signed in as {login}, expected {second}");
    }

    // Back to the first account: its cached session is reused without the browser.
    let started = Instant::now();
    let login = signed_in_login(&first, "ActiveDirectoryInteractive").await;
    assert!(login.eq_ignore_ascii_case(&first), "signed in as {login}, expected {first}");
    assert!(started.elapsed() < Duration::from_secs(20), "the first account's session was not reused");
}
