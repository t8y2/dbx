//! Microsoft Entra ID access tokens for `authentication=ActiveDirectoryDefault`.
//! (`ActiveDirectoryInteractive` lives in `entra_interactive`.)
//!
//! Tokens come from the developer's signed-in Azure CLI (`az login`), falling back to the
//! Azure Developer CLI (`azd auth login`). Both cache and refresh their own credentials, so DBX
//! never stores an Entra secret; it only keeps the short-lived access token in memory.
//!
//! shortcut: covers the developer-tool credentials of DefaultAzureCredential only; environment
//! service principals and managed identity are not tried yet. Add them when someone needs DBX on
//! an Azure VM or in CI.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::process::Command;

/// Audience Azure SQL Database, Managed Instance and Synapse accept for Entra tokens.
const SQL_RESOURCE: &str = "https://database.windows.net/";
/// Refresh a cached token this long before it expires so a connection never logs in with a stale one.
const REFRESH_MARGIN: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CachedToken {
    pub(crate) token: String,
    pub(crate) expires_at: SystemTime,
}

static TOKEN_CACHE: Mutex<Option<CachedToken>> = Mutex::new(None);

/// Microsoft Entra sign-in method chosen by the `authentication` URL parameter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EntraAuth {
    /// Token from the signed-in `az`/`azd`.
    Default,
    /// Browser sign-in, see [`crate::entra_interactive`].
    Interactive,
}

/// The Entra method the URL parameters ask for, or `None` for a SQL login.
///
/// Any other `authentication` value is rejected instead of silently falling back to a SQL login.
pub(crate) fn entra_auth(url_params: Option<&str>) -> Result<Option<EntraAuth>, String> {
    let Some(value) = dbx_types::models::connection::sqlserver_url_param(url_params, "authentication")? else {
        return Ok(None);
    };
    let normalized: String = value.chars().filter(|c| !c.is_whitespace()).collect();
    if normalized.eq_ignore_ascii_case("ActiveDirectoryDefault") {
        return Ok(Some(EntraAuth::Default));
    }
    if normalized.eq_ignore_ascii_case("ActiveDirectoryInteractive") {
        return Ok(Some(EntraAuth::Interactive));
    }
    if normalized.eq_ignore_ascii_case("SqlPassword") {
        return Ok(None);
    }
    Err(format!(
        "Unsupported SQL Server authentication `{value}`: expected SqlPassword, ActiveDirectoryInteractive or ActiveDirectoryDefault"
    ))
}

/// Returns an Entra access token for Azure SQL, reusing the cached one while it is still fresh.
pub(crate) async fn entra_default_token(timeout: Duration) -> Result<String, String> {
    if let Some(cached) = fresh_cached_token(SystemTime::now()) {
        return Ok(cached);
    }
    let mut failures = Vec::new();
    for source in [TokenSource::AzureCli, TokenSource::AzureDeveloperCli] {
        match source.fetch(timeout).await {
            Ok(token) => {
                let value = token.token.clone();
                *TOKEN_CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(token);
                return Ok(value);
            }
            Err(error) => failures.push(format!("{}: {error}", source.label())),
        }
    }
    Err(format!(
        "Microsoft Entra sign-in failed. Run `az login` (or `azd auth login`) with an account that has access \
         to this database, then reconnect.\n{}",
        failures.join("\n")
    ))
}

fn fresh_cached_token(now: SystemTime) -> Option<String> {
    let cache = TOKEN_CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.as_ref().filter(|cached| is_fresh(cached, now)).map(|cached| cached.token.clone())
}

pub(crate) fn is_fresh(token: &CachedToken, now: SystemTime) -> bool {
    token.expires_at.duration_since(now).is_ok_and(|left| left > REFRESH_MARGIN)
}

#[derive(Debug, Clone, Copy)]
enum TokenSource {
    AzureCli,
    AzureDeveloperCli,
}

impl TokenSource {
    fn label(self) -> &'static str {
        match self {
            Self::AzureCli => "Azure CLI",
            Self::AzureDeveloperCli => "Azure Developer CLI",
        }
    }

    fn program(self) -> &'static str {
        match (self, cfg!(windows)) {
            // `az` is a batch script on Windows, which CreateProcess will not resolve without the extension.
            (Self::AzureCli, true) => "az.cmd",
            (Self::AzureCli, false) => "az",
            (Self::AzureDeveloperCli, _) => "azd",
        }
    }

    fn args(self) -> Vec<String> {
        match self {
            Self::AzureCli => {
                ["account", "get-access-token", "--resource", SQL_RESOURCE, "--output", "json"].map(String::from).into()
            }
            Self::AzureDeveloperCli => {
                vec![
                    "auth".into(),
                    "token".into(),
                    "--scope".into(),
                    format!("{SQL_RESOURCE}.default"),
                    "--output".into(),
                    "json".into(),
                ]
            }
        }
    }

    async fn fetch(self, timeout: Duration) -> Result<CachedToken, String> {
        let mut command = Command::new(self.program());
        command.args(self.args()).kill_on_drop(true).stdin(std::process::Stdio::null());
        if let Some(path) = path_with_cli_dirs() {
            command.env("PATH", path);
        }
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW: keep a console from flashing up behind the desktop app.
            command.creation_flags(0x0800_0000);
        }
        let output = tokio::time::timeout(timeout, command.output())
            .await
            .map_err(|_| format!("timed out after {}s", timeout.as_secs()))?
            .map_err(|error| match error.kind() {
                std::io::ErrorKind::NotFound => format!("`{}` was not found", self.program()),
                _ => format!("could not run `{}`: {error}", self.program()),
            })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let message = stderr.trim();
            return Err(if message.is_empty() { format!("exited with {}", output.status) } else { message.to_owned() });
        }
        match self {
            Self::AzureCli => parse_azure_cli_token(&output.stdout),
            Self::AzureDeveloperCli => parse_azure_developer_cli_token(&output.stdout),
        }
    }
}

/// Desktop apps launched from Finder or a Linux launcher do not inherit the shell's PATH, so add the
/// usual install locations of `az`/`azd` after the inherited entries.
fn path_with_cli_dirs() -> Option<std::ffi::OsString> {
    let mut dirs: Vec<PathBuf> =
        std::env::var_os("PATH").map(|path| std::env::split_paths(&path).collect()).unwrap_or_default();
    let mut extra =
        vec![PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin"), PathBuf::from("/usr/bin")];
    if let Some(home) = std::env::var_os("HOME") {
        extra.push(PathBuf::from(&home).join(".azd/bin"));
        extra.push(PathBuf::from(home).join(".local/bin"));
    }
    if cfg!(windows) {
        extra = ["ProgramFiles", "ProgramFiles(x86)"]
            .into_iter()
            .filter_map(std::env::var_os)
            .map(|dir| PathBuf::from(dir).join("Microsoft SDKs").join("Azure").join("CLI2").join("wbin"))
            .collect();
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            extra.push(PathBuf::from(local).join("Programs").join("Azure Dev CLI"));
        }
    }
    for dir in extra {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    std::env::join_paths(dirs).ok()
}

fn parse_azure_cli_token(stdout: &[u8]) -> Result<CachedToken, String> {
    let value: serde_json::Value =
        serde_json::from_slice(stdout).map_err(|error| format!("unexpected `az` output: {error}"))?;
    let token = json_str(&value, "accessToken")?;
    // `expires_on` (Unix seconds) exists since Azure CLI 2.54; older versions only print local-time `expiresOn`.
    let expires_at = match value.get("expires_on") {
        Some(expires_on) => {
            let seconds = expires_on
                .as_u64()
                .or_else(|| expires_on.as_str().and_then(|s| s.parse().ok()))
                .ok_or("unexpected `expires_on` in `az` output")?;
            UNIX_EPOCH + Duration::from_secs(seconds)
        }
        None => SystemTime::now() + REFRESH_MARGIN + Duration::from_secs(60),
    };
    Ok(CachedToken { token, expires_at })
}

fn parse_azure_developer_cli_token(stdout: &[u8]) -> Result<CachedToken, String> {
    let value: serde_json::Value =
        serde_json::from_slice(stdout).map_err(|error| format!("unexpected `azd` output: {error}"))?;
    let token = json_str(&value, "token")?;
    let expires_on = json_str(&value, "expiresOn")?;
    let expires_at = chrono::DateTime::parse_from_rfc3339(&expires_on)
        .map_err(|error| format!("unexpected `expiresOn` in `azd` output: {error}"))?;
    let seconds = u64::try_from(expires_at.timestamp()).map_err(|_| "`expiresOn` in `azd` output is before 1970")?;
    Ok(CachedToken { token, expires_at: UNIX_EPOCH + Duration::from_secs(seconds) })
}

pub(crate) fn json_str(value: &serde_json::Value, key: &str) -> Result<String, String> {
    value
        .get(key)
        .and_then(serde_json::Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| format!("`{key}` missing from CLI output"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authentication_param_selects_entra_method() {
        type Case<'a> = (Option<&'a str>, Result<Option<EntraAuth>, ()>);
        let cases: &[Case] = &[
            (None, Ok(None)),
            (Some("encrypt=true"), Ok(None)),
            (Some("authentication=ActiveDirectoryDefault"), Ok(Some(EntraAuth::Default))),
            (Some("encrypt=true;Authentication=Active Directory Default"), Ok(Some(EntraAuth::Default))),
            (Some("authentication=activedirectorydefault&trustServerCertificate=false"), Ok(Some(EntraAuth::Default))),
            (Some("Authentication=Active Directory Interactive"), Ok(Some(EntraAuth::Interactive))),
            (Some("authentication=SqlPassword"), Ok(None)),
            (Some("authentication=ActiveDirectoryPassword"), Err(())),
        ];
        for (params, expected) in cases {
            assert_eq!(entra_auth(*params).map_err(|_| ()), *expected, "{params:?}");
        }
    }

    #[test]
    fn parses_azure_cli_token_with_unix_expiry() {
        let token = parse_azure_cli_token(
            br#"{"accessToken":"eyJ0","expiresOn":"2026-12-01 10:00:00.000000","expires_on":1796119200,"tokenType":"Bearer"}"#,
        )
        .unwrap();
        assert_eq!(
            token,
            CachedToken { token: "eyJ0".into(), expires_at: UNIX_EPOCH + Duration::from_secs(1796119200) }
        );
    }

    #[test]
    fn parses_azure_developer_cli_token() {
        let token = parse_azure_developer_cli_token(br#"{"token":"eyJ1","expiresOn":"2026-12-01T15:00:00Z"}"#).unwrap();
        assert_eq!(
            token,
            CachedToken { token: "eyJ1".into(), expires_at: UNIX_EPOCH + Duration::from_secs(1796137200) }
        );
    }

    #[test]
    fn rejects_cli_output_without_a_token() {
        assert!(parse_azure_cli_token(br#"{"accessToken":"","expires_on":1}"#).is_err());
        assert!(parse_azure_developer_cli_token(b"not json").is_err());
    }

    #[test]
    fn cached_token_is_reused_only_until_the_refresh_margin() {
        let now = UNIX_EPOCH + Duration::from_secs(1_000_000);
        let token = |left: u64| CachedToken { token: "t".into(), expires_at: now + Duration::from_secs(left) };
        assert!(is_fresh(&token(3600), now));
        assert!(!is_fresh(&token(REFRESH_MARGIN.as_secs()), now));
        assert!(!is_fresh(&CachedToken { token: "t".into(), expires_at: now - Duration::from_secs(1) }, now));
    }
}
