//! Opt-in live check for server-level triggers. It creates one disabled DDL
//! trigger, one encrypted disabled DDL trigger, and drops both again.
use dbx_driver_sqlserver as native;
use native::SqlServerServerTriggerDefinitionStatus as Status;
use std::time::Duration;

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD pointing at a disposable SQL Server"]
async fn live_sqlserver_server_triggers_are_listed_with_state_events_and_definition() {
    let host = std::env::var("DBX_LIVE_SQLSERVER_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port: u16 = std::env::var("DBX_LIVE_SQLSERVER_PORT").ok().and_then(|value| value.parse().ok()).unwrap_or(1433);
    let username = std::env::var("DBX_LIVE_SQLSERVER_USER").unwrap_or_else(|_| "sa".to_string());
    let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").expect("DBX_LIVE_SQLSERVER_PASSWORD");
    let mut client = native::connect(&host, port, &username, &password, Some("master"), None, Duration::from_secs(15))
        .await
        .expect("connect to SQL Server");

    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let plain = format!("dbx_eval_plain_{suffix}");
    let encrypted = format!("dbx_eval_encrypted_{suffix}");
    let mut setup = Vec::new();
    for (name, option) in [(&plain, ""), (&encrypted, "WITH ENCRYPTION")] {
        // Both statements are separate batches: CREATE TRIGGER must come first in its own.
        for sql in [
            format!(
                "CREATE TRIGGER [{name}] ON ALL SERVER {option} FOR CREATE_DATABASE, DDL_LOGIN_EVENTS AS SET NOCOUNT ON;"
            ),
            format!("DISABLE TRIGGER [{name}] ON ALL SERVER;"),
        ] {
            setup.push(native::execute_simple_batch_with_max_rows(&mut client, &sql, Some(1)).await.map(|_| ()));
        }
    }

    let support = native::get_server_object_support(&mut client).await;
    let listed = native::list_server_triggers(&mut client).await;
    let plain_definition = native::get_server_trigger_definition(&mut client, &plain).await;
    let encrypted_definition = native::get_server_trigger_definition(&mut client, &encrypted).await;
    let missing = native::get_server_trigger_definition(&mut client, "dbx_eval_missing").await;

    for name in [&plain, &encrypted] {
        let sql = format!(
            "IF EXISTS (SELECT 1 FROM sys.server_triggers WHERE name = N'{name}') DROP TRIGGER [{name}] ON ALL SERVER;"
        );
        native::execute_simple_batch_with_max_rows(&mut client, &sql, Some(1)).await.expect("drop test trigger");
    }

    for result in setup {
        result.expect("create test trigger");
    }
    assert!(support.expect("support").server_triggers);
    let listed = listed.expect("list_server_triggers");
    assert!(listed.can_view_definitions);
    let trigger = listed.triggers.iter().find(|trigger| trigger.name == plain).expect("trigger listed");
    assert!(!trigger.enabled);
    assert_eq!(trigger.events, ["CREATE_DATABASE", "DDL_LOGIN_EVENTS"]);
    let plain_definition = plain_definition.expect("plain definition");
    assert_eq!(plain_definition.status, Status::Available);
    assert!(plain_definition.definition.expect("definition text").contains("CREATE TRIGGER"));
    assert_eq!(encrypted_definition.expect("encrypted definition").status, Status::Encrypted);
    assert_eq!(missing.expect("missing definition").status, Status::NotFound);
}
