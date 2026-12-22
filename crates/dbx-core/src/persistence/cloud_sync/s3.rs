//! S3-compatible object storage transport for file sync snapshots.
//!
//! Requests are signed with AWS Signature Version 4 (header-based). The
//! canonicalization follows the upstream `aws-sigv4` implementation used by
//! the AWS SDK for S3: the URI path is encoded exactly once and never
//! normalized, query parameters are sorted by their encoded key/value pairs,
//! header values are space-trimmed, and the signed `host` omits default ports.

use std::fmt::Write as _;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use quick_xml::events::Event;
use quick_xml::Reader as XmlReader;
use reqwest::{header, Client, Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{
    decrypt_text_with_secret, encrypt_text_with_secret, normalized_remote_path, snapshot_file,
    webdav_endpoint_uses_direct_connection, EncryptedSecretsBlob, SyncSnapshot,
};
use crate::storage::Storage;

const ALGORITHM: &str = "AWS4-HMAC-SHA256";
const SERVICE: &str = "s3";
const DEFAULT_REGION: &str = "us-east-1";
const X_AMZ_DATE: &str = "x-amz-date";
const X_AMZ_CONTENT_SHA256: &str = "x-amz-content-sha256";

/// SigV4 `UriEncode`: every byte except the RFC 3986 unreserved characters
/// (`A-Z a-z 0-9 - . _ ~`) is percent-encoded with uppercase hex digits.
const URI_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3Config {
    /// Service endpoint such as `https://s3.us-east-1.amazonaws.com`, a MinIO
    /// URL or an R2 account endpoint. Empty uses the AWS regional endpoint.
    #[serde(default)]
    pub endpoint: Option<String>,
    /// Signing region. Empty defaults to `us-east-1`; Cloudflare R2 uses `auto`.
    #[serde(default)]
    pub region: Option<String>,
    pub bucket: String,
    pub access_key_id: String,
    #[serde(default)]
    pub secret_access_key: Option<String>,
    /// Object key of the snapshot. `.zip` keys upload a ZIP snapshot.
    #[serde(default)]
    pub object_key: Option<String>,
    /// Address the bucket as `endpoint/bucket/key` instead of
    /// `bucket.endpoint/key`. Most self-hosted services (MinIO etc.) need it.
    #[serde(default)]
    pub force_path_style: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3SecretStatus {
    pub has_saved_secret: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3SyncSummary {
    pub bucket: String,
    pub object_key: String,
    pub bytes: usize,
    pub exported_at: Option<String>,
    pub app_version: Option<String>,
}

pub async fn s3_saved_secret_status(storage: &Storage, config: &S3Config) -> Result<S3SecretStatus, String> {
    Ok(S3SecretStatus {
        has_saved_secret: storage.load_webdav_password_blob(&s3_secret_account(config)).await?.is_some(),
    })
}

pub async fn save_s3_secret(storage: &Storage, config: &S3Config, secret_access_key: &str) -> Result<(), String> {
    let secret = storage.load_or_create_local_device_secret().await?;
    let blob = encrypt_text_with_secret(secret_access_key, &secret)?;
    let value = serde_json::to_value(blob).map_err(|e| e.to_string())?;
    storage.save_webdav_password_blob(&s3_secret_account(config), &value).await
}

pub async fn forget_s3_secret(storage: &Storage, config: &S3Config) -> Result<(), String> {
    storage.delete_webdav_password_blob(&s3_secret_account(config)).await
}

pub async fn resolve_s3_secret(storage: &Storage, config: &mut S3Config) -> Result<(), String> {
    if config.secret_access_key.as_deref().is_some_and(|secret| !secret.is_empty()) {
        return Ok(());
    }
    let Some(value) = storage.load_webdav_password_blob(&s3_secret_account(config)).await? else {
        return Ok(());
    };
    let blob: EncryptedSecretsBlob = serde_json::from_value(value).map_err(|e| e.to_string())?;
    let secret = storage.load_or_create_local_device_secret().await?;
    config.secret_access_key = Some(decrypt_text_with_secret(&blob, &secret)?);
    Ok(())
}

/// Saved secrets live in the shared sync-credential store (next to WebDAV
/// passwords and snippet tokens). A secret key belongs to an access key on an
/// endpoint, so bucket and object key are deliberately not part of the account.
fn s3_secret_account(config: &S3Config) -> String {
    let mut hasher = Sha256::new();
    hasher.update(config.endpoint.as_deref().unwrap_or("").trim().trim_end_matches('/').as_bytes());
    hasher.update(b"\n");
    hasher.update(config.access_key_id.trim().as_bytes());
    format!("s3-secret:{}", URL_SAFE_NO_PAD.encode(hasher.finalize()))
}

pub struct S3Client {
    http: Client,
    config: S3Config,
    region: String,
    endpoint: Url,
}

// macOS native-tls cannot negotiate TLS 1.3. Keep system and enterprise
// trust anchors local to this S3 client instead of changing every reqwest user.
#[cfg(any(target_os = "macos", test))]
fn macos_s3_tls(
    builder: reqwest::ClientBuilder,
    certs: Vec<rustls::pki_types::CertificateDer<'static>>,
) -> Result<reqwest::ClientBuilder, String> {
    let mut roots = rustls::RootCertStore::empty();
    // Like reqwest's native-roots backend, tolerate individual legacy certificates.
    roots.add_parsable_certificates(certs);
    if roots.is_empty() {
        return Err("No usable system trust anchors for S3 HTTPS".to_string());
    }
    let tls =
        rustls::ClientConfig::builder_with_provider(std::sync::Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .map_err(|error| format!("Failed to configure S3 TLS: {error}"))?
            .with_root_certificates(roots)
            .with_no_client_auth();
    Ok(builder.use_preconfigured_tls(tls))
}

impl S3Client {
    pub fn new(mut config: S3Config) -> Result<Self, String> {
        config.bucket = config.bucket.trim().to_string();
        config.access_key_id = config.access_key_id.trim().to_string();
        if config.bucket.is_empty() {
            return Err("S3 bucket is required".to_string());
        }
        if config.bucket.contains('/') {
            return Err("S3 bucket name must not contain '/'".to_string());
        }
        if config.access_key_id.is_empty() {
            return Err("S3 access key ID is required".to_string());
        }
        let region =
            config.region.as_deref().map(str::trim).filter(|value| !value.is_empty()).unwrap_or(DEFAULT_REGION);
        let region = region.to_string();
        let endpoint = parse_endpoint(config.endpoint.as_deref(), &region)?;
        let builder = Client::builder();
        #[cfg(target_os = "macos")]
        let builder = if endpoint.scheme() == "https" {
            macos_s3_tls(builder, rustls_native_certs::load_native_certs().certs)?
        } else {
            builder
        };
        let builder =
            if webdav_endpoint_uses_direct_connection(endpoint.as_str()) { builder.no_proxy() } else { builder };
        let http = builder.build().map_err(|e| format!("Failed to build S3 HTTP client: {e}"))?;
        Ok(Self { http, config, region, endpoint })
    }

    pub fn object_key(&self) -> String {
        normalized_remote_path(self.config.object_key.as_deref())
    }

    /// `HeadBucket` verifies the endpoint, credentials, signature and bucket.
    pub async fn test(&self) -> Result<(), String> {
        let response = self.send(Method::HEAD, None, Vec::new(), None).await?;
        let status = response.status();
        if status.is_success() {
            return Ok(());
        }
        Err(s3_error("S3 test", status, &response.text().await.unwrap_or_default()))
    }

    pub async fn put_snapshot(&self, snapshot: &SyncSnapshot) -> Result<S3SyncSummary, String> {
        let object_key = self.object_key();
        let (bytes, content_type) = snapshot_file::encode(snapshot, &object_key)?;
        let byte_count = bytes.len();
        let response = self.send(Method::PUT, Some(&object_key), bytes, Some(content_type)).await?;
        let status = response.status();
        if !status.is_success() {
            return Err(s3_error("S3 upload", status, &response.text().await.unwrap_or_default()));
        }
        Ok(S3SyncSummary {
            bucket: self.config.bucket.clone(),
            object_key,
            bytes: byte_count,
            exported_at: Some(snapshot.exported_at.clone()),
            app_version: Some(snapshot.app_version.clone()),
        })
    }

    pub async fn get_snapshot(&self) -> Result<(SyncSnapshot, S3SyncSummary), String> {
        let object_key = self.object_key();
        let response = self.send(Method::GET, Some(&object_key), Vec::new(), None).await?;
        let status = response.status();
        if !status.is_success() {
            return Err(s3_error("S3 download", status, &response.text().await.unwrap_or_default()));
        }
        let bytes = snapshot_file::read_response(response).await?;
        let snapshot = snapshot_file::decode(&bytes)?;
        let summary = S3SyncSummary {
            bucket: self.config.bucket.clone(),
            object_key,
            bytes: bytes.len(),
            exported_at: Some(snapshot.exported_at.clone()),
            app_version: Some(snapshot.app_version.clone()),
        };
        Ok((snapshot, summary))
    }

    async fn send(
        &self,
        method: Method,
        object_key: Option<&str>,
        body: Vec<u8>,
        content_type: Option<&str>,
    ) -> Result<reqwest::Response, String> {
        let secret = self
            .config
            .secret_access_key
            .as_deref()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "S3 secret access key is required".to_string())?;
        let url = self.url(object_key)?;
        let payload_hash = hex(&Sha256::digest(&body));
        let amz_date = Utc::now();
        let credentials = SigningCredentials {
            access_key_id: &self.config.access_key_id,
            secret_access_key: secret,
            region: &self.region,
            service: SERVICE,
        };
        let amz_date_value = format_amz_date(amz_date);
        let signed_headers = [
            (X_AMZ_CONTENT_SHA256.to_string(), payload_hash.clone()),
            (X_AMZ_DATE.to_string(), amz_date_value.clone()),
        ];
        let authorization =
            authorization(&credentials, amz_date, method.as_str(), &url, &signed_headers, &payload_hash)?;

        let mut request = self
            .http
            .request(method, url)
            .header(X_AMZ_CONTENT_SHA256, payload_hash)
            .header(X_AMZ_DATE, amz_date_value)
            .header(header::AUTHORIZATION, authorization);
        if let Some(content_type) = content_type {
            request = request.header(header::CONTENT_TYPE, content_type);
        }
        if !body.is_empty() {
            request = request.body(body);
        }
        request.send().await.map_err(|e| e.to_string())
    }

    fn url(&self, object_key: Option<&str>) -> Result<Url, String> {
        let bucket = &self.config.bucket;
        // A bucket prefix cannot be prepended to an IP literal host: Url
        // rejects `bucket.192.0.2.1` as an invalid IPv4 address. IP endpoints
        // (RustFS, MinIO without virtual hosting) must be addressed path-style.
        let endpoint_is_ip = matches!(self.endpoint.host(), Some(url::Host::Ipv4(_) | url::Host::Ipv6(_)));
        let path_style = self.config.force_path_style || endpoint_is_ip || !virtual_host_compatible_bucket(bucket);
        let mut url = self.endpoint.clone();
        if !path_style {
            let host = url.host_str().ok_or_else(|| "S3 endpoint must include a host".to_string())?;
            let host = format!("{bucket}.{host}");
            url.set_host(Some(&host)).map_err(|e| format!("Invalid S3 virtual-hosted endpoint: {e}"))?;
        }
        let mut path = url.path().trim_end_matches('/').to_string();
        if path_style {
            path.push('/');
            path.push_str(&uri_encode(bucket));
        }
        match object_key {
            Some(key) => {
                for segment in key.split('/') {
                    path.push('/');
                    path.push_str(&uri_encode(segment));
                }
            }
            None if path.is_empty() => path.push('/'),
            None => {}
        }
        url.set_path(&path);
        Ok(url)
    }
}

fn parse_endpoint(endpoint: Option<&str>, region: &str) -> Result<Url, String> {
    let endpoint = endpoint.map(str::trim).filter(|value| !value.is_empty());
    let endpoint = match endpoint {
        Some(endpoint) => endpoint.to_string(),
        None => format!("https://s3.{region}.amazonaws.com"),
    };
    let url = Url::parse(&endpoint).map_err(|e| format!("Invalid S3 endpoint: {e}"))?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("S3 endpoint must be an HTTP or HTTPS URL without credentials, query, or fragment".to_string());
    }
    Ok(url)
}

/// Mirrors the AWS SDK rule: only DNS-compatible bucket names without dots
/// are addressed virtual-hosted style (dots break TLS wildcard certificates).
fn virtual_host_compatible_bucket(bucket: &str) -> bool {
    (3..=63).contains(&bucket.len())
        && bucket.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        && !bucket.starts_with('-')
        && !bucket.ends_with('-')
}

fn uri_encode(value: &str) -> String {
    utf8_percent_encode(value, URI_ENCODE_SET).to_string()
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn format_amz_date(time: DateTime<Utc>) -> String {
    time.format("%Y%m%dT%H%M%SZ").to_string()
}

struct SigningCredentials<'a> {
    access_key_id: &'a str,
    secret_access_key: &'a str,
    region: &'a str,
    service: &'a str,
}

/// Signed host header value; default ports are omitted like hyper/reqwest do
/// on the wire (`Url::port` is `None` for a scheme's default port).
fn host_header(url: &Url) -> Result<String, String> {
    let host = url.host_str().ok_or_else(|| "S3 request URL must include a host".to_string())?;
    Ok(match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    })
}

fn canonical_query(url: &Url) -> String {
    let mut params = url.query_pairs().map(|(key, value)| (uri_encode(&key), uri_encode(&value))).collect::<Vec<_>>();
    params.sort();
    params.into_iter().map(|(key, value)| format!("{key}={value}")).collect::<Vec<_>>().join("&")
}

/// Trim surrounding spaces and collapse sequential spaces, as SigV4 requires.
fn canonical_header_value(value: &str) -> String {
    value.split(' ').filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ")
}

/// Returns `(canonical_request, signed_headers)`. `headers` must not contain
/// `host`; it is derived from the URL so the signature matches the wire value.
fn canonical_request(
    method: &str,
    url: &Url,
    headers: &[(String, String)],
    payload_hash: &str,
) -> Result<(String, String), String> {
    let mut canonical_headers = Vec::with_capacity(headers.len() + 1);
    canonical_headers.push(("host".to_string(), host_header(url)?));
    for (name, value) in headers {
        canonical_headers.push((name.to_ascii_lowercase(), canonical_header_value(value)));
    }
    canonical_headers.sort_by(|left, right| left.0.cmp(&right.0));
    let signed_headers = canonical_headers.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>().join(";");
    let mut request = String::new();
    request.push_str(method);
    request.push('\n');
    request.push_str(url.path());
    request.push('\n');
    request.push_str(&canonical_query(url));
    request.push('\n');
    for (name, value) in &canonical_headers {
        request.push_str(name);
        request.push(':');
        request.push_str(value);
        request.push('\n');
    }
    request.push('\n');
    request.push_str(&signed_headers);
    request.push('\n');
    request.push_str(payload_hash);
    Ok((request, signed_headers))
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts keys of any length");
    mac.update(data);
    mac.finalize().into_bytes().into()
}

fn signing_key(secret_access_key: &str, date: &str, region: &str, service: &str) -> [u8; 32] {
    let date_key = hmac_sha256(format!("AWS4{secret_access_key}").as_bytes(), date.as_bytes());
    let region_key = hmac_sha256(&date_key, region.as_bytes());
    let service_key = hmac_sha256(&region_key, service.as_bytes());
    hmac_sha256(&service_key, b"aws4_request")
}

fn authorization(
    credentials: &SigningCredentials<'_>,
    time: DateTime<Utc>,
    method: &str,
    url: &Url,
    headers: &[(String, String)],
    payload_hash: &str,
) -> Result<String, String> {
    let (canonical, signed_headers) = canonical_request(method, url, headers, payload_hash)?;
    let date = time.format("%Y%m%d").to_string();
    let scope = format!("{date}/{}/{}/aws4_request", credentials.region, credentials.service);
    let string_to_sign =
        format!("{ALGORITHM}\n{}\n{scope}\n{}", format_amz_date(time), hex(&Sha256::digest(canonical)));
    let key = signing_key(credentials.secret_access_key, &date, credentials.region, credentials.service);
    let signature = hex(&hmac_sha256(&key, string_to_sign.as_bytes()));
    Ok(format!(
        "{ALGORITHM} Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        credentials.access_key_id
    ))
}

/// Builds an error message from an S3 XML error body
/// (`<Error><Code>..</Code><Message>..</Message></Error>`); HEAD responses and
/// non-XML gateways fall back to the HTTP status alone.
fn s3_error(action: &str, status: StatusCode, body: &str) -> String {
    let mut code = None;
    let mut message = None;
    let mut reader = XmlReader::from_str(body);
    let mut current: Option<Vec<u8>> = None;
    loop {
        match reader.read_event() {
            Ok(Event::Start(start)) => current = Some(start.name().as_ref().to_vec()),
            Ok(Event::Text(text)) => {
                let value = text.unescape().map(|value| value.trim().to_string()).unwrap_or_default();
                match current.as_deref() {
                    Some(b"Code") if !value.is_empty() => code = Some(value),
                    Some(b"Message") if !value.is_empty() => message = Some(value),
                    _ => {}
                }
            }
            Ok(Event::End(_)) => current = None,
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    let mut error = format!("{action} failed with HTTP {status}");
    match (code, message) {
        (Some(code), Some(message)) => {
            let _ = write!(error, ": {code}: {message}");
        }
        (Some(detail), None) | (None, Some(detail)) => {
            let _ = write!(error, ": {detail}");
        }
        (None, None) => {}
    }
    error
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    const TEST_ACCESS_KEY: &str = "AKIDEXAMPLE";
    const TEST_SECRET_KEY: &str = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
    const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    fn suite_credentials() -> SigningCredentials<'static> {
        SigningCredentials {
            access_key_id: TEST_ACCESS_KEY,
            secret_access_key: TEST_SECRET_KEY,
            region: "us-east-1",
            service: "service",
        }
    }

    fn suite_time() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2015, 8, 30, 12, 36, 0).unwrap()
    }

    fn suite_headers() -> Vec<(String, String)> {
        vec![(X_AMZ_DATE.to_string(), "20150830T123600Z".to_string())]
    }

    // Vectors from the AWS SigV4 test suite shipped with aws-sigv4 1.5.1
    // (aws-signing-test-suite/v4/get-vanilla*).
    #[test]
    fn sigv4_matches_aws_suite_get_vanilla() {
        let url = Url::parse("https://example.amazonaws.com/").unwrap();
        let (canonical, signed) = canonical_request("GET", &url, &suite_headers(), EMPTY_SHA256).unwrap();
        assert_eq!(
            canonical,
            format!(
                "GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n{EMPTY_SHA256}"
            )
        );
        assert_eq!(signed, "host;x-amz-date");
        assert_eq!(
            authorization(&suite_credentials(), suite_time(), "GET", &url, &suite_headers(), EMPTY_SHA256).unwrap(),
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
        );
    }

    #[test]
    fn sigv4_matches_aws_suite_query_order_key_case() {
        let url = Url::parse("https://example.amazonaws.com/?Param2=value2&Param1=value1").unwrap();
        let (canonical, _) = canonical_request("GET", &url, &suite_headers(), EMPTY_SHA256).unwrap();
        assert!(canonical.starts_with("GET\n/\nParam1=value1&Param2=value2\n"));
        assert_eq!(
            authorization(&suite_credentials(), suite_time(), "GET", &url, &suite_headers(), EMPTY_SHA256).unwrap(),
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500"
        );
    }

    #[test]
    fn sigv4_trims_header_values_and_keeps_non_default_ports() {
        let url = Url::parse("http://127.0.0.1:9000/bucket").unwrap();
        let headers = vec![("X-Amz-Meta-Note".to_string(), "  a   b ".to_string())];
        let (canonical, signed) = canonical_request("HEAD", &url, &headers, EMPTY_SHA256).unwrap();
        assert!(canonical.contains("host:127.0.0.1:9000\nx-amz-meta-note:a b\n"));
        assert_eq!(signed, "host;x-amz-meta-note");
        let default_port = Url::parse("https://s3.amazonaws.com:443/").unwrap();
        assert_eq!(host_header(&default_port).unwrap(), "s3.amazonaws.com");
    }

    #[test]
    fn s3_tls_rejects_an_empty_trust_store() {
        assert!(macos_s3_tls(Client::builder(), Vec::new()).is_err());
        assert!(macos_s3_tls(Client::builder(), vec![vec![0_u8; 4].into()]).is_err());
    }

    #[test]
    fn s3_tls_accepts_system_roots_alongside_invalid_certificates() {
        let mut roots = rustls_native_certs::load_native_certs().certs;
        roots.push(vec![0_u8; 4].into());
        macos_s3_tls(Client::builder(), roots).unwrap().build().unwrap();
    }

    fn client(config: S3Config) -> S3Client {
        S3Client::new(config).unwrap()
    }

    fn config(endpoint: Option<&str>, bucket: &str, force_path_style: bool) -> S3Config {
        S3Config {
            endpoint: endpoint.map(str::to_string),
            region: None,
            bucket: bucket.to_string(),
            access_key_id: "AKID".to_string(),
            secret_access_key: Some("secret".to_string()),
            object_key: Some("DBX/sync/快照 a+b.json".to_string()),
            force_path_style,
        }
    }

    #[test]
    fn urls_cover_virtual_hosted_path_style_and_encoding() {
        let aws = client(config(None, "dbx-backup", false));
        assert_eq!(aws.url(None).unwrap().as_str(), "https://dbx-backup.s3.us-east-1.amazonaws.com/");
        assert_eq!(
            aws.url(Some(&aws.object_key())).unwrap().as_str(),
            "https://dbx-backup.s3.us-east-1.amazonaws.com/DBX/sync/%E5%BF%AB%E7%85%A7%20a%2Bb.json"
        );

        let minio = client(config(Some("http://127.0.0.1:9000/"), "dbx-backup", true));
        assert_eq!(minio.url(None).unwrap().as_str(), "http://127.0.0.1:9000/dbx-backup");
        assert_eq!(
            minio.url(Some("DBX/sync/snapshot.zip")).unwrap().as_str(),
            "http://127.0.0.1:9000/dbx-backup/DBX/sync/snapshot.zip"
        );

        // Dotted buckets fall back to path style to keep TLS hostnames valid.
        let dotted = client(config(Some("https://s3.example.com/base"), "my.bucket", false));
        assert_eq!(dotted.url(None).unwrap().as_str(), "https://s3.example.com/base/my.bucket");
    }

    #[test]
    fn ip_endpoints_use_path_style_without_force_path_style() {
        // Prefixing an IP literal with a bucket name is not a valid host:
        // `dbx-backup.192.168.1.10` fails to parse as an IPv4 address.
        let ipv4 = client(config(Some("http://192.168.1.10:9000"), "dbx-backup", false));
        assert_eq!(ipv4.url(None).unwrap().as_str(), "http://192.168.1.10:9000/dbx-backup");
        assert_eq!(
            ipv4.url(Some("DBX/sync/snapshot.json")).unwrap().as_str(),
            "http://192.168.1.10:9000/dbx-backup/DBX/sync/snapshot.json"
        );

        let ipv6 = client(config(Some("http://[::1]:9000"), "dbx-backup", false));
        assert_eq!(ipv6.url(None).unwrap().as_str(), "http://[::1]:9000/dbx-backup");
    }

    #[test]
    fn config_validation_rejects_unusable_settings() {
        assert!(S3Client::new(config(None, " ", false)).is_err());
        assert!(S3Client::new(config(None, "a/b", false)).is_err());
        assert!(S3Client::new(config(Some("ftp://example.com"), "bucket", false)).is_err());
        assert!(S3Client::new(config(Some("https://user:pass@example.com"), "bucket", false)).is_err());
        let mut missing_key = config(None, "bucket", false);
        missing_key.access_key_id = " ".to_string();
        assert!(S3Client::new(missing_key).is_err());
    }

    #[test]
    fn secret_account_ignores_bucket_and_trailing_slash() {
        let first = config(Some("https://s3.example.com/"), "one", false);
        let second = config(Some("https://s3.example.com"), "two", true);
        assert_eq!(s3_secret_account(&first), s3_secret_account(&second));
        let mut other_key = second.clone();
        other_key.access_key_id = "OTHER".to_string();
        assert_ne!(s3_secret_account(&first), s3_secret_account(&other_key));
        assert!(s3_secret_account(&first).starts_with("s3-secret:"));
    }

    fn live_config(bucket: &str, object_key: &str) -> Option<S3Config> {
        let endpoint = std::env::var("DBX_LIVE_S3_ENDPOINT").ok()?;
        Some(S3Config {
            endpoint: Some(endpoint),
            region: std::env::var("DBX_LIVE_S3_REGION").ok(),
            bucket: bucket.to_string(),
            access_key_id: std::env::var("DBX_LIVE_S3_ACCESS_KEY_ID").expect("DBX_LIVE_S3_ACCESS_KEY_ID"),
            secret_access_key: Some(
                std::env::var("DBX_LIVE_S3_SECRET_ACCESS_KEY").expect("DBX_LIVE_S3_SECRET_ACCESS_KEY"),
            ),
            object_key: Some(object_key.to_string()),
            force_path_style: true,
        })
    }

    fn live_snapshot() -> SyncSnapshot {
        SyncSnapshot {
            schema_version: super::super::SNAPSHOT_SCHEMA_VERSION,
            exported_at: "2026-11-29T00:00:00Z".to_string(),
            app_version: "s3-live-test".to_string(),
            connections: Vec::new(),
            mqtt_subscriptions: Some(Vec::new()),
            tunnel_profiles: Some(Vec::new()),
            sidebar_layout: None,
            pinned_tree_node_ids: vec!["节点 a+b".to_string()],
            saved_sql: Default::default(),
            desktop_settings: Default::default(),
            editor_settings: Some(serde_json::json!({"theme": "dark"})),
            encrypted_secrets: None,
            selection: None,
        }
    }

    /// Round-trips JSON and ZIP snapshots against a real S3-compatible server
    /// (MinIO, R2, AWS...) and checks that a wrong secret is rejected.
    #[tokio::test]
    #[ignore = "requires an S3-compatible endpoint configured by DBX_LIVE_S3_* variables with buckets DBX_LIVE_S3_BUCKET and DBX_LIVE_S3_DOTTED_BUCKET"]
    async fn live_s3_round_trips_json_and_zip_snapshots() {
        let bucket = std::env::var("DBX_LIVE_S3_BUCKET").expect("DBX_LIVE_S3_BUCKET");
        let snapshot = live_snapshot();
        for (bucket, key) in [
            (bucket.clone(), "DBX/sync/快照 a+b.json".to_string()),
            (bucket.clone(), "DBX/sync/snapshot.zip".to_string()),
            (
                std::env::var("DBX_LIVE_S3_DOTTED_BUCKET").expect("DBX_LIVE_S3_DOTTED_BUCKET"),
                "snapshot.json".to_string(),
            ),
        ] {
            let client = S3Client::new(live_config(&bucket, &key).unwrap()).unwrap();
            client.test().await.unwrap();
            let uploaded = client.put_snapshot(&snapshot).await.unwrap();
            let (restored, downloaded) = client.get_snapshot().await.unwrap();
            assert_eq!(serde_json::to_value(&restored).unwrap(), serde_json::to_value(&snapshot).unwrap());
            assert_eq!(uploaded.bytes, downloaded.bytes);
            assert_eq!(downloaded.object_key, key);
        }

        let mut wrong = live_config(&bucket, "DBX/sync/snapshot.json").unwrap();
        wrong.secret_access_key = Some("definitely-wrong".to_string());
        let error = S3Client::new(wrong).unwrap().put_snapshot(&snapshot).await.unwrap_err();
        assert!(error.contains("403") && error.contains("SignatureDoesNotMatch"), "{error}");

        let missing = S3Client::new(live_config(&bucket, "DBX/sync/missing.json").unwrap()).unwrap();
        let error = missing.get_snapshot().await.unwrap_err();
        assert!(error.contains("404") && error.contains("NoSuchKey"), "{error}");
    }

    #[test]
    fn s3_errors_include_xml_code_and_message() {
        let body = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match.</Message></Error>";
        assert_eq!(
            s3_error("S3 upload", StatusCode::FORBIDDEN, body),
            "S3 upload failed with HTTP 403 Forbidden: SignatureDoesNotMatch: The request signature we calculated does not match."
        );
        assert_eq!(s3_error("S3 test", StatusCode::NOT_FOUND, ""), "S3 test failed with HTTP 404 Not Found");
    }
}
