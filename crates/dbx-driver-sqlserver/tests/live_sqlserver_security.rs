//! Read-only: lists every security kind and opens the detail of the first items.
use dbx_driver_sqlserver as native;
use native::SqlServerSecurityKind as Kind;
use std::time::Duration;

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD pointing at a SQL Server"]
async fn live_sqlserver_reads_security_metadata() -> Result<(), String> {
    let database = std::env::var("DBX_LIVE_SQLSERVER_DATABASE").unwrap_or_else(|_| "master".to_string());
    let host = std::env::var("DBX_LIVE_SQLSERVER_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port = std::env::var("DBX_LIVE_SQLSERVER_PORT").ok().and_then(|value| value.parse().ok()).unwrap_or(1433);
    let user = std::env::var("DBX_LIVE_SQLSERVER_USER").unwrap_or_else(|_| "sa".to_string());
    let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").expect("DBX_LIVE_SQLSERVER_PASSWORD");
    let mut client =
        native::connect(&host, port, &user, &password, Some(&database), None, Duration::from_secs(15)).await?;

    for kind in [
        Kind::Logins,
        Kind::ServerRoles,
        Kind::Credentials,
        Kind::Users,
        Kind::DatabaseRoles,
        Kind::ApplicationRoles,
        Kind::Schemas,
    ] {
        let listing = native::list_security_items(&mut client, kind).await?;
        println!("{kind:?}: {} items, {:?}, limited={}", listing.items.len(), listing.unavailable, listing.limited);
        for item in listing.items.iter().take(20) {
            let detail = native::get_security_detail(&mut client, kind, &item.name).await?;
            assert_eq!(detail.name, item.name);
            assert!(!detail.ddl.is_empty());
            assert!(!detail.ddl.contains("HASHED"));
            if kind.is_database_principal() {
                let all = native::list_security_permissions(&mut client, kind, &item.name, None).await?;
                assert_eq!(all.unavailable, None);
                assert!(all.items.iter().all(|securable| !securable.permissions.is_empty()));
                let none =
                    native::list_security_permissions(&mut client, kind, &item.name, Some("no such'object")).await?;
                assert!(none.items.is_empty() && !none.truncated);
                println!("  {}: {} securables, truncated={}", item.name, all.items.len(), all.truncated);
            }
            if kind == Kind::Logins {
                let mut scan = native::SqlServerLoginMappingScan::start(&mut client, &item.name).await?;
                while !scan.advance(&mut client).await? {
                    assert!(!scan.take_stalled());
                }
                let mappings = scan.finish();
                for mapping in &mappings.items {
                    println!("  {} -> {}: {:?} {:?}", item.name, mapping.database, mapping.status, mapping.error);
                }
            }
        }
    }
    // An expected server error must leave the connection usable.
    native::test_connection(&mut client).await
}
