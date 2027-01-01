use dbx_core::ai::web_search::{
    ExaMcpAuthMode, TavilyAuthMode, WebSearchConfig, WebSearchProviderKind, WebSearchToggleMode,
};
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

    let mut config = WebSearchConfig { enabled: true, ..Default::default() };
    config.toggle_mode = WebSearchToggleMode::Sticky;
    config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
    config.providers.tavily.api_key = "tvly-secret-key".to_string();
    config.limits.max_results = 99;
    config.limits.timeout_seconds = 1;
    storage.save_web_search_config(&config).await.unwrap();

    let loaded = storage.load_web_search_config().await.unwrap();
    assert!(loaded.enabled);
    assert_eq!(loaded.toggle_mode, WebSearchToggleMode::Sticky);
    assert_eq!(loaded.providers.tavily.api_key, "tvly-secret-key");
    assert_eq!(loaded.limits.max_results, 10, "limits are clamped on save/load");
    assert_eq!(loaded.limits.timeout_seconds, 5);
    let status = storage.load_web_search_status().await.unwrap();
    assert_eq!(status.toggle_mode, WebSearchToggleMode::Sticky);

    // Reopening from disk must still recover the encrypted API key and mode.
    drop(storage);
    let reopened = dbx_core::persistence::test_storage::open(&path).await.unwrap();
    let loaded_again = reopened.load_web_search_config().await.unwrap();
    assert_eq!(loaded_again.providers.tavily.api_key, "tvly-secret-key");
    assert_eq!(loaded_again.toggle_mode, WebSearchToggleMode::Sticky);
    assert!(loaded_again.enabled);
}

#[tokio::test]
async fn web_search_api_key_never_appears_in_settings_json() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();

    let mut config = WebSearchConfig { enabled: true, ..Default::default() };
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

    let mut config = WebSearchConfig { enabled: true, ..Default::default() };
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

    let mut config = WebSearchConfig { enabled: true, ..Default::default() };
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

    let mut config = WebSearchConfig { enabled: true, ..Default::default() };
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

    let mut config = WebSearchConfig { enabled: true, ..Default::default() };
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

    let mut config = WebSearchConfig { enabled: true, ..Default::default() };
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

    let mut config = WebSearchConfig { enabled: true, ..Default::default() };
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

    let mut config = WebSearchConfig { enabled: true, ..Default::default() };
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

#[tokio::test]
async fn all_provider_secrets_round_trip_and_switching_keeps_inactive_secrets() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();

    let mut config = WebSearchConfig { enabled: true, ..Default::default() };
    config.active_provider = WebSearchProviderKind::ExaMcp;
    config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
    config.providers.tavily.api_key = "tvly-multi-key".to_string();
    config.providers.exa_mcp.auth_mode = ExaMcpAuthMode::ApiKey;
    config.providers.exa_mcp.endpoint = "https://mcp.exa.ai/custom".to_string();
    config.providers.exa_mcp.api_key = "exa-multi-key".to_string();
    config.providers.deepseek.api_key = "sk-multi-key".to_string();
    config.providers.searxng.endpoint = "http://searxng.internal:8080".to_string();
    storage.save_web_search_config(&config).await.unwrap();

    let loaded = storage.load_web_search_config().await.unwrap();
    assert_eq!(loaded.active_provider, WebSearchProviderKind::ExaMcp);
    assert_eq!(loaded.providers.tavily.api_key, "tvly-multi-key");
    assert_eq!(loaded.providers.exa_mcp.endpoint, "https://mcp.exa.ai/custom");
    assert_eq!(loaded.providers.exa_mcp.api_key, "exa-multi-key");
    assert_eq!(loaded.providers.deepseek.api_key, "sk-multi-key");
    assert_eq!(loaded.providers.searxng.endpoint, "http://searxng.internal:8080");
    assert!(loaded.is_usable());

    // No provider key may leak into settings JSON.
    let conn = rusqlite::Connection::open(&path).unwrap();
    let settings_json: String =
        conn.query_row("SELECT settings_json FROM app_settings WHERE id = 1", [], |row| row.get(0)).unwrap();
    for secret in ["tvly-multi-key", "exa-multi-key", "sk-multi-key"] {
        assert!(!settings_json.contains(secret), "secret {secret} leaked into settings JSON");
    }
    let secret_keys: Vec<String> = conn
        .prepare("SELECT key FROM connection_secrets WHERE connection_id = 'web_search' ORDER BY key")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(secret_keys, vec!["deepseek.api_key", "exa_mcp.api_key", "tavily.api_key"]);
    drop(conn);

    // Switching the active provider and saving again preserves the inactive
    // providers' credentials.
    let mut switched = loaded.clone();
    switched.active_provider = WebSearchProviderKind::DeepSeek;
    storage.save_web_search_config(&switched).await.unwrap();
    let loaded = storage.load_web_search_config().await.unwrap();
    assert_eq!(loaded.active_provider, WebSearchProviderKind::DeepSeek);
    assert_eq!(loaded.providers.tavily.api_key, "tvly-multi-key");
    assert_eq!(loaded.providers.exa_mcp.api_key, "exa-multi-key");
    assert_eq!(loaded.providers.deepseek.api_key, "sk-multi-key");
    assert!(loaded.is_usable());

    // Clearing one provider's mode only removes that provider's secret.
    let mut exa_anonymous = loaded.clone();
    exa_anonymous.providers.exa_mcp.auth_mode = ExaMcpAuthMode::Anonymous;
    storage.save_web_search_config(&exa_anonymous).await.unwrap();
    let loaded = storage.load_web_search_config().await.unwrap();
    assert!(loaded.providers.exa_mcp.api_key.is_empty());
    assert_eq!(loaded.providers.tavily.api_key, "tvly-multi-key");
    assert_eq!(loaded.providers.deepseek.api_key, "sk-multi-key");

    // SearXNG becomes usable once switched to with its persisted endpoint.
    let mut searxng = loaded.clone();
    searxng.active_provider = WebSearchProviderKind::SearXng;
    storage.save_web_search_config(&searxng).await.unwrap();
    let loaded = storage.load_web_search_config().await.unwrap();
    assert!(loaded.is_usable());
    assert_eq!(loaded.providers.searxng.endpoint, "http://searxng.internal:8080");
}

#[tokio::test]
async fn missing_or_corrupt_provider_settings_never_rebind_stored_secrets() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();

    let mut config = WebSearchConfig { enabled: true, ..Default::default() };
    config.active_provider = WebSearchProviderKind::DeepSeek;
    config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
    config.providers.tavily.endpoint = "https://tavily.example.internal".to_string();
    config.providers.tavily.api_key = "tvly-stored".to_string();
    config.providers.exa_mcp.auth_mode = ExaMcpAuthMode::ApiKey;
    config.providers.exa_mcp.endpoint = "https://exa.example.internal/mcp".to_string();
    config.providers.exa_mcp.api_key = "exa-stored".to_string();
    config.providers.deepseek.endpoint = "https://deepseek.example.internal".to_string();
    config.providers.deepseek.api_key = "sk-stored".to_string();
    storage.save_web_search_config(&config).await.unwrap();

    let write_web_search = |value: serde_json::Value| {
        let conn = rusqlite::Connection::open(&path).unwrap();
        let settings_json: String =
            conn.query_row("SELECT settings_json FROM app_settings WHERE id = 1", [], |row| row.get(0)).unwrap();
        let mut settings: serde_json::Value = serde_json::from_str(&settings_json).unwrap();
        settings["web_search"] = value;
        conn.execute(
            "UPDATE app_settings SET settings_json = ?1 WHERE id = 1",
            [serde_json::to_string(&settings).unwrap()],
        )
        .unwrap();
    };

    // Provider object omitted: default public endpoints are filled in, so the
    // old secrets must not be merged into them.
    write_web_search(serde_json::json!({
        "version": 1,
        "enabled": true,
        "activeProvider": "deepseek",
        "providers": {}
    }));
    let loaded = storage.load_web_search_config().await.unwrap();
    assert!(loaded.providers.tavily.api_key.is_empty());
    assert!(loaded.providers.exa_mcp.api_key.is_empty());
    assert!(loaded.providers.deepseek.api_key.is_empty());
    assert_eq!(loaded.providers.deepseek.endpoint, "https://api.deepseek.com");
    assert!(!loaded.is_usable());

    // `providers` omitted entirely.
    write_web_search(serde_json::json!({
        "version": 1,
        "enabled": true,
        "activeProvider": "deepseek"
    }));
    let loaded = storage.load_web_search_config().await.unwrap();
    assert!(loaded.providers.tavily.api_key.is_empty());
    assert!(loaded.providers.exa_mcp.api_key.is_empty());
    assert!(loaded.providers.deepseek.api_key.is_empty());
    assert!(!loaded.is_usable());

    // Invalid stored config falls back to the disabled default without keys.
    write_web_search(serde_json::json!({
        "version": 1,
        "enabled": true,
        "activeProvider": "deepseek",
        "providers": { "deepseek": { "endpoint": 123 } }
    }));
    let loaded = storage.load_web_search_config().await.unwrap();
    assert!(!loaded.enabled);
    assert!(loaded.providers.tavily.api_key.is_empty());
    assert!(loaded.providers.exa_mcp.api_key.is_empty());
    assert!(loaded.providers.deepseek.api_key.is_empty());
    assert!(!loaded.is_usable());

    // A legacy Tavily-only config still recovers the Tavily key and upgrades
    // the new providers to their defaults.
    write_web_search(serde_json::json!({
        "version": 1,
        "enabled": true,
        "activeProvider": "tavily",
        "providers": {
            "tavily": {
                "authMode": "api_key",
                "endpoint": "https://tavily.example.internal"
            }
        }
    }));
    let loaded = storage.load_web_search_config().await.unwrap();
    assert_eq!(loaded.providers.tavily.api_key, "tvly-stored");
    assert!(loaded.providers.exa_mcp.api_key.is_empty());
    assert!(loaded.providers.deepseek.api_key.is_empty());
    assert_eq!(loaded.providers.exa_mcp.endpoint, "https://mcp.exa.ai/mcp");
    assert_eq!(loaded.providers.deepseek.endpoint, "https://api.deepseek.com");
    assert_eq!(loaded.providers.searxng.endpoint, "");
    assert!(loaded.is_usable());
}

#[tokio::test]
async fn inactive_provider_custom_endpoint_and_secret_are_preserved_on_reload() {
    let directory = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&directory.path().join("dbx.db")).await.unwrap();

    let mut config = WebSearchConfig { enabled: true, ..Default::default() };
    config.active_provider = WebSearchProviderKind::Tavily;
    config.providers.deepseek.endpoint = "https://proxy.example".to_string();
    config.providers.deepseek.api_key = "sk-inactive".to_string();
    config.providers.exa_mcp.auth_mode = ExaMcpAuthMode::ApiKey;
    config.providers.exa_mcp.endpoint = "https://exa-proxy.example/mcp".to_string();
    config.providers.exa_mcp.api_key = "exa-inactive".to_string();
    storage.save_web_search_config(&config).await.unwrap();

    let loaded = storage.load_web_search_config().await.unwrap();
    assert!(loaded.is_usable());
    assert_eq!(loaded.providers.deepseek.endpoint, "https://proxy.example");
    assert_eq!(loaded.providers.deepseek.api_key, "sk-inactive");
    assert_eq!(loaded.providers.exa_mcp.endpoint, "https://exa-proxy.example/mcp");
    assert_eq!(loaded.providers.exa_mcp.api_key, "exa-inactive");
}

#[tokio::test]
async fn saving_other_provider_rejects_credentials_in_inactive_endpoints() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();

    // Baseline with existing plaintext settings and encrypted secrets.
    let mut baseline = WebSearchConfig { enabled: true, ..Default::default() };
    baseline.active_provider = WebSearchProviderKind::Tavily;
    baseline.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
    baseline.providers.tavily.api_key = "tvly-existing".to_string();
    baseline.providers.exa_mcp.auth_mode = ExaMcpAuthMode::ApiKey;
    baseline.providers.exa_mcp.endpoint = "https://mcp.exa.ai/custom".to_string();
    baseline.providers.exa_mcp.api_key = "exa-existing".to_string();
    storage.save_web_search_config(&baseline).await.unwrap();

    let read_db_state = || {
        let conn = rusqlite::Connection::open(&path).unwrap();
        let settings_json: String =
            conn.query_row("SELECT settings_json FROM app_settings WHERE id = 1", [], |row| row.get(0)).unwrap();
        let secret_rows: Vec<(String, String)> = conn
            .prepare("SELECT key, COALESCE(secret_enc, '') FROM connection_secrets WHERE connection_id = 'web_search' ORDER BY key")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        (settings_json, secret_rows)
    };
    let before = read_db_state();

    let cases = [
        (
            "Exa MCP",
            "example-secret-value",
            Box::new(|config: &mut WebSearchConfig| {
                config.providers.exa_mcp.endpoint = "https://mcp.exa.ai/mcp?exaApiKey=example-secret-value".to_string();
            }) as Box<dyn Fn(&mut WebSearchConfig)>,
        ),
        (
            "Exa MCP",
            "abcdefghijklmno",
            Box::new(|config: &mut WebSearchConfig| {
                config.providers.exa_mcp.endpoint = "https://mcp.exa.ai/mcp?q=Bearer+abcdefghijklmno".to_string();
            }),
        ),
        (
            "Tavily",
            "abcdefghijklmno",
            Box::new(|config: &mut WebSearchConfig| {
                config.providers.tavily.endpoint = "https://api.tavily.com?q=Bearer+abcdefghijklmno".to_string();
            }),
        ),
        (
            "DeepSeek",
            "deepseek-token-value",
            Box::new(|config: &mut WebSearchConfig| {
                config.providers.deepseek.endpoint =
                    "https://api.deepseek.com?access_token=deepseek-token-value".to_string();
            }),
        ),
        (
            "SearXNG",
            "hunter2",
            Box::new(|config: &mut WebSearchConfig| {
                config.providers.searxng.endpoint = "https://user:hunter2@searx.example.internal".to_string();
            }),
        ),
    ];

    for (provider, secret, mutate) in cases {
        let mut config = WebSearchConfig { enabled: true, ..Default::default() };
        config.active_provider = WebSearchProviderKind::Tavily;
        config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
        config.providers.tavily.api_key = "tvly-new-key-must-not-save".to_string();
        mutate(&mut config);

        let error = storage.save_web_search_config(&config).await.unwrap_err();
        assert!(error.contains(provider), "error should identify {provider}: {error}");
        assert!(!error.contains(secret), "error must not echo the credential: {error}");

        let after = read_db_state();
        assert_eq!(after.0, before.0, "rejected save must not change settings JSON for {provider}");
        assert_eq!(after.1, before.1, "rejected save must not change secret rows for {provider}");
    }

    // Empty inactive endpoints remain valid drafts and save normally.
    let mut empty_inactive = WebSearchConfig { enabled: true, ..Default::default() };
    empty_inactive.active_provider = WebSearchProviderKind::Tavily;
    empty_inactive.providers.tavily.auth_mode = TavilyAuthMode::Keyless;
    empty_inactive.providers.exa_mcp.endpoint = String::new();
    empty_inactive.providers.deepseek.endpoint = String::new();
    empty_inactive.providers.searxng.endpoint = String::new();
    storage.save_web_search_config(&empty_inactive).await.unwrap();
    let loaded = storage.load_web_search_config().await.unwrap();
    assert!(loaded.providers.exa_mcp.endpoint.is_empty());
    assert!(loaded.providers.deepseek.endpoint.is_empty());
    assert!(loaded.providers.searxng.endpoint.is_empty());
    assert!(loaded.is_usable());

    // Legitimate query values containing literal or escaped plus signs are
    // not mistaken for form-encoded whitespace.
    let mut plus_query = WebSearchConfig { enabled: true, ..Default::default() };
    plus_query.active_provider = WebSearchProviderKind::ExaMcp;
    plus_query.providers.exa_mcp.endpoint =
        "https://mcp.exa.ai/mcp?tools=web_search_exa+web_fetch_exa&version=c%2B%2B".to_string();
    storage.save_web_search_config(&plus_query).await.unwrap();
    let loaded = storage.load_web_search_config().await.unwrap();
    assert_eq!(
        loaded.providers.exa_mcp.endpoint,
        "https://mcp.exa.ai/mcp?tools=web_search_exa+web_fetch_exa&version=c%2B%2B"
    );
    assert!(loaded.is_usable());
}
