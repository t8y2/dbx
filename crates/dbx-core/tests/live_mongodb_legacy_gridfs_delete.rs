//! Run against an auth-enabled MongoDB 4.4+ with DBX_MONGO_LEGACY_DUMP_TEST_HOST (host:port)
//! and DBX_LIVE_MONGODB_USER / DBX_LIVE_MONGODB_PASSWORD for a test administrator.
//! DBX_LIVE_MONGODB_AUTH_SOURCE defaults to admin. Build the MongoDB Agent JAR locally
//! or set DBX_LIVE_MONGODB_AGENT_JAR to its path, then run:
//! ```text
//! RUST_MIN_STACK=8388608 cargo test -p dbx-core --test live_mongodb_legacy_gridfs_delete -- --ignored
//! ```

use dbx_core::{
    connection::{AppState, PoolKind},
    db::{
        agent_driver::{AgentCapability, AgentDriverClient, AgentLaunchSpec},
        mongo_driver,
    },
    document_ops::delete_gridfs_bucket_core,
};
use futures::FutureExt;
use mongodb::{
    bson::{doc, Document},
    options::{ClientOptions, Credential},
    Client, Database,
};
use serde_json::json;
use std::{env, panic::AssertUnwindSafe, path::PathBuf};

#[tokio::test]
#[ignore = "requires a MongoDB test administrator and a built MongoDB Legacy Agent JAR"]
async fn legacy_gridfs_bucket_deletion_respects_collection_permissions() {
    let endpoint = env::var("DBX_MONGO_LEGACY_DUMP_TEST_HOST").expect("DBX_MONGO_LEGACY_DUMP_TEST_HOST");
    let mut options = ClientOptions::parse(format!("mongodb://{endpoint}")).await.unwrap();
    options.credential = Some(
        Credential::builder()
            .username(env::var("DBX_LIVE_MONGODB_USER").expect("DBX_LIVE_MONGODB_USER"))
            .password(env::var("DBX_LIVE_MONGODB_PASSWORD").expect("DBX_LIVE_MONGODB_PASSWORD"))
            .source(env::var("DBX_LIVE_MONGODB_AUTH_SOURCE").unwrap_or_else(|_| "admin".to_string()))
            .build(),
    );
    let admin = Client::with_options(options).unwrap();
    let db = admin.database(&format!("dbx_gridfs_{}", uuid::Uuid::new_v4().simple()));
    let outcome = AssertUnwindSafe(check_bucket_deletion(&db, &endpoint)).catch_unwind().await;

    // MongoDB retains users and roles after dropDatabase, including on a failed assertion.
    let user = db.run_command(doc! { "dropUser": "limited" }).await;
    let role = db.run_command(doc! { "dropRole": "limited" }).await;
    let database = db.drop().await;
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
    user.unwrap();
    role.unwrap();
    database.unwrap();
}

async fn check_bucket_deletion(db: &Database, endpoint: &str) {
    let database = db.name();
    let privileges = ["blocked.chunks", "ns not found.chunks", "partial.files"].map(|name| {
        doc! { "resource": { "db": database, "collection": name }, "actions": ["dropCollection"] }
    });
    db.run_command(doc! { "createRole": "limited", "privileges": privileges.to_vec(), "roles": [] }).await.unwrap();
    let password = uuid::Uuid::new_v4().simple().to_string();
    db.run_command(doc! { "createUser": "limited", "pwd": &password, "roles": ["limited"] }).await.unwrap();

    let jar = env::var_os("DBX_LIVE_MONGODB_AGENT_JAR").map(PathBuf::from).unwrap_or_else(|| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../agents/drivers/mongodb/build/libs/dbx-agent-mongodb.jar")
    });
    let mut agent =
        AgentDriverClient::spawn(AgentLaunchSpec::java_jar("java", jar.canonicalize().unwrap())).await.unwrap();
    agent.try_optional_handshake("test").await.unwrap();
    let strict_drop = agent.supports_capability(AgentCapability::MongoStrictDropCollection);
    let (host, port) = endpoint.rsplit_once(':').expect("host:port");
    let id = "legacy-gridfs-delete";
    let connection = json!({
        "id": id, "name": id, "db_type": "mongodb", "driver_profile": "mongodb-legacy",
        "host": host, "port": port.parse::<u16>().unwrap(), "database": database,
        "username": "limited", "password": password, "url_params": format!("authSource={database}")
    });
    agent.connect(json!({ "connection": connection })).await.unwrap();
    let files = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&files.path().join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    state.configs.write().await.insert(id.into(), serde_json::from_value(connection).unwrap());
    state
        .update_connection_pools(|pools| {
            pools.insert(id.into(), PoolKind::agent(agent));
        })
        .await;

    // The second collection is droppable. A mistaken second RPC would destroy the file contents.
    for bucket in ["blocked", "ns not found"] {
        let file_id =
            mongo_driver::upload_gridfs_file(db.client(), database, bucket, "sample", b"kept", None).await.unwrap();
        let error = delete_gridfs_bucket_core(&state, id, database, bucket).await.unwrap_err();
        if bucket == "ns not found" && !strict_drop {
            assert!(error.contains("Upgrade") && error.contains(bucket), "{error}");
        } else {
            assert!(error.contains(&format!("{bucket}.files")) && error.contains("not authorized"), "{error}");
            assert!(error.contains(&format!("Skipped {bucket}.chunks")), "{error}");
        }
        let data = mongo_driver::download_gridfs_file(db.client(), database, bucket, &file_id).await.unwrap();
        assert_eq!(data, b"kept");
    }

    mongo_driver::upload_gridfs_file(db.client(), database, "partial", "sample", b"kept", None).await.unwrap();
    let error = delete_gridfs_bucket_core(&state, id, database, "partial").await.unwrap_err();
    for detail in ["partially deleted", "partial.files", "partial.chunks", "not authorized"] {
        assert!(error.contains(detail), "{error}");
    }
    assert!(!db.list_collection_names().await.unwrap().iter().any(|name| name == "partial.files"));
    assert_eq!(db.collection::<Document>("partial.chunks").count_documents(doc! {}).await.unwrap(), 1);

    // Retry a partial deletion and a previously denied one, then repeat with both collections absent.
    db.run_command(doc! { "grantRolesToUser": "limited", "roles": ["readWrite"] }).await.unwrap();
    for bucket in ["partial", "blocked", "ns not found"] {
        if bucket == "ns not found" && !strict_drop {
            let error = delete_gridfs_bucket_core(&state, id, database, bucket).await.unwrap_err();
            assert!(error.contains("Upgrade"), "{error}");
            assert_eq!(db.collection::<Document>("ns not found.files").count_documents(doc! {}).await.unwrap(), 1);
            assert_eq!(db.collection::<Document>("ns not found.chunks").count_documents(doc! {}).await.unwrap(), 1);
            continue;
        }
        delete_gridfs_bucket_core(&state, id, database, bucket).await.unwrap();
        let prefix = format!("{bucket}.");
        assert!(!db.list_collection_names().await.unwrap().iter().any(|name| name.starts_with(&prefix)));
        delete_gridfs_bucket_core(&state, id, database, bucket).await.unwrap();
    }
}
