pub use dbx_platform::version::{base_version, is_newer_version, normalize_version, parse_version};

use serde::{Deserialize, Serialize};

const LATEST_JSON_GITHUB_PATH: &str = "https://github.com/t8y2/dbx/releases/latest/download/latest.json";
const LATEST_JSON_R2_PATH: &str = "releases/latest/latest.json";
const LATEST_JSON_STABLE_R2_PATH: &str = "releases/stable/latest.json";
const LATEST_JSON_BETA_R2_PATH: &str = "releases/beta/latest.json";
const LATEST_JSON_CNB_PATH: &str = "https://cnb.cool/dbxio.com/dbx/-/releases/latest/download/latest.json";
const LATEST_EN_NOTES_R2_PATH: &str = "changelog/latest-en.json";
const GITHUB_RELEASE_API_PREFIX: &str = "https://api.github.com/repos/t8y2/dbx/releases/tags/v";

fn default_promoted() -> bool {
    true
}

#[derive(Debug, Deserialize)]
pub struct TauriRelease {
    pub version: String,
    #[serde(default)]
    pub channel: UpdateChannel,
    #[serde(default)]
    pub release_tag: Option<String>,
    #[serde(default = "default_promoted")]
    pub is_promoted: bool,
    /// Beta build version this stable release was promoted from. A promoted
    /// build is not rebuilt, so the installed binary still carries it.
    #[serde(default)]
    pub promoted_from: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub jdbc_plugin: Option<JdbcPluginLatest>,
    #[serde(skip)]
    pub github: Option<GithubReleaseMetadata>,
    // 英文 release notes，由 R2 latest-en.json 填充（latest.json 不含此字段）。
    // 仅当用户界面非中文时拉取，build_update_info 优先用它作为 release_notes。
    #[serde(skip)]
    pub notes_en: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct JdbcPluginLatest {
    pub version: String,
    pub protocol_version: u32,
    pub url: String,
}

#[derive(Debug, Deserialize)]
pub struct GithubReleaseMetadata {
    pub name: Option<String>,
    pub html_url: Option<String>,
    pub body: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub portable_mode: bool,
    pub manual_update_only: bool,
    pub release_name: String,
    pub release_url: String,
    pub release_notes: String,
    pub channel: UpdateChannel,
    pub release_tag: String,
    pub is_promoted: bool,
    pub promoted_from: Option<String>,
}

pub async fn fetch_latest_release(locale: &str, source: crate::DownloadSource) -> Result<TauriRelease, String> {
    fetch_latest_release_for_channel(locale, source, UpdateChannel::Stable).await
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    #[default]
    Stable,
    Beta,
}

pub async fn fetch_latest_release_for_channel(
    locale: &str,
    source: crate::DownloadSource,
    channel: UpdateChannel,
) -> Result<TauriRelease, String> {
    let client = build_update_http_client()?;

    let candidates = update_check_candidates(source, channel);
    let mut release = fetch_first_accepted_release(&client, &candidates, channel).await?;
    let identity_version = release_identity_version(&release).to_string();
    if let Ok(github) = fetch_github_release_metadata(&client, &identity_version).await {
        release.github = Some(github);
    }
    // 非中文界面用户额外拉取英文 release notes；失败/版本不匹配则保持 None，上层回退中文。
    if !is_chinese_locale(locale) {
        if let Ok(notes_en) = fetch_latest_release_notes_en(&client, &identity_version).await {
            release.notes_en = Some(notes_en);
        }
    }
    Ok(release)
}

/// Manifests promoted before the Release moved to its stable tag publish the
/// stable base version in `version` but keep the beta tag in `release_tag`;
/// GitHub metadata and R2 release notes are both keyed by that tag.
fn release_identity_version(release: &TauriRelease) -> &str {
    release.release_tag.as_deref().unwrap_or(&release.version)
}

/// True when the manifest describes a beta: it says so in `channel`, or its
/// `version` carries a prerelease suffix. A promoted stable release keeps the
/// beta `release_tag` but its `version` is the plain base version, so this does
/// not misclassify it.
fn is_prerelease_release(release: &TauriRelease) -> bool {
    release.channel == UpdateChannel::Beta || version_has_prerelease_suffix(&release.version)
}

/// True when a version string carries a semver prerelease part (`1.2.3-alpha.1`).
/// Build metadata (`1.2.3+build.1`) is not a prerelease, so the part after `+`
/// is dropped before looking for the `-` separator.
fn version_has_prerelease_suffix(version: &str) -> bool {
    let normalized = normalize_version(version);
    let without_build = normalized.split('+').next().unwrap_or_default();
    without_build.contains('-')
}

/// A stable check only accepts a stable manifest; the beta channel accepts
/// anything, matching the long-standing behaviour (#17058).
fn channel_accepts_release(channel: UpdateChannel, release: &TauriRelease) -> bool {
    channel == UpdateChannel::Beta || !is_prerelease_release(release)
}

/// Fetch candidates in order and return the first manifest the requested
/// channel accepts.
///
/// The stable candidates fall back to channel-agnostic manifests
/// (`releases/latest/latest.json` and GitHub's latest release) when
/// `releases/stable/latest.json` cannot be fetched. Right after a beta is
/// published those manifests point at the beta, so a stable check could hand a
/// prerelease to someone who never opted in (#17058). The channel the manifest
/// declares is authoritative; a mismatch is skipped so later candidates, such
/// as the CNB mirror, are still tried. A manifest written before the `channel`
/// field existed would default to stable, so a prerelease `version` is skipped
/// as well. `version` (not `release_tag`) is what matters: a promoted stable
/// release keeps the beta tag while carrying its base version.
async fn fetch_first_accepted_release(
    client: &reqwest::Client,
    candidates: &[String],
    channel: UpdateChannel,
) -> Result<TauriRelease, String> {
    let mut errors = Vec::with_capacity(candidates.len());
    for url in candidates {
        match fetch_release_candidate(client, url).await {
            Ok(release) if channel_accepts_release(channel, &release) => return Ok(release),
            Ok(release) => errors.push(format!(
                "{url}: The update manifest resolved to a beta release ({}) although the stable channel was requested.",
                release.version
            )),
            Err(error) => errors.push(format!("{url}: {error}")),
        }
    }
    Err(format!("Failed to check updates: {}", errors.join("; ")))
}

async fn fetch_release_candidate(client: &reqwest::Client, url: &str) -> Result<TauriRelease, String> {
    let response = client
        .get(url)
        .header(reqwest::header::USER_AGENT, "dbx-update-checker")
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|error| error.to_string())?;
    response.json::<TauriRelease>().await.map_err(|error| format!("Failed to parse update response: {error}"))
}

fn update_check_candidates(source: crate::DownloadSource, channel: UpdateChannel) -> Vec<String> {
    let official = official_update_check_candidates(channel);
    let cnb = cnb_update_check_candidates(channel);
    // The selected source is always tried first; the other source stays as a fallback.
    match source {
        crate::DownloadSource::Official => official.into_iter().chain(cnb).collect(),
        crate::DownloadSource::Cnb => cnb.into_iter().chain(official).collect(),
    }
}

fn official_update_check_candidates(channel: UpdateChannel) -> Vec<String> {
    let r2_path = match channel {
        UpdateChannel::Stable => LATEST_JSON_STABLE_R2_PATH,
        UpdateChannel::Beta => LATEST_JSON_BETA_R2_PATH,
    };
    if matches!(channel, UpdateChannel::Beta) {
        vec![format!("{}{}", crate::R2_CDN_BASE, r2_path)]
    } else {
        vec![
            format!("{}{}", crate::R2_CDN_BASE, r2_path),
            format!("{}{LATEST_JSON_R2_PATH}", crate::R2_CDN_BASE),
            LATEST_JSON_GITHUB_PATH.to_string(),
        ]
    }
}

fn cnb_update_check_candidates(channel: UpdateChannel) -> Vec<String> {
    // CNB only mirrors stable releases; beta checks stay on the official R2 beta manifest.
    if matches!(channel, UpdateChannel::Beta) {
        Vec::new()
    } else {
        vec![LATEST_JSON_CNB_PATH.to_string()]
    }
}

// 拉取 R2 上的英文 release notes（仅最新版本）。version 必须与 latest.json 的 version 一致才采用，
// 防止 sync-changelog 尚未更新时拿到旧版本英文 notes。
async fn fetch_latest_release_notes_en(client: &reqwest::Client, expected_version: &str) -> Result<String, String> {
    let url = format!("{}{LATEST_EN_NOTES_R2_PATH}", crate::R2_CDN_BASE);
    let resp = client
        .get(&url)
        .header(reqwest::header::USER_AGENT, "dbx-update-checker")
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Failed to fetch English release notes: {e}"))?;
    let data: LatestEnNotes = resp.json().await.map_err(|e| format!("Failed to parse English release notes: {e}"))?;
    if normalize_version(&data.version) == normalize_version(expected_version) {
        Ok(data.notes)
    } else {
        Err(format!("English release notes version {} mismatch expected {}", data.version, expected_version))
    }
}

fn is_chinese_locale(locale: &str) -> bool {
    locale == "zh-CN" || locale == "zh-TW"
}

#[derive(Debug, Deserialize)]
struct LatestEnNotes {
    version: String,
    notes: String,
}

fn build_update_http_client() -> Result<reqwest::Client, String> {
    let mut builder =
        reqwest::Client::builder().timeout(std::time::Duration::from_secs(10)).user_agent("dbx-update-checker");

    if let Some(proxy_url) = system_proxy_url() {
        let proxy = reqwest::Proxy::all(&proxy_url).map_err(|e| format!("Invalid system proxy URL: {e}"))?;
        builder = builder.proxy(proxy);
    }

    builder.build().map_err(|e| format!("Failed to create HTTP client: {e}"))
}

pub use dbx_platform::proxy::system_proxy_url;

async fn fetch_github_release_metadata(
    client: &reqwest::Client,
    version: &str,
) -> Result<GithubReleaseMetadata, String> {
    let url = format!("{GITHUB_RELEASE_API_PREFIX}{}", normalize_version(version));
    client
        .get(url)
        .header(reqwest::header::USER_AGENT, "dbx-update-checker")
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("{e}"))?
        .json::<GithubReleaseMetadata>()
        .await
        .map_err(|e| format!("Failed to parse GitHub release response: {e}"))
}

pub fn build_update_info(release: TauriRelease, current_version: &str) -> UpdateInfo {
    let latest_version = normalize_version(&release.version);
    let update_available = is_channel_update_available(release.channel, &latest_version, current_version)
        && stable_release_advances_installed_build(&release, current_version);
    let github = release.github.as_ref();
    let release_notes = non_empty(release.notes_en.as_deref())
        .map(ToOwned::to_owned)
        .or_else(|| canonical_release_notes(release.notes.as_deref()))
        .or_else(|| github.and_then(|metadata| non_empty(metadata.body.as_deref())).map(ToOwned::to_owned))
        .unwrap_or_default();
    let release_name = github
        .and_then(|metadata| non_empty(metadata.name.as_deref()))
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("DBX v{latest_version}"));
    let release_tag = release.release_tag.unwrap_or_else(|| format!("v{latest_version}"));
    let release_url = github
        .and_then(|metadata| non_empty(metadata.html_url.as_deref()))
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("https://github.com/t8y2/dbx/releases/tag/{release_tag}"));
    UpdateInfo {
        update_available,
        portable_mode: false,
        manual_update_only: false,
        current_version: current_version.to_string(),
        release_name,
        release_url,
        release_notes,
        latest_version,
        channel: release.channel,
        release_tag,
        is_promoted: release.is_promoted,
        promoted_from: release.promoted_from,
    }
}

/// Whether downloading this stable release would actually move the user forward.
///
/// A promoted stable release is not rebuilt, so the installed binary keeps the
/// beta version it was published with while the stable manifest exposes the base
/// version. Downloading it is a no-op for that build and a downgrade for a
/// *later* beta of the same base. Someone running an older beta build still
/// needs the stable download (#15341), so the comparison is by version, not by
/// base version.
fn stable_release_advances_installed_build(release: &TauriRelease, current_version: &str) -> bool {
    if !release.is_promoted || release.channel != UpdateChannel::Stable {
        return true;
    }
    let Some(shipped) = shipped_beta_build(release) else {
        return true;
    };
    is_newer_version(&shipped, &normalize_version(current_version))
}

/// The prerelease build a promoted stable manifest says it ships.
///
/// Modern manifests name it in `promoted_from`; before a promotion moved to the
/// stable tag the beta tag sat in `release_tag` while `version` carried the base
/// version. Entries that belong to another base version cannot describe this
/// release — `release_tag_for_version` in `src-tauri` rejects that shape when it
/// creates tags — so they are ignored instead of suppressing an update. That
/// also means a manifest whose `version` moved to the next base while
/// `promoted_from` still names the previous one is treated as a fresh artifact:
/// re-offering it is the safe direction, and the alternative would hide a real
/// update behind a stale field.
fn shipped_beta_build(release: &TauriRelease) -> Option<String> {
    let advertised_base = base_version(&release.version);
    [release.promoted_from.as_deref(), release.release_tag.as_deref()]
        .into_iter()
        .flatten()
        .map(normalize_version)
        .find(|candidate| {
            !candidate.is_empty() && candidate.contains('-') && base_version(candidate) == advertised_base
        })
}

/// Whether `latest_version` is worth offering on `channel` compared to `current_version`.
///
/// This is pure channel arithmetic, so the Tauri updater's version comparator
/// can call it with nothing but two version strings. Suppressing the build that
/// a promoted stable release already ships needs `promoted_from`, so it lives in
/// [`build_update_info`]; that is also the gate the UI reads before it offers a
/// download. Ranking a base release above its own prerelease therefore stays
/// true here - a user on a *different* beta build of the same base version must
/// still get the stable build (#15341).
pub fn is_channel_update_available(channel: UpdateChannel, latest_version: &str, current_version: &str) -> bool {
    if is_newer_version(latest_version, current_version) {
        return true;
    }
    if matches!(channel, UpdateChannel::Beta) {
        // SemVer ranks `0.6.60-beta.N` below `0.6.60`. A user who explicitly
        // opts into beta must still be able to move from the stable build of
        // that base version to its beta builds.
        let latest = normalize_version(latest_version);
        let current = normalize_version(current_version);
        let latest_base = latest.split(['-', '+']).next().unwrap_or_default();
        let current_base = current.split(['-', '+']).next().unwrap_or_default();
        return latest.contains('-') && latest_base == current_base && !current.contains('-');
    }
    false
}

fn canonical_release_notes(notes: Option<&str>) -> Option<String> {
    let notes = non_empty(notes)?;
    // Tauri's generated updater notes are a transport fallback, not the curated release notes.
    if notes.starts_with("## What's Changed") || notes == "See the assets below to download and install." {
        return None;
    }
    Some(notes.to_owned())
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.and_then(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(value)
        }
    })
}

#[cfg(test)]
mod tests {
    use super::{
        build_update_info, channel_accepts_release, fetch_first_accepted_release, normalize_version,
        release_identity_version, GithubReleaseMetadata, TauriRelease, UpdateChannel,
    };

    #[test]
    fn parses_jdbc_plugin_metadata_from_latest_json() {
        let release: TauriRelease = serde_json::from_str(
            r#"{
              "version": "0.5.12",
              "jdbc_plugin": {
                "version": "0.1.3",
                "protocol_version": 1,
                "url": "https://github.com/t8y2/dbx/releases/latest/download/dbx-jdbc-plugin-latest.zip"
              },
              "platforms": {}
            }"#,
        )
        .unwrap();

        let jdbc = release.jdbc_plugin.unwrap();

        assert_eq!(jdbc.version, "0.1.3");
        assert_eq!(jdbc.protocol_version, 1);
        assert_eq!(jdbc.url, "https://github.com/t8y2/dbx/releases/latest/download/dbx-jdbc-plugin-latest.zip");
        assert_eq!(release.channel, UpdateChannel::Stable);
        assert!(release.is_promoted);
    }

    #[test]
    fn promoted_from_is_read_from_the_manifest_and_exposed_in_update_info() {
        let promoted: TauriRelease = serde_json::from_str(
            r#"{
              "version": "0.6.60",
              "channel": "stable",
              "release_tag": "v0.6.60",
              "is_promoted": true,
              "promoted_from": "0.6.60-beta.20261028.1",
              "platforms": {}
            }"#,
        )
        .unwrap();
        assert_eq!(
            build_update_info(promoted, "0.6.60-beta.20261028.1").promoted_from.as_deref(),
            Some("0.6.60-beta.20261028.1")
        );

        // Manifests written before promotions recorded their source stay valid.
        let legacy: TauriRelease = serde_json::from_str(r#"{ "version": "0.6.59", "platforms": {} }"#).unwrap();
        assert_eq!(build_update_info(legacy, "0.6.59").promoted_from, None);
    }

    #[test]
    fn update_info_prefers_github_release_metadata() {
        let release = TauriRelease {
            version: "0.5.3".to_string(),
            channel: UpdateChannel::Stable,
            release_tag: None,
            is_promoted: false,
            promoted_from: None,
            notes: Some("See the assets below to download and install.".to_string()),
            jdbc_plugin: None,
            github: Some(GithubReleaseMetadata {
                name: Some("DBX v0.5.3".to_string()),
                html_url: Some("https://github.com/t8y2/dbx/releases/tag/v0.5.3".to_string()),
                body: Some("### 新功能\n\n真实发布说明".to_string()),
            }),
            notes_en: None,
        };

        let info = build_update_info(release, "0.5.2");

        assert_eq!(info.release_name, "DBX v0.5.3");
        assert_eq!(info.release_url, "https://github.com/t8y2/dbx/releases/tag/v0.5.3");
        assert_eq!(info.release_notes, "### 新功能\n\n真实发布说明");
        assert!(!info.portable_mode);
    }

    #[test]
    fn update_info_prefers_english_notes_when_present() {
        // 非中文界面用户：notes_en 命中时优先于 GitHub 中文 body，应用内更新提示展示英文
        let release = TauriRelease {
            version: "0.5.3".to_string(),
            channel: UpdateChannel::Stable,
            release_tag: None,
            is_promoted: false,
            promoted_from: None,
            notes: Some("See the assets below to download and install.".to_string()),
            jdbc_plugin: None,
            github: Some(GithubReleaseMetadata {
                name: Some("DBX v0.5.3".to_string()),
                html_url: Some("https://github.com/t8y2/dbx/releases/tag/v0.5.3".to_string()),
                body: Some("### 新功能\n\n真实发布说明".to_string()),
            }),
            notes_en: Some("### New Features\n\nReal release notes".to_string()),
        };

        let info = build_update_info(release, "0.5.2");

        assert_eq!(info.release_notes, "### New Features\n\nReal release notes");
    }

    #[test]
    fn update_info_ignores_generated_notes_when_curated_notes_are_unavailable() {
        let release = TauriRelease {
            version: "0.5.3".to_string(),
            channel: UpdateChannel::Stable,
            release_tag: None,
            is_promoted: false,
            promoted_from: None,
            notes: Some("## What's Changed\n* generated item".to_string()),
            jdbc_plugin: None,
            github: None,
            notes_en: None,
        };

        let info = build_update_info(release, "0.5.2");

        assert_eq!(info.release_notes, "");
    }

    #[test]
    fn beta_release_url_uses_the_prerelease_tag_without_github_metadata() {
        let release = TauriRelease {
            version: "0.6.60-beta.20261028.1".to_string(),
            channel: UpdateChannel::Beta,
            release_tag: Some("v0.6.60-beta.20261028.1".to_string()),
            is_promoted: false,
            promoted_from: None,
            notes: None,
            jdbc_plugin: None,
            github: None,
            notes_en: None,
        };

        let info = build_update_info(release, "0.6.59");

        assert_eq!(info.release_url, "https://github.com/t8y2/dbx/releases/tag/v0.6.60-beta.20261028.1");
    }

    #[test]
    fn release_identity_follows_the_tag_of_a_promoted_beta() {
        let promoted = TauriRelease {
            version: "0.6.60".to_string(),
            channel: UpdateChannel::Stable,
            release_tag: Some("v0.6.60-beta.20261028.1".to_string()),
            is_promoted: true,
            promoted_from: None,
            notes: None,
            jdbc_plugin: None,
            github: None,
            notes_en: None,
        };
        // latest-en.json is keyed by the tag, so a promoted beta must not be matched by its base version.
        assert_eq!(normalize_version(release_identity_version(&promoted)), "0.6.60-beta.20261028.1");

        let legacy = TauriRelease { release_tag: None, ..promoted };
        assert_eq!(release_identity_version(&legacy), "0.6.60");
    }

    #[test]
    fn stable_channel_refuses_a_manifest_that_resolved_to_a_beta() {
        // #17058: the stable candidate list falls back to channel-agnostic
        // manifests that point at the newest release, which right after a beta
        // publish is the beta itself.
        let beta_manifest = |channel: UpdateChannel, version: &str| TauriRelease {
            version: version.to_string(),
            channel,
            release_tag: None,
            is_promoted: false,
            promoted_from: None,
            notes: None,
            jdbc_plugin: None,
            github: None,
            notes_en: None,
        };

        // Declared channel wins even when the version looks stable.
        assert!(!channel_accepts_release(UpdateChannel::Stable, &beta_manifest(UpdateChannel::Beta, "0.6.81")));
        // A manifest predating the `channel` field defaults to stable, so the
        // prerelease version must be refused on its own.
        assert!(!channel_accepts_release(
            UpdateChannel::Stable,
            &beta_manifest(UpdateChannel::Stable, "0.6.81-beta.20261214.1")
        ));
        // A plain stable manifest is still accepted.
        assert!(channel_accepts_release(UpdateChannel::Stable, &beta_manifest(UpdateChannel::Stable, "0.6.80")));
        // The beta channel keeps accepting betas.
        assert!(channel_accepts_release(
            UpdateChannel::Beta,
            &beta_manifest(UpdateChannel::Beta, "0.6.81-beta.20261214.1")
        ));
        // Build metadata is not a prerelease suffix.
        assert!(channel_accepts_release(
            UpdateChannel::Stable,
            &beta_manifest(UpdateChannel::Stable, "0.6.80+build.1")
        ));
    }

    #[tokio::test]
    async fn stable_check_skips_a_beta_candidate_and_accepts_the_next_stable_one() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for body in [
                r#"{"version":"0.6.81-beta.20261214.1","channel":"beta"}"#,
                r#"{"version":"0.6.80","channel":"stable"}"#,
            ] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0_u8; 4096];
                assert!(socket.read(&mut request).await.unwrap() > 0);
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });

        let client = reqwest::Client::builder().no_proxy().timeout(std::time::Duration::from_secs(10)).build().unwrap();
        let candidates = vec![format!("http://{address}/beta.json"), format!("http://{address}/stable.json")];
        let release = fetch_first_accepted_release(&client, &candidates, UpdateChannel::Stable).await.unwrap();
        assert_eq!(release.version, "0.6.80");
        server.await.unwrap();
    }

    #[test]
    fn promoted_stable_release_keeps_its_beta_tag_without_being_refused() {
        // A promoted stable release carries the plain base version but keeps the
        // beta tag it was published under; the stable channel must still accept it.
        let promoted = TauriRelease {
            version: "0.6.80".to_string(),
            channel: UpdateChannel::Stable,
            release_tag: Some("v0.6.80-beta.20261211.1".to_string()),
            is_promoted: true,
            promoted_from: None,
            notes: None,
            jdbc_plugin: None,
            github: None,
            notes_en: None,
        };

        assert!(channel_accepts_release(UpdateChannel::Stable, &promoted));
    }

    #[test]
    fn stable_channel_does_not_reoffer_the_promoted_beta_build() {
        let release = TauriRelease {
            version: "0.6.60".to_string(),
            channel: UpdateChannel::Stable,
            release_tag: Some("v0.6.60-beta.20261028.1".to_string()),
            is_promoted: true,
            promoted_from: None,
            notes: None,
            jdbc_plugin: None,
            github: None,
            notes_en: None,
        };

        let info = build_update_info(release, "0.6.60-beta.20261028.1");

        assert!(!info.update_available);
    }

    #[test]
    fn stable_channel_reoffers_the_release_to_a_different_beta_build_of_the_same_base() {
        // #15341: the user runs 0.6.72-beta.20261119.1 while the stable release
        // was promoted from 0.6.72-beta.20261119.2. Their build is not the
        // shipped artifact, so "no update" is wrong.
        let promoted_release = |promoted_from: Option<&str>| TauriRelease {
            version: "0.6.72".to_string(),
            channel: UpdateChannel::Stable,
            release_tag: Some("v0.6.72".to_string()),
            is_promoted: true,
            promoted_from: promoted_from.map(ToOwned::to_owned),
            notes: None,
            jdbc_plugin: None,
            github: None,
            notes_en: None,
        };

        assert!(
            build_update_info(promoted_release(Some("0.6.72-beta.20261119.2")), "0.6.72-beta.20261119.1")
                .update_available
        );
        assert!(build_update_info(promoted_release(None), "0.6.72-beta.20261119.1").update_available);
        assert!(build_update_info(promoted_release(Some("0.6.72-beta.20261119.2")), "0.6.71").update_available);
        // The promoted build itself already is the stable artifact.
        assert!(
            !build_update_info(promoted_release(Some("0.6.72-beta.20261119.2")), "0.6.72-beta.20261119.2")
                .update_available
        );
        assert!(
            !build_update_info(promoted_release(Some("v0.6.72-beta.20261119.2")), "0.6.72-beta.20261119.2")
                .update_available
        );
        // A later beta of the same base must not be "updated" down to the
        // promoted build, and build metadata is not a different build.
        assert!(
            !build_update_info(promoted_release(Some("0.6.72-beta.20261119.2")), "0.6.72-beta.20261120.1")
                .update_available
        );
        assert!(
            !build_update_info(promoted_release(Some("0.6.72-beta.20261119.2")), "0.6.72-beta.20261119.2+local.7")
                .update_available
        );
        // An empty `promoted_from` names no build, so the base release is offered.
        assert!(build_update_info(promoted_release(Some("")), "0.6.72-beta.20261119.1").update_available);
    }

    #[test]
    fn a_release_tag_from_another_base_does_not_suppress_the_update() {
        // #15341 review: a lagging/incorrect tag must not hide a newer stable
        // release from the build that tag happens to name.
        let release = TauriRelease {
            version: "0.6.73".to_string(),
            channel: UpdateChannel::Stable,
            release_tag: Some("v0.6.72-beta.20261119.2".to_string()),
            is_promoted: true,
            promoted_from: None,
            notes: None,
            jdbc_plugin: None,
            github: None,
            notes_en: None,
        };

        assert!(build_update_info(release, "0.6.72-beta.20261119.2").update_available);
    }

    #[test]
    fn an_unpromoted_stable_release_still_updates_beta_builds_of_its_base() {
        let release = TauriRelease {
            version: "0.6.72".to_string(),
            channel: UpdateChannel::Stable,
            release_tag: Some("v0.6.72".to_string()),
            is_promoted: false,
            promoted_from: None,
            notes: None,
            jdbc_plugin: None,
            github: None,
            notes_en: None,
        };

        assert!(build_update_info(release, "0.6.72-beta.20261119.1").update_available);
    }

    #[test]
    fn beta_channel_offers_same_base_prerelease_from_stable_build() {
        assert!(super::is_channel_update_available(UpdateChannel::Beta, "0.6.60-beta.20261028.1", "0.6.60"));
        assert!(super::is_channel_update_available(
            UpdateChannel::Beta,
            "0.6.60-beta.20261028.2",
            "0.6.60-beta.20261028.1"
        ));
        // Channel arithmetic ranks the base release above its prerelease; the
        // promoted-build suppression belongs to build_update_info, which knows
        // which build the release actually ships.
        assert!(super::is_channel_update_available(UpdateChannel::Stable, "0.6.60", "0.6.60-beta.20261028.1"));
        assert!(!super::is_channel_update_available(UpdateChannel::Stable, "0.6.60", "0.6.60"));
    }

    #[test]
    fn update_check_candidates_follow_selected_source() {
        assert_eq!(
            super::update_check_candidates(crate::DownloadSource::Official, UpdateChannel::Stable),
            vec![
                "https://dl.dbxio.com/releases/stable/latest.json",
                "https://dl.dbxio.com/releases/latest/latest.json",
                "https://github.com/t8y2/dbx/releases/latest/download/latest.json",
                "https://cnb.cool/dbxio.com/dbx/-/releases/latest/download/latest.json",
            ]
        );
        assert_eq!(
            super::update_check_candidates(crate::DownloadSource::Cnb, UpdateChannel::Stable),
            vec![
                "https://cnb.cool/dbxio.com/dbx/-/releases/latest/download/latest.json",
                "https://dl.dbxio.com/releases/stable/latest.json",
                "https://dl.dbxio.com/releases/latest/latest.json",
                "https://github.com/t8y2/dbx/releases/latest/download/latest.json",
            ]
        );
        assert_eq!(
            super::update_check_candidates(crate::DownloadSource::Official, UpdateChannel::Beta),
            vec!["https://dl.dbxio.com/releases/beta/latest.json"]
        );
        assert_eq!(
            super::update_check_candidates(crate::DownloadSource::Cnb, UpdateChannel::Beta),
            vec!["https://dl.dbxio.com/releases/beta/latest.json"]
        );
    }
}
