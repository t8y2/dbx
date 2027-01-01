use super::archive;
use base64::{engine::general_purpose::STANDARD, Engine};
use semver::Version;
use sha2::{Digest, Sha512};

const REGISTRIES: [&str; 2] = ["https://registry.npmjs.org", "https://registry.npmmirror.com"];
const METADATA: usize = 1024 * 1024;
const TAGS: &str = "https://api.github.com/repos/t8y2/dbx/git/matching-refs/tags/packages-v";
pub(super) type Fetch<'a> = dyn Fn(&str, usize) -> Result<Vec<u8>, String> + 'a;

pub(super) fn version(s: &str) -> Result<Version, String> {
    Version::parse(s)
        .ok()
        .filter(|v| v.pre.is_empty() && v.build.is_empty())
        .ok_or_else(|| "Expected a stable MCP version (major.minor.patch).".into())
}

pub(super) fn target(platform: &str, requested: Option<&str>, get: &Fetch<'_>) -> Result<Version, String> {
    if let Some(requested) = requested {
        return version(requested);
    }
    let mut errors = Vec::new();
    for registry in REGISTRIES {
        let url = format!("{registry}/@dbx-app%2fmcp-server/latest");
        match get(&url, METADATA) {
            Ok(data) => {
                if let Some(v) = serde_json::from_slice::<serde_json::Value>(&data)
                    .ok()
                    .and_then(|m| version(m["version"].as_str()?).ok())
                {
                    return Ok(v);
                }
                errors.push(format!("{registry}: invalid version"));
            }
            Err(e) => errors.push(format!("{registry}: {e}")),
        }
    }
    match get(TAGS, 4 * METADATA) {
        Ok(data) => {
            if let Ok(tags) = serde_json::from_slice::<Vec<serde_json::Value>>(&data) {
                let mut candidates: Vec<_> = tags
                    .iter()
                    .filter_map(|t| version(t["ref"].as_str()?.strip_prefix("refs/tags/packages-v")?).ok())
                    .collect();
                candidates.sort_unstable();
                candidates.dedup();
                // A tag can precede artifact publication. Bound the number of
                // probes and only skip known missing or incomplete releases.
                let asset = format!("dbx-mcp-{platform}.zip");
                for v in candidates.into_iter().rev().take(5) {
                    let tag = format!("packages-v{v}");
                    let url = format!("https://api.github.com/repos/t8y2/dbx/releases/tags/{tag}");
                    let data = match get(&url, METADATA) {
                        Ok(data) => data,
                        Err(e) if e == "HTTP 404" => continue,
                        Err(e) => return Err(format!("GitHub release {tag}: {e}")),
                    };
                    let release: serde_json::Value = serde_json::from_slice(&data)
                        .map_err(|_| format!("Invalid GitHub release metadata for {tag}"))?;
                    if release["tag_name"] != tag {
                        return Err(format!("Unexpected GitHub release for {tag}"));
                    }
                    if let Some(assets) = release["assets"].as_array() {
                        let has = |name: &str| assets.iter().any(|a| a["name"] == name && a["state"] == "uploaded");
                        if has("SHA256SUMS") && has(&asset) {
                            return Ok(v);
                        }
                    }
                }
            }
            errors.push("GitHub: no stable release".into());
        }
        Err(e) => errors.push(format!("GitHub: {e}")),
    }
    Err(format!("Cannot resolve MCP version. Check the network or proxy. {}", errors.join("; ")))
}

// An unavailable source or a portal response may be skipped. Never substitute a different release
// or continue past an integrity or package identity error.
pub(super) fn binary(platform: &str, target: &Version, get: &Fetch<'_>) -> Result<Vec<u8>, String> {
    let package = format!("@dbx-app/mcp-{platform}");
    let mut errors = Vec::new();
    let mut pinned = None;
    for registry in REGISTRIES {
        let meta = match get(&format!("{registry}/{package}/{target}"), METADATA) {
            Ok(bytes) => bytes,
            Err(e) => {
                errors.push(format!("{registry} metadata: {e}"));
                continue;
            }
        };
        let Ok(m) = serde_json::from_slice::<serde_json::Value>(&meta) else {
            errors.push(format!("{registry}: invalid package metadata"));
            continue;
        };
        if m.get("name").is_some_and(|n| n != &package) || m.get("version").is_some_and(|v| v != &target.to_string()) {
            return Err(format!("{registry}: unexpected package or version for {package} {target}"));
        }
        if m.get("name").is_none() || m.get("version").is_none() {
            errors.push(format!("{registry}: missing package metadata"));
            continue;
        }
        let digest = m["dist"]["integrity"]
            .as_str()
            .and_then(|s| s.strip_prefix("sha512-"))
            .and_then(|s| STANDARD.decode(s).ok())
            .filter(|d| d.len() == 64)
            .ok_or_else(|| format!("{registry}: missing or invalid SHA512"))?;
        if pinned.as_ref().is_some_and(|expected| expected != &digest) {
            return Err("npm registries disagree on the SHA512 digest".into());
        }
        pinned = Some(digest.clone());
        let url = format!("{registry}/{package}/-/mcp-{platform}-{target}.tgz");
        match get(&url, archive::INPUT) {
            Ok(data) => {
                if Sha512::digest(&data)[..] != digest {
                    return Err(format!("{registry}: SHA512 mismatch"));
                }
                return archive::npm_tgz(&data).map_err(|e| format!("{registry}: extract TGZ: {e}"));
            }
            Err(e) => errors.push(format!("{registry} download: {e}")),
        }
    }
    let root = format!("https://github.com/t8y2/dbx/releases/download/packages-v{target}");
    let asset = format!("dbx-mcp-{platform}.zip");
    let github = || -> Result<Vec<u8>, String> {
        let expected = archive::checksum(&get(&format!("{root}/SHA256SUMS"), METADATA)?, &asset)?;
        let data = get(&format!("{root}/{asset}"), archive::INPUT)?;
        archive::verify_sha256(&data, &expected)?;
        archive::github_zip(&data)
    };
    github().map_err(|e| format!("{}; GitHub: {e}", errors.join("; ")))
}

#[cfg(windows)]
pub(super) fn client() -> Result<reqwest::Client, String> {
    use std::time::Duration;
    let mut builder = reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .user_agent("dbx-mcp-installer");
    if let Some(proxy) = dbx_core::update::system_proxy_url() {
        builder = builder.proxy(reqwest::Proxy::all(proxy).map_err(|_| "Invalid system proxy")?);
    }
    builder.build().map_err(|_| "Unable to initialize HTTPS client".into())
}

#[cfg(windows)]
pub(super) async fn fetch(client: &reqwest::Client, url: &str, limit: usize) -> Result<Vec<u8>, String> {
    let mut request = client.get(url);
    if limit < archive::INPUT {
        request = request.timeout(std::time::Duration::from_secs(12));
    }
    let mut response = request.send().await.map_err(|e| {
        if e.is_timeout() {
            "request timed out"
        } else {
            "HTTPS connection failed; check proxy and certificates"
        }
    })?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status().as_u16()));
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "incomplete response")? {
        if chunk.len() > limit - data.len() {
            return Err("download size limit exceeded".into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}
