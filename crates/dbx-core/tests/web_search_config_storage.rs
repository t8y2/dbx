use dbx_core::ai::web_search::{TavilyAuthMode, WebSearchConfig};
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::persistence::cloud_sync::{apply_sync_snapshot, build_sync_snapshot, ApplySnapshotOptions};

#[tokio::test]
async fn web_search_config_round_trips_and_clamps_limits() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();

    let defaults = storage.load_web_search_config().await.unwrap();
    assert!(!defaults.enabled);
    assert_eq!(defaults.providers.tavily.auth_mode, TavilyAuthMode::Keyless);
    assert_eq!(defaults.providers.tavily.endpoint, "https://api.tavily.com");
    assert_eq!(defaults.limits.max_results, 5);

    let mut config = WebSearchConfig::default();
    config.enabled = true;
    config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
    config.providers.tavily.api_key = "tvly-secret-key".to_string();
    config.limits.max_results = 99;
    config.limits.timeout_seconds = 1;
    storage.save_web_search_config(&config).await.unwrap();

    let loaded = storage.load_web_search_config().await.unwrap();
    assert!(loaded.enabled);
    assert_eq!(loaded.providers.tavily.api_key, "tvly-secret-key");
    assert_eq!(loaded.limits.max_results, 10, "limits are clamped on save/load");
    assert_eq!(loaded.limits.timeout_seconds, 5);

    // Reopening from disk must still recover the encrypted API key.
    drop(storage);
    let reopened = dbx_core::persistence::test_storage::open(&path).await.unwrap();
    let loaded_again = reopened.load_web_search_config().await.unwrap();
    assert_eq!(loaded_again.providers.tavily.api_key, "tvly-secret-key");
    assert!(loaded_again.enabled);
}

#[tokio::test]
async fn web_search_api_key_never_appears_in_settings_json() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();

    let mut config = WebSearchConfig::default();
    config.enabled = true;
    config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
    config.providers.tavily.api_key = "tvly-plaintext-must-not-leak".to_string();
    storage.save_web_search_config(&config).await.unwrap();

    let conn = rusqlite::Connection::open(&path).unwrap();
    let settings_json: String =
        conn.query_row("SELECT settings_json FROM app_settings WHERE id = 1", [], |row| row.get(0)).unwrap();
    assert!(settings_json.contains("web_search"), "{settings_json}");
    assert!(!settings_json.contains("tvly-plaintext-must-not-leak"), "api key leaked into settings JSON");

    let encrypted: Option<String> = conn
        .query_row(
            "SELECT secret_enc FROM connection_secrets WHERE connection_id = 'web_search' AND key = 'tavily.api_key'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let encrypted = encrypted.expect("api key must be persisted in the encrypted secret store");
    assert!(!encrypted.is_empty());
    assert!(!encrypted.contains("tvly-plaintext-must-not-leak"));
}

#[tokio::test]
async fn save_rejects_invalid_config_and_switching_to_keyless_clears_secret() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();

    let mut config = WebSearchConfig::default();
    config.enabled = true;
    config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
    config.providers.tavily.api_key = "tvly-key".to_string();
    config.providers.tavily.endpoint = "ftp://invalid.example".to_string();
    assert!(storage.save_web_search_config(&config).await.is_err());

    config.providers.tavily.endpoint = "https://api.tavily.com".to_string();
    config.providers.tavily.api_key = "   ".to_string();
    assert!(storage.save_web_search_config(&config).await.is_err(), "api_key mode requires a key");

    config.providers.tavily.api_key = "tvly-key".to_string();
    storage.save_web_search_config(&config).await.unwrap();
    assert_eq!(storage.load_web_search_config().await.unwrap().providers.tavily.api_key, "tvly-key");

    // Switching to keyless must clear the secret even if the form still
    // submits the now-hidden API key field.
    config.providers.tavily.auth_mode = TavilyAuthMode::Keyless;
    storage.save_web_search_config(&config).await.unwrap();
    let loaded = storage.load_web_search_config().await.unwrap();
    assert_eq!(loaded.providers.tavily.auth_mode, TavilyAuthMode::Keyless);
    assert!(loaded.providers.tavily.api_key.is_empty(), "keyless mode must not keep or return the API key");
    let conn = rusqlite::Connection::open(&path).unwrap();
    let secret_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM connection_secrets WHERE connection_id = 'web_search' AND key = 'tavily.api_key'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(secret_rows, 0, "switching to keyless must delete the stored secret");
}

#[tokio::test]
async fn status_is_secret_free_and_invalid_persisted_endpoint_is_not_rewritten() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();

    let mut config = WebSearchConfig::default();
    config.enabled = true;
    config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
    config.providers.tavily.api_key = "tvly-status-secret".to_string();
    config.providers.tavily.endpoint = "https://search.example.internal".to_string();
    storage.save_web_search_config(&config).await.unwrap();

    let status = storage.load_web_search_status().await.unwrap();
    assert!(status.enabled && status.configured && status.usable);
    let status_json = serde_json::to_string(&status).unwrap();
    assert!(!status_json.contains("tvly-status-secret"), "status must not carry secrets: {status_json}");

    // Corrupt the persisted endpoint behind the API's back: it must not be
    // silently rewritten to the public Tavily endpoint.
    let conn = rusqlite::Connection::open(&path).unwrap();
    let settings_json: String =
        conn.query_row("SELECT settings_json FROM app_settings WHERE id = 1", [], |row| row.get(0)).unwrap();
    let corrupted = settings_json.replace("https://search.example.internal", "ftp://broken.example");
    assert_ne!(settings_json, corrupted);
    conn.execute("UPDATE app_settings SET settings_json = ?1 WHERE id = 1", [corrupted]).unwrap();
    drop(conn);

    let loaded = storage.load_web_search_config().await.unwrap();
    assert_eq!(loaded.providers.tavily.endpoint, "ftp://broken.example");
    assert!(!loaded.is_usable());
    let status = storage.load_web_search_status().await.unwrap();
    assert!(status.enabled);
    assert!(!status.configured);
    assert!(!status.usable);
    assert!(dbx_core::ai::web_search::WebSearchService::new(&loaded).is_err());
}

#[tokio::test]
async fn saving_other_app_settings_preserves_web_search_config() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();

    let mut config = WebSearchConfig::default();
    config.enabled = true;
    config.providers.tavily.endpoint = "https://search.example.internal".to_string();
    storage.save_web_search_config(&config).await.unwrap();

    storage.save_password_hash("hash-value").await.unwrap();

    let loaded = storage.load_web_search_config().await.unwrap();
    assert!(loaded.enabled);
    assert_eq!(loaded.providers.tavily.endpoint, "https://search.example.internal");
}

#[tokio::test]
async fn two_storage_instances_keep_web_search_config_and_secret_consistent() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("dbx.db");
    let storage_a = dbx_core::persistence::test_storage::open(&path).await.unwrap();
    let storage_b = dbx_core::persistence::test_storage::open(&path).await.unwrap();

    let mut config = WebSearchConfig::default();
    config.enabled = true;
    config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
    config.providers.tavily.endpoint = "https://search-a.example.internal".to_string();
    config.providers.tavily.api_key = "tvly-key-a".to_string();
    storage_a.save_web_search_config(&config).await.unwrap();

    // Another process saving unrelated settings must not roll back the web
    // search config to a stale snapshot.
    storage_b.save_password_hash("hash-value").await.unwrap();
    let loaded = storage_a.load_web_search_config().await.unwrap();
    assert_eq!(loaded.providers.tavily.endpoint, "https://search-a.example.internal");
    assert_eq!(loaded.providers.tavily.api_key, "tvly-key-a");

    // A full update from the second instance is observed as one consistent pair.
    config.providers.tavily.endpoint = "https://search-b.example.internal".to_string();
    config.providers.tavily.api_key = "tvly-key-b".to_string();
    storage_b.save_web_search_config(&config).await.unwrap();
    let loaded = storage_a.load_web_search_config().await.unwrap();
    assert_eq!(loaded.providers.tavily.endpoint, "https://search-b.example.internal");
    assert_eq!(loaded.providers.tavily.api_key, "tvly-key-b");
}

#[tokio::test]
async fn stored_config_missing_endpoint_falls_back_to_disabled_without_reusing_key() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();

    let mut config = WebSearchConfig::default();
    config.enabled = true;
    config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
    config.providers.tavily.endpoint = "https://search.example.internal".to_string();
    config.providers.tavily.api_key = "tvly-orphan-key".to_string();
    storage.save_web_search_config(&config).await.unwrap();

    // Drop the endpoint field while leaving the encrypted key row in place.
    let conn = rusqlite::Connection::open(&path).unwrap();
    let settings_json: String =
        conn.query_row("SELECT settings_json FROM app_settings WHERE id = 1", [], |row| row.get(0)).unwrap();
    let mut settings: serde_json::Value = serde_json::from_str(&settings_json).unwrap();
    let tavily = settings.get_mut("web_search").and_then(|v| v.pointer_mut("/providers/tavily")).unwrap();
    let removed = tavily.as_object_mut().unwrap().remove("endpoint");
    assert!(removed.is_some());
    conn.execute(
        "UPDATE app_settings SET settings_json = ?1 WHERE id = 1",
        [serde_json::to_string(&settings).unwrap()],
    )
    .unwrap();
    drop(conn);

    let loaded = storage.load_web_search_config().await.unwrap();
    assert!(!loaded.enabled, "incomplete stored config must fall back to the disabled default");
    assert!(
        loaded.providers.tavily.api_key.is_empty(),
        "the old API key must not be paired with the public default endpoint"
    );
    assert!(!loaded.is_usable());
    let status = storage.load_web_search_status().await.unwrap();
    assert!(!status.usable);
    assert!(dbx_core::ai::web_search::WebSearchService::new(&loaded).is_err());
}

#[tokio::test]
async fn full_sync_restore_and_metadata_replacement_preserve_web_search_secret() {
    let directory = tempfile::tempdir().unwrap();
    let source = dbx_core::persistence::test_storage::open(&directory.path().join("source.db")).await.unwrap();
    let target = dbx_core::persistence::test_storage::open(&directory.path().join("target.db")).await.unwrap();

    // A default full snapshot has selection = None, which makes
    // apply_sync_snapshot treat connections with merge_connections = false and
    // prune connection_secrets not referenced by the incoming connections.
    let snapshot = build_sync_snapshot(&source, "test-version", None, None).await.unwrap();

    let mut config = WebSearchConfig::default();
    config.enabled = true;
    config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
    config.providers.tavily.endpoint = "https://search.example.internal".to_string();
    config.providers.tavily.api_key = "tvly-sync-kept-key".to_string();
    target.save_web_search_config(&config).await.unwrap();

    apply_sync_snapshot(&target, &snapshot, ApplySnapshotOptions::default()).await.unwrap();
    let loaded = target.load_web_search_config().await.unwrap();
    assert_eq!(loaded.providers.tavily.api_key, "tvly-sync-kept-key");
    assert!(loaded.is_usable());
    assert!(target.load_web_search_status().await.unwrap().usable);

    // Replacing the whole connection list with no connections runs the same
    // unreferenced-secret pruning.
    target.save_connection_metadata_preserving_secrets(&[]).await.unwrap();
    let loaded_again = target.load_web_search_config().await.unwrap();
    assert_eq!(loaded_again.providers.tavily.api_key, "tvly-sync-kept-key");
    assert!(loaded_again.is_usable());
}

#[tokio::test]
async fn non_empty_metadata_replacement_prunes_only_unreferenced_connection_secrets() {
    let directory = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&directory.path().join("dbx.db")).await.unwrap();

    let mut config = WebSearchConfig::default();
    config.enabled = true;
    config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
    config.providers.tavily.endpoint = "https://search.example.internal".to_string();
    config.providers.tavily.api_key = "tvly-non-empty-retained".to_string();
    storage.save_web_search_config(&config).await.unwrap();

    let kept: ConnectionConfig = serde_json::from_value(serde_json::json!({
        "id": "kept-conn",
        "name": "Kept Connection",
        "db_type": "sqlite",
        "host": ":memory:",
        "port": 0,
        "username": "",
        "password": "",
        "save_password": true
    }))
    .unwrap();
    storage.set_secret("kept-conn", "password", "kept-secret").await.unwrap();
    storage.set_secret("orphan-conn", "password", "orphan-secret").await.unwrap();
    storage.set_secret("ai_config.kept", "api_key", "ai-secret").await.unwrap();
    storage.set_secret("tunnel_profile.kept", "config", "tunnel-secret").await.unwrap();
    storage.set_secret("dbx.global", "local_device_secret", "global-secret").await.unwrap();

    // Non-empty retained_ids exercises the dynamic placeholder branch.
    storage.save_connection_metadata_preserving_secrets(&[kept]).await.unwrap();

    assert_eq!(storage.get_secret("kept-conn", "password").await.unwrap().as_deref(), Some("kept-secret"));
    assert_eq!(storage.get_secret("orphan-conn", "password").await.unwrap(), None);
    assert_eq!(storage.get_secret("ai_config.kept", "api_key").await.unwrap().as_deref(), Some("ai-secret"));
    assert_eq!(storage.get_secret("tunnel_profile.kept", "config").await.unwrap().as_deref(), Some("tunnel-secret"));
    assert_eq!(
        storage.get_secret("dbx.global", "local_device_secret").await.unwrap().as_deref(),
        Some("global-secret")
    );
    let loaded = storage.load_web_search_config().await.unwrap();
    assert_eq!(loaded.providers.tavily.api_key, "tvly-non-empty-retained");
    assert!(loaded.is_usable());
}
