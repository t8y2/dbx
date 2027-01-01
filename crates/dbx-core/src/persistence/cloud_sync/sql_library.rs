//! A catalog describes names, not SQL text. Bind the confirmation to the
//! response bytes and use a strong HTTP validator for every overwrite.
use super::{
    describe_sync_snapshot, snapshot_file, DesktopSettings, SyncSelection, SyncSnapshot, SyncSnapshotCatalog,
    WebDavClient, WebDavConfig, WebDavSyncSummary, SNAPSHOT_SCHEMA_VERSION,
};
use reqwest::{header, Method, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const LIBRARY_SUFFIX: &str = ".sql-library.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WebDavSqlRevision {
    Missing,
    Present { etag: Option<String>, digest: String },
}

fn strong_etag(tag: &str) -> bool {
    // Exactly one quoted opaque tag. Never send a wildcard, list, or weak tag
    // from a caller as an If-Match precondition.
    tag.strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .is_some_and(|s| s.bytes().all(|b| b == b'!' || (b'#'..=b'~').contains(&b)))
}

fn sql_selection(selection: &SyncSelection) -> bool {
    [
        &selection.connections,
        &selection.connection_secrets,
        &selection.tunnel_profiles,
        &selection.tunnel_secrets,
        &selection.desktop_settings,
        &selection.editor_settings,
        &selection.ai_configs,
    ]
    .iter()
    .all(|ids| ids.as_ref().is_some_and(Vec::is_empty))
        // Omitted when serializing a snapshot. Plugin data is stored only
        // inside encrypted_secrets, which is never valid in a SQL library.
        && selection.plugin_ui_storage.as_ref().is_none_or(Vec::is_empty)
        && selection.sidebar_layout == Some(false)
        && selection.pinned_tree_node_ids == Some(false)
        && !selection.include_secrets
        && !selection.sync_credentials
        && selection.saved_sql_folders.is_some()
        && selection.saved_sql_files.is_some()
}

fn validate_snapshot(snapshot: &SyncSnapshot) -> Result<(), String> {
    // Check the actual data too. Selection metadata can hide non-SQL settings
    // from the catalog and is not proof of what the transfer contains.
    if snapshot.schema_version != SNAPSHOT_SCHEMA_VERSION
        || !snapshot.selection.as_ref().is_some_and(sql_selection)
        || !snapshot.connections.is_empty()
        || snapshot.mqtt_subscriptions.as_ref().is_some_and(|v| !v.is_empty())
        || snapshot.tunnel_profiles.as_ref().is_some_and(|v| !v.is_empty())
        || snapshot.encrypted_secrets.is_some()
        || snapshot.sidebar_layout.is_some()
        || !snapshot.pinned_tree_node_ids.is_empty()
        || snapshot.desktop_settings != DesktopSettings::default()
        || snapshot.editor_settings.as_ref().is_some_and(|v| !v.as_object().is_some_and(|o| o.is_empty()))
    {
        return Err("Expected a SQL-only WebDAV snapshot".into());
    }
    Ok(())
}

impl WebDavClient {
    // Older clients omit the revision. They must not be able to fall back to
    // unconditional transfers against the dedicated library resource.
    pub(super) fn require_regular_path(&self) -> Result<(), String> {
        if self.remote_url(&self.remote_path())?.path().ends_with(LIBRARY_SUFFIX) {
            return Err("A confirmed WebDAV SQL library revision is required".into());
        }
        Ok(())
    }

    fn sql_library_client(config: WebDavConfig) -> Result<Self, String> {
        // A redirect can change the resource to which a validator applies.
        let client = Self::with_redirects(config, reqwest::redirect::Policy::none());
        let base = client.remote_url("")?;
        let url = client.remote_url(&client.remote_path())?;
        if !matches!(base.scheme(), "http" | "https")
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
            || url.origin() != base.origin()
            || !url.path().starts_with(base.path())
            || !url.path().ends_with(LIBRARY_SUFFIX)
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("Expected the separate SQL library path".into());
        }
        Ok(client)
    }

    async fn library_response(
        &self,
        expected: Option<&WebDavSqlRevision>,
    ) -> Result<Option<(SyncSnapshot, WebDavSyncSummary, WebDavSqlRevision)>, String> {
        let remote_path = self.remote_path();
        let mut request = self.request(Method::GET, &remote_path)?.header(header::CACHE_CONTROL, "no-cache");
        if let Some(WebDavSqlRevision::Present { etag: Some(tag), .. }) = expected {
            if !strong_etag(tag) {
                return Err("Invalid WebDAV ETag".into());
            }
            request = request.header(header::IF_MATCH, tag);
        }
        let response = request.send().await.map_err(|e| e.to_string())?;
        let status = response.status();
        if status == StatusCode::NOT_FOUND && expected.is_none() {
            return Ok(None);
        }
        if status != StatusCode::OK {
            return Err(format!("WebDAV download failed with HTTP {status}"));
        }
        let mut tags = response.headers().get_all(header::ETAG).iter();
        let etag = tags.next().and_then(|h| h.to_str().ok()).filter(|s| strong_etag(s)).map(str::to_owned);
        if tags.next().is_some() {
            return Err("Ambiguous WebDAV ETag".into());
        }
        let bytes = snapshot_file::read_response(response).await?;
        let revision = WebDavSqlRevision::Present { etag, digest: format!("{:x}", Sha256::digest(&bytes)) };
        if expected.is_some_and(|confirmed| *confirmed != revision) {
            return Err("The WebDAV SQL library changed after confirmation".into());
        }
        let snapshot = snapshot_file::decode(&bytes)?;
        validate_snapshot(&snapshot)?;
        let summary = WebDavSyncSummary {
            remote_path,
            bytes: bytes.len(),
            exported_at: Some(snapshot.exported_at.clone()),
            app_version: Some(snapshot.app_version.clone()),
        };
        Ok(Some((snapshot, summary, revision)))
    }

    pub async fn inspect_sql_library(config: WebDavConfig) -> Result<SyncSnapshotCatalog, String> {
        let client = Self::sql_library_client(config)?;
        let Some((snapshot, _, revision)) = client.library_response(None).await? else {
            return Ok(SyncSnapshotCatalog {
                sql_library_revision: Some(WebDavSqlRevision::Missing),
                ..SyncSnapshotCatalog::default()
            });
        };
        let mut catalog = describe_sync_snapshot(&snapshot, None)?;
        catalog.sql_library_revision = Some(revision);
        Ok(catalog)
    }

    pub async fn upload_snapshot(
        config: WebDavConfig,
        snapshot: &SyncSnapshot,
        confirmed: Option<&WebDavSqlRevision>,
    ) -> Result<WebDavSyncSummary, String> {
        let Some(confirmed) = confirmed else {
            return Self::new(config).put_snapshot(snapshot).await;
        };
        validate_snapshot(snapshot)?;
        let condition = match confirmed {
            WebDavSqlRevision::Missing => (header::IF_NONE_MATCH, "*"),
            WebDavSqlRevision::Present { etag: Some(tag), .. } if strong_etag(tag) => (header::IF_MATCH, tag.as_str()),
            _ => return Err("A strong ETag is required to replace a WebDAV SQL library".into()),
        };
        Self::sql_library_client(config)?.put_snapshot_with_condition(snapshot, Some(condition)).await
    }

    pub async fn download_snapshot(
        config: WebDavConfig,
        confirmed: Option<&WebDavSqlRevision>,
        selection: Option<&SyncSelection>,
    ) -> Result<(SyncSnapshot, WebDavSyncSummary), String> {
        let Some(confirmed) = confirmed else {
            return Self::new(config).get_snapshot().await;
        };
        if !matches!(confirmed, WebDavSqlRevision::Present { .. }) || !selection.is_some_and(sql_selection) {
            return Err("A confirmed SQL-only WebDAV download is required".into());
        }
        let client = Self::sql_library_client(config)?;
        let (snapshot, summary, _) =
            client.library_response(Some(confirmed)).await?.ok_or("Missing WebDAV SQL library")?;
        Ok((snapshot, summary))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    fn snapshot(sql: &str) -> SyncSnapshot {
        serde_json::from_value(serde_json::json!({
            "schemaVersion": SNAPSHOT_SCHEMA_VERSION, "exportedAt":"2026-01-01", "appVersion":"1.0",
            "connections":[], "tunnelProfiles":[], "mqttSubscriptions":[], "pinnedTreeNodeIds":[],
            "savedSql":{"folders":[],"files":[{"id":"one","connectionId":"demo","database":"db",
                "name":"example","sql":sql,"createdAt":"2026-01-01","updatedAt":"2026-01-01"}]},
            "desktopSettings": DesktopSettings::default(),
            "selection":{"connections":[], "connectionSecrets":[], "tunnelProfiles":[], "tunnelSecrets":[],
                "desktopSettings":[], "editorSettings":[], "aiConfigs":[], "sidebarLayout":false,
                "pinnedTreeNodeIds":false,"syncCredentials":false,"savedSqlFiles":["one"],"savedSqlFolders":[]}
        }))
        .unwrap()
    }

    // One reply per operation. A final 412 must not cause an unconditional retry.
    async fn server(replies: Vec<(u16, &'static str, String)>) -> (WebDavConfig, tokio::task::JoinHandle<Vec<String>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let worker = tokio::spawn(async move {
            let mut requests = Vec::new();
            for (status, tag, body) in replies {
                let (socket, _) =
                    tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept()).await.unwrap().unwrap();
                let mut stream = BufReader::new(socket);
                let mut headers = String::new();
                let mut size = 0usize;
                loop {
                    let mut line = String::new();
                    assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':') {
                        if key.eq_ignore_ascii_case("content-length") {
                            size = value.trim().parse().unwrap();
                        }
                    }
                    headers.push_str(&line);
                }
                stream.read_exact(&mut vec![0u8; size]).await.unwrap();
                requests.push(headers);
                let etag = if tag.is_empty() { String::new() } else { format!("ETag: {tag}\r\n") };
                let redirect = if status / 100 == 3 { "Location: /other.sql-library.json\r\n" } else { "" };
                let response = format!(
                    "HTTP/1.1 {status} Test\r\n{etag}{redirect}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(response.as_bytes()).await.unwrap();
            }
            requests
        });
        (
            WebDavConfig {
                endpoint,
                username: None,
                password: None,
                remote_path: Some("backup.sql-library.json".into()),
                user_agent: None,
            },
            worker,
        )
    }

    #[tokio::test]
    async fn conditional_writes_never_retry_after_precondition_failures() {
        let original = snapshot("SELECT 1");
        for (status, header) in [(404, "if-none-match: *"), (200, "if-match: \"v1\"")] {
            let (config, requests) =
                server(vec![(status, "\"v1\"", serde_json::to_string(&original).unwrap()), (412, "", String::new())])
                    .await;
            let revision =
                WebDavClient::inspect_sql_library(config.clone()).await.unwrap().sql_library_revision.unwrap();
            let error = WebDavClient::upload_snapshot(config, &original, Some(&revision)).await.unwrap_err();
            assert!(error.contains("412"));
            let requests = requests.await.unwrap();
            assert!(requests[1].starts_with("PUT "));
            assert!(requests[1].to_lowercase().contains(header));
        }
    }

    #[tokio::test]
    async fn successful_conditional_create_and_replace() {
        let original = snapshot("SELECT 1");
        for (revision, status) in [
            (WebDavSqlRevision::Missing, 201),
            (WebDavSqlRevision::Present { etag: Some("\"v1\"".into()), digest: "a".repeat(64) }, 200),
            (WebDavSqlRevision::Present { etag: Some("\"v1\"".into()), digest: "a".repeat(64) }, 204),
        ] {
            let (config, requests) = server(vec![(status, "", String::new())]).await;
            WebDavClient::upload_snapshot(config, &original, Some(&revision)).await.unwrap();
            assert!(requests.await.unwrap()[0].starts_with("PUT "));
        }
    }

    #[tokio::test]
    async fn conditional_transfers_reject_pending_multistatus_and_redirects() {
        let original = snapshot("SELECT 1");
        for status in [202, 207, 307, 308] {
            let reply = (status, "", String::new());
            let (config, requests) = server(vec![reply.clone(), reply]).await;
            let check = WebDavClient::inspect_sql_library(config.clone()).await.unwrap_err();
            let write =
                WebDavClient::upload_snapshot(config, &original, Some(&WebDavSqlRevision::Missing)).await.unwrap_err();
            assert!(check.contains(&status.to_string()), "{check}");
            assert!(write.contains(&status.to_string()), "{write}");
            let requests = requests.await.unwrap();
            assert!(requests[0].starts_with("GET /backup.sql-library.json "));
            assert!(requests[1].starts_with("PUT /backup.sql-library.json "));
        }
    }

    #[tokio::test]
    async fn same_catalog_with_different_sql_cannot_be_applied_even_if_server_ignores_if_match() {
        let original = snapshot("SELECT 1");
        let replacement = snapshot("SELECT 2");
        let (config, requests) = server(vec![
            (200, "\"v1\"", serde_json::to_string(&original).unwrap()),
            (200, "\"v1\"", serde_json::to_string(&replacement).unwrap()),
        ])
        .await;
        let info = WebDavClient::inspect_sql_library(config.clone()).await.unwrap();
        let error =
            WebDavClient::download_snapshot(config, info.sql_library_revision.as_ref(), original.selection.as_ref())
                .await
                .unwrap_err();
        assert!(error.contains("changed"));
        let requests = requests.await.unwrap();
        assert!(requests[1].starts_with("GET "));
        assert!(requests[1].to_lowercase().contains("if-match: \"v1\""));
    }

    #[tokio::test]
    async fn weak_or_missing_etag_allows_only_a_digest_verified_read() {
        let original = snapshot("SELECT 1");
        for tag in ["W/\"v1\"", ""] {
            let response = (200, tag, serde_json::to_string(&original).unwrap());
            let (config, requests) = server(vec![response.clone(), response]).await;
            let info = WebDavClient::inspect_sql_library(config.clone()).await.unwrap();
            let revision = info.sql_library_revision.as_ref();
            let err = WebDavClient::upload_snapshot(config.clone(), &original, revision).await.unwrap_err();
            assert!(err.contains("strong ETag"));
            let (result, _) =
                WebDavClient::download_snapshot(config, revision, original.selection.as_ref()).await.unwrap();
            assert_eq!(result.saved_sql.files[0].sql, "SELECT 1");
            assert!(!requests.await.unwrap()[1].to_lowercase().contains("if-match"));
        }
    }

    #[tokio::test]
    async fn mixed_payload_hidden_by_empty_selection_is_rejected_before_apply() {
        let mut mixed = snapshot("SELECT 1");
        mixed.editor_settings = Some(serde_json::json!({"theme":"other"}));
        let bytes = serde_json::to_string(&mixed).unwrap();
        let revision =
            WebDavSqlRevision::Present { etag: None, digest: format!("{:x}", Sha256::digest(bytes.as_bytes())) };
        let (config, requests) = server(vec![(200, "", bytes.clone()), (200, "", bytes)]).await;
        assert!(WebDavClient::inspect_sql_library(config.clone()).await.is_err());
        let err = WebDavClient::download_snapshot(config, Some(&revision), mixed.selection.as_ref()).await.unwrap_err();
        assert!(err.contains("SQL-only"));
        requests.await.unwrap();
    }

    #[tokio::test]
    async fn reserved_library_path_cannot_fall_back_to_ordinary_backup_on_missing_revision() {
        let original = snapshot("SELECT 1");
        let (mut config, requests) =
            server(vec![(201, "", String::new()), (200, "", serde_json::to_string(&original).unwrap())]).await;
        let upload = WebDavClient::upload_snapshot(config.clone(), &original, None).await.unwrap_err();
        let download = WebDavClient::download_snapshot(config.clone(), None, None).await.unwrap_err();
        assert!(upload.contains("revision"));
        assert!(download.contains("revision"));
        config.remote_path = Some("snapshot.json".into());
        WebDavClient::upload_snapshot(config.clone(), &original, None).await.unwrap();
        WebDavClient::download_snapshot(config, None, None).await.unwrap();
        assert!(requests.await.unwrap().iter().all(|headers| headers.contains(" /snapshot.json ")));
    }

    #[tokio::test]
    async fn download_rejects_broad_restore_selection_and_a_replaced_version() {
        let original = snapshot("SELECT 1");
        let body = serde_json::to_string(&original).unwrap();
        let (config, requests) = server(vec![(200, "\"v1\"", body.clone()), (200, "\"v2\"", body)]).await;
        let info = WebDavClient::inspect_sql_library(config.clone()).await.unwrap();
        let revision = info.sql_library_revision.as_ref();
        let mut broad = original.selection.clone().unwrap();
        broad.connections = None;
        for selection in [None, Some(&broad)] {
            let error = WebDavClient::download_snapshot(config.clone(), revision, selection).await.unwrap_err();
            assert!(error.contains("SQL-only"));
        }
        let error = WebDavClient::download_snapshot(config, revision, original.selection.as_ref()).await.unwrap_err();
        assert!(error.contains("changed"));
        requests.await.unwrap();
    }

    #[test]
    fn validators_reject_wildcards_lists_and_weak_tags() {
        for invalid in ["*", "a", "W/\"v1\"", "\"a\", \"b\"", "\"a\r\nb\"", "\"unclosed"] {
            assert!(!strong_etag(invalid));
        }
        assert!(strong_etag("\"a,b\""));
    }
}
