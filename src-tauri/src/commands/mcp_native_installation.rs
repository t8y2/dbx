#[cfg(not(windows))]
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::{Duration, Instant};

const HOMEBREW_FORMULA: &str = "t8y2/tap/dbx-mcp";
#[cfg(not(windows))]
const INSTALLER_SCRIPT: &str = include_str!("../../../docs/public/install-mcp.sh");
#[cfg(any(windows, test))]
#[path = "mcp_windows/mod.rs"]
pub(super) mod windows;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NativeInstallationKind {
    Installer,
    Homebrew,
    Scoop,
    ScoopUnknown,
}

pub(super) struct NativeInstallation {
    pub binary: PathBuf,
    pub version: Option<String>,
    #[cfg(windows)]
    version_from_marker: bool,
    kind: NativeInstallationKind,
}

pub(super) fn resolve() -> Option<NativeInstallation> {
    if let Some(installation) = discover_scoop() {
        return Some(installation);
    }
    if let Some(installation) = discover_standalone() {
        return Some(installation);
    }
    if cfg!(windows) {
        return None;
    }
    let home = home_directory()?;
    let mut directories = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/home/linuxbrew/.linuxbrew/bin"),
        home.join(".linuxbrew/bin"),
    ];
    if let Some(path) = std::env::var_os("PATH") {
        directories.extend(std::env::split_paths(&path));
    }
    directories.into_iter().find_map(|directory| discover_homebrew(&directory.join("dbx-mcp")))
}

fn home_directory() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

fn standalone_bin_directory(home: &Path) -> PathBuf {
    home.join(".dbx").join("bin")
}

fn discover_standalone() -> Option<NativeInstallation> {
    discover(&standalone_bin_directory(&home_directory()?))
}

fn scoop_roots() -> Vec<PathBuf> {
    if !cfg!(windows) {
        return Vec::new();
    }
    let mut roots = Vec::new();
    for variable in ["SCOOP", "SCOOP_GLOBAL"] {
        if let Some(root) = std::env::var_os(variable).map(PathBuf::from).filter(|root| root.is_absolute()) {
            roots.push(root);
        }
    }
    if let Some(home) = home_directory() {
        roots.push(home.join("scoop"));
        roots.push(home.join(".scoop"));
    }
    roots
}

fn discover_scoop() -> Option<NativeInstallation> {
    discover_scoop_in(scoop_roots())
}

fn version_sort_key(directory: &Path) -> (bool, [u64; 3], String) {
    let name = directory.file_name().map(|name| name.to_string_lossy().to_string()).unwrap_or_default();
    let version = parse_version(&name)
        .and_then(|value| value.split('.').map(|part| part.parse::<u64>().ok()).collect::<Option<Vec<_>>>())
        .and_then(|parts| <[u64; 3]>::try_from(parts).ok());
    (version.is_some(), version.unwrap_or([0; 3]), name)
}

/// Prefer Scoop's `current` junction, then the newest version directory. Only
/// one candidate is returned so version, commands and the generated launch
/// configuration all point at the same binary.
fn discover_scoop_in(roots: impl IntoIterator<Item = PathBuf>) -> Option<NativeInstallation> {
    let mut seen = Vec::new();
    for root in roots {
        if seen.iter().any(|existing| existing == &root) {
            continue;
        }
        seen.push(root.clone());
        let apps = root.join("apps").join("dbx-mcp");
        let current = apps.join("current");
        let current_version = current
            .canonicalize()
            .ok()
            .and_then(|target| target.file_name().and_then(|name| parse_version(&name.to_string_lossy())));
        if let Some(installation) = discover_versioned(&current, current_version) {
            return Some(installation);
        }
        let Ok(entries) = std::fs::read_dir(&apps) else { continue };
        let mut versions: Vec<_> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|directory| {
                directory.is_dir() && directory.file_name().and_then(|name| name.to_str()) != Some("current")
            })
            .collect();
        versions.sort_by(|left, right| version_sort_key(right).cmp(&version_sort_key(left)));
        if let Some(installation) = versions.into_iter().find_map(|directory| {
            let version = directory.file_name().and_then(|name| parse_version(&name.to_string_lossy()));
            discover_versioned(&directory, version)
        }) {
            return Some(installation);
        }
    }
    None
}

fn parse_version(value: &str) -> Option<String> {
    let value = value.trim().strip_prefix("dbx-mcp ").unwrap_or(value.trim());
    let parts: Vec<_> = value.split('.').collect();
    (parts.len() == 3 && parts.iter().all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())))
        .then(|| value.to_string())
}

fn binary_version(binary: &Path) -> Option<String> {
    let mut child = dbx_core::process::new_std_command(binary)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => {
                let output = child.wait_with_output().ok()?;
                return parse_version(std::str::from_utf8(&output.stdout).ok()?);
            }
            Ok(Some(_)) => return None,
            Ok(None) if started.elapsed() < Duration::from_secs(2) => {
                std::thread::sleep(Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn discover(directory: &Path) -> Option<NativeInstallation> {
    discover_versioned(directory, None)
}

fn discover_versioned(directory: &Path, fallback_version: Option<String>) -> Option<NativeInstallation> {
    let binary = directory.join(if cfg!(windows) { "dbx-mcp.exe" } else { "dbx-mcp" });
    let mut installation = discover_binary(binary, fallback_version.clone(), NativeInstallationKind::Installer)?;
    if installation.version.is_none() {
        let marker =
            std::fs::read_to_string(directory.join(".dbx-mcp-version")).ok().and_then(|value| parse_version(&value));
        #[cfg(windows)]
        if marker.is_some() {
            installation.version_from_marker = true;
        }
        installation.version = marker.or(fallback_version);
    }
    Some(installation)
}

fn discover_homebrew(binary: &Path) -> Option<NativeInstallation> {
    let resolved = binary.canonicalize().ok()?;
    let bin_directory = resolved.parent()?;
    let version_directory = bin_directory.parent()?;
    let formula_directory = version_directory.parent()?;
    if bin_directory.file_name()? != "bin"
        || formula_directory.file_name()? != "dbx-mcp"
        || formula_directory.parent()?.file_name()? != "Cellar"
    {
        return None;
    }
    let version = parse_version(version_directory.file_name()?.to_str()?);
    discover_binary(binary.to_path_buf(), version, NativeInstallationKind::Homebrew)
}

fn discover_binary(
    binary: PathBuf,
    fallback_version: Option<String>,
    kind: NativeInstallationKind,
) -> Option<NativeInstallation> {
    let kind = classify_installation_kind(&binary).unwrap_or(kind);
    let unresolved_scoop_launcher = kind == NativeInstallationKind::ScoopUnknown;
    if !binary.is_absolute() || (!binary.is_file() && !unresolved_scoop_launcher) {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if !unresolved_scoop_launcher && binary.metadata().ok()?.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    let version = binary_version(&binary).or(fallback_version);
    Some(NativeInstallation {
        binary,
        version,
        kind,
        #[cfg(windows)]
        version_from_marker: false,
    })
}

fn path_in_scoop_app(path: &Path) -> bool {
    let components: Vec<_> = path.components().collect();
    components.windows(2).any(|pair| {
        pair[0].as_os_str().to_string_lossy().eq_ignore_ascii_case("apps")
            && pair[1].as_os_str().to_string_lossy().eq_ignore_ascii_case("dbx-mcp")
    })
}

fn is_standalone_launcher_path(binary: &Path) -> bool {
    let Some(bin_directory) = binary.parent() else { return false };
    let Some(dbx_directory) = bin_directory.parent() else { return false };
    bin_directory.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("bin"))
        && dbx_directory.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case(".dbx"))
}

fn classify_installation_kind(binary: &Path) -> Option<NativeInstallationKind> {
    if path_in_scoop_app(binary) {
        return Some(NativeInstallationKind::Scoop);
    }
    match binary.canonicalize() {
        Ok(normalized) if path_in_scoop_app(&normalized) => Some(NativeInstallationKind::Scoop),
        Ok(_) => None,
        // `~/.dbx/bin/dbx-mcp` is the Scoop junction location. Preserve a dangling
        // link as Scoop-managed, but do not mistake an absent launcher for an install.
        Err(_)
            if is_standalone_launcher_path(binary)
                && std::fs::symlink_metadata(binary).is_ok_and(|metadata| metadata.file_type().is_symlink()) =>
        {
            Some(NativeInstallationKind::ScoopUnknown)
        }
        Err(_) => None,
    }
}

/// Result of probing whether a background `dbx-mcp` launch can read the DBX
/// encryption key from the OS credential store without user interaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum KeychainAccess {
    Authorized,
    NeedsAuthorization,
    /// No DBX key exists yet; Desktop's data-security setup must run first.
    KeyMissing,
    /// The probe could not be interpreted, e.g. a binary predating the probe flag.
    Unknown,
    /// Not macOS, or no native `dbx-mcp` is installed: nothing to authorize.
    NotApplicable,
}

const VERIFY_KEYCHAIN_ARGUMENT: &str = "--verify-keychain-access";
const AUTHORIZE_KEYCHAIN_ARGUMENT: &str = "--authorize-keychain";
const VERIFY_KEYCHAIN_TIMEOUT: Duration = Duration::from_secs(5);
// The user has to answer the macOS Keychain dialog, so allow time for it.
const AUTHORIZE_KEYCHAIN_TIMEOUT: Duration = Duration::from_secs(180);

fn classify_keychain_probe(success: bool, stderr: &str) -> KeychainAccess {
    if success {
        KeychainAccess::Authorized
    } else if stderr.contains("KEYRING_ACCESS_FAILED") {
        KeychainAccess::NeedsAuthorization
    } else if stderr.contains("SECRET_KEY_UNAVAILABLE") {
        KeychainAccess::KeyMissing
    } else {
        KeychainAccess::Unknown
    }
}

fn run_with_timeout(binary: &Path, argument: &str, timeout: Duration) -> Result<Output, String> {
    let mut child = dbx_core::process::new_std_command(binary)
        .arg(argument)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Failed to start {}: {error}", binary.display()))?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                return child
                    .wait_with_output()
                    .map_err(|error| format!("Failed to read the output of {}: {error}", binary.display()));
            }
            Ok(None) if started.elapsed() < timeout => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{} did not finish within {} seconds.", binary.display(), timeout.as_secs()));
            }
            Err(error) => return Err(format!("Failed to wait for {}: {error}", binary.display())),
        }
    }
}

pub(super) fn install_command() -> &'static str {
    if cfg!(windows) {
        "powershell -NoProfile -Command \"irm https://dbxio.com/install-mcp.ps1 | iex\""
    } else {
        "curl -fsSL https://dbxio.com/install-mcp | sh"
    }
}

impl NativeInstallation {
    pub(super) fn is_scoop_managed(&self) -> bool {
        matches!(self.kind, NativeInstallationKind::Scoop | NativeInstallationKind::ScoopUnknown)
    }

    // A legacy marker can prevent a downgrade but cannot prove a binary runs.
    pub(super) fn status_version(&self) -> Option<&str> {
        #[cfg(windows)]
        if self.version_from_marker {
            return None;
        }
        self.version.as_deref()
    }

    pub fn source(&self) -> &'static str {
        match self.kind {
            NativeInstallationKind::Installer => "native",
            NativeInstallationKind::Homebrew => "homebrew",
            NativeInstallationKind::Scoop | NativeInstallationKind::ScoopUnknown => "scoop",
        }
    }

    /// Non-interactive read of the key, exactly what an MCP client's background
    /// launch performs. Only meaningful on macOS, where Keychain items carry a
    /// per-application ACL that a fresh binary has not been granted.
    pub fn keychain_access(&self) -> KeychainAccess {
        if !cfg!(target_os = "macos") {
            return KeychainAccess::NotApplicable;
        }
        match run_with_timeout(&self.binary, VERIFY_KEYCHAIN_ARGUMENT, VERIFY_KEYCHAIN_TIMEOUT) {
            Ok(output) => classify_keychain_probe(output.status.success(), &String::from_utf8_lossy(&output.stderr)),
            Err(_) => KeychainAccess::Unknown,
        }
    }

    /// Runs the one-time `--authorize-keychain` recovery from this GUI process so
    /// macOS can show its confirmation dialog.
    pub fn authorize_keychain(&self) -> Result<String, String> {
        if !cfg!(target_os = "macos") {
            return Err("Keychain authorization is only needed on macOS.".to_string());
        }
        let output = run_with_timeout(&self.binary, AUTHORIZE_KEYCHAIN_ARGUMENT, AUTHORIZE_KEYCHAIN_TIMEOUT)?;
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        require_success(output, "dbx-mcp --authorize-keychain")?;
        Ok(stdout)
    }

    pub fn install_command(&self) -> &'static str {
        match self.kind {
            NativeInstallationKind::Installer => install_command(),
            NativeInstallationKind::Homebrew => "brew install t8y2/tap/dbx-mcp",
            NativeInstallationKind::Scoop | NativeInstallationKind::ScoopUnknown => "scoop install dbx-mcp",
        }
    }

    pub fn update_command(&self) -> &'static str {
        match self.kind {
            NativeInstallationKind::Installer => install_command(),
            NativeInstallationKind::Homebrew => "brew upgrade t8y2/tap/dbx-mcp",
            NativeInstallationKind::Scoop | NativeInstallationKind::ScoopUnknown => "scoop update dbx-mcp",
        }
    }

    pub fn uninstall_command(&self) -> String {
        if self.is_scoop_managed() {
            return "scoop uninstall dbx-mcp".to_string();
        }
        if self.kind == NativeInstallationKind::Homebrew {
            return "brew uninstall t8y2/tap/dbx-mcp".to_string();
        }
        let marker = self.binary.with_file_name(".dbx-mcp-version");
        #[cfg(windows)]
        {
            format!(
                "Remove-Item -LiteralPath '{}', '{}'",
                self.binary.to_string_lossy().replace('\'', "''"),
                marker.to_string_lossy().replace('\'', "''")
            )
        }
        #[cfg(not(windows))]
        {
            format!(
                "rm -f {} {}",
                super::shell_quote(&self.binary.to_string_lossy()),
                super::shell_quote(&marker.to_string_lossy())
            )
        }
    }

    pub fn uninstall(&self) -> Result<String, String> {
        if self.is_scoop_managed() {
            return Err("Scoop manages this installation; run: scoop uninstall dbx-mcp".to_string());
        }
        match self.kind {
            NativeInstallationKind::Installer => self.uninstall_standalone(),
            NativeInstallationKind::Homebrew => self.run_homebrew("uninstall"),
            NativeInstallationKind::Scoop | NativeInstallationKind::ScoopUnknown => {
                Err("Scoop manages this installation; run: scoop uninstall dbx-mcp".to_string())
            }
        }
    }

    fn uninstall_standalone(&self) -> Result<String, String> {
        let expected = home_directory()
            .map(|home| standalone_bin_directory(&home).join(if cfg!(windows) { "dbx-mcp.exe" } else { "dbx-mcp" }))
            .ok_or_else(|| "Unable to resolve the user home directory.".to_string())?;
        if self.binary != expected {
            return Err(format!("Refusing to remove unexpected native MCP path: {}", self.binary.display()));
        }
        #[cfg(windows)]
        let _lock = windows::acquire_for_action(expected.parent().ok_or("Missing MCP directory")?, &binary_version)?;
        std::fs::remove_file(&self.binary)
            .map_err(|error| format!("Failed to remove {}: {error}", self.binary.display()))?;
        let marker = self.binary.with_file_name(".dbx-mcp-version");
        if marker.exists() {
            std::fs::remove_file(&marker).map_err(|error| {
                format!("Removed the MCP binary, but failed to remove {}: {error}", marker.display())
            })?;
        }
        Ok(format!("Uninstalled native DBX MCP from {}", self.binary.display()))
    }

    fn run_homebrew(&self, action: &str) -> Result<String, String> {
        let brew = self
            .binary
            .parent()
            .map(|directory| directory.join("brew"))
            .filter(|candidate| candidate.is_file())
            .or_else(|| super::locate_command("brew").map(PathBuf::from))
            .ok_or_else(|| {
                format!(
                    "Homebrew manages this installation, but brew was not found. Run: brew {action} {HOMEBREW_FORMULA}"
                )
            })?;
        let output = dbx_core::process::new_std_command(&brew)
            .args([action, HOMEBREW_FORMULA])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|error| format!("Failed to run {}: {error}", brew.display()))?;
        require_success(output, &format!("brew {action}"))?;
        if action == "uninstall" {
            if discover_homebrew(&self.binary).is_some() {
                return Err("Homebrew completed, but dbx-mcp is still installed.".to_string());
            }
            return Ok("Uninstalled Homebrew DBX MCP".to_string());
        }
        let installation = discover_homebrew(&self.binary)
            .ok_or_else(|| "Homebrew completed, but the DBX MCP installation could not be validated.".to_string())?;
        Ok(format!(
            "Updated Homebrew DBX MCP{}",
            installation.version.as_deref().map(|version| format!(" to {version}")).unwrap_or_default()
        ))
    }
}

pub(super) fn install_or_update(
    existing: Option<&NativeInstallation>,
    npm_installed: bool,
    target: Option<&str>,
) -> Result<String, String> {
    if let Some(existing) = existing.filter(|installation| installation.is_scoop_managed()) {
        return Err(format!("Scoop manages dbx-mcp at {}; run: scoop update dbx-mcp", existing.binary.display()));
    }
    if let Some(existing) = existing.filter(|installation| installation.kind == NativeInstallationKind::Homebrew) {
        return existing.run_homebrew("upgrade");
    }

    #[cfg(windows)]
    let mut message = windows::install(target)?;
    #[cfg(not(windows))]
    let mut message = {
        let _ = target;
        run_embedded_installer()?;
        let installation = discover_standalone().ok_or_else(|| {
            "The native installer completed, but ~/.dbx/bin/dbx-mcp could not be validated.".to_string()
        })?;
        let action = if existing.is_some() { "Updated" } else { "Installed" };
        format!(
            "{action} native DBX MCP{} at {}",
            installation.version.as_deref().map(|version| format!(" {version}")).unwrap_or_default(),
            installation.binary.display()
        )
    };
    if existing.is_none() && npm_installed {
        message.push_str(". The existing npm installation was kept as a fallback; update external client configurations to use the native path.");
    }
    Ok(message)
}

#[cfg(not(windows))]
fn run_embedded_installer() -> Result<(), String> {
    let (program, arguments): (&str, &[&str]) = ("sh", &["-s"]);

    let mut command = dbx_core::process::new_std_command(program);
    strip_appimage_loader_env(&mut command, std::env::var_os("APPIMAGE").is_some());
    command.args(arguments).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
        .into_iter()
        .all(|name| std::env::var_os(name).is_none())
    {
        if let Some(proxy) = dbx_core::update::system_proxy_url() {
            command.env("HTTPS_PROXY", &proxy).env("HTTP_PROXY", &proxy).env("ALL_PROXY", proxy);
        }
    }
    let mut child =
        command.spawn().map_err(|error| format!("Failed to start the native MCP installer with {program}: {error}"))?;
    child
        .stdin
        .take()
        .ok_or_else(|| "Failed to open the native MCP installer input.".to_string())?
        .write_all(INSTALLER_SCRIPT.as_bytes())
        .map_err(|error| format!("Failed to start the native MCP installer: {error}"))?;
    let output =
        child.wait_with_output().map_err(|error| format!("Failed to wait for the native MCP installer: {error}"))?;
    require_success(output, "Native MCP installer")
}

// An AppImage exports LD_LIBRARY_PATH pointing at its bundled libraries. The
// installer runs system tools such as curl; inheriting that path makes system
// curl load the AppImage's older libnghttp2 and abort before downloading the
// MCP binary. Drop the bundled library path for the installer process so its
// tools resolve against the host's own libraries.
fn strip_appimage_loader_env(command: &mut std::process::Command, appimage: bool) {
    if appimage {
        command.env_remove("LD_LIBRARY_PATH");
    }
}

fn require_success(output: Output, action: &str) -> Result<(), String> {
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = if stderr.is_empty() { stdout } else { stderr };
    Err(if detail.is_empty() {
        format!("{action} failed with {}.", output.status)
    } else {
        format!("{action} failed: {detail}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appimage_installer_drops_bundled_library_path() {
        let mut command = std::process::Command::new("sh");
        strip_appimage_loader_env(&mut command, true);
        assert!(
            command.get_envs().any(|(key, value)| key == "LD_LIBRARY_PATH" && value.is_none()),
            "AppImage installer must not inherit LD_LIBRARY_PATH"
        );

        let mut command = std::process::Command::new("sh");
        strip_appimage_loader_env(&mut command, false);
        assert!(
            !command.get_envs().any(|(key, _)| key == "LD_LIBRARY_PATH"),
            "non-AppImage installers keep the inherited environment"
        );
    }

    #[test]
    fn standalone_bin_directory_uses_separate_path_components() {
        let home = Path::new("/home/example");
        assert_eq!(standalone_bin_directory(home), home.join(".dbx").join("bin"));
    }

    #[cfg(windows)]
    #[test]
    fn standalone_bin_directory_uses_windows_separators() {
        assert_eq!(
            standalone_bin_directory(Path::new(r"C:\Users\86139")).to_string_lossy(),
            r"C:\Users\86139\.dbx\bin"
        );
    }

    #[test]
    fn keychain_probe_distinguishes_denied_missing_and_unrecognized() {
        assert_eq!(classify_keychain_probe(true, ""), KeychainAccess::Authorized);
        assert_eq!(
            classify_keychain_probe(
                false,
                "Error: \"KEYRING_ACCESS_FAILED: existing DBX Keychain key cannot be authorized\""
            ),
            KeychainAccess::NeedsAuthorization
        );
        assert_eq!(
            classify_keychain_probe(false, "Error: \"SECRET_KEY_UNAVAILABLE: no existing DBX Keychain key\""),
            KeychainAccess::KeyMissing
        );
        // A binary that predates the probe flag rejects it as an unknown argument.
        assert_eq!(
            classify_keychain_probe(false, "Error: \"unknown DBX MCP argument: --verify-keychain-access\""),
            KeychainAccess::Unknown
        );
    }

    #[cfg(unix)]
    #[test]
    fn keychain_probe_runner_captures_output_and_enforces_the_deadline() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let failing = directory.path().join("failing");
        std::fs::write(&failing, "#!/bin/sh\necho KEYRING_ACCESS_FAILED >&2\nexit 1\n").unwrap();
        std::fs::set_permissions(&failing, std::fs::Permissions::from_mode(0o755)).unwrap();
        let output = run_with_timeout(&failing, VERIFY_KEYCHAIN_ARGUMENT, Duration::from_secs(5)).unwrap();
        assert!(!output.status.success());
        assert_eq!(
            classify_keychain_probe(output.status.success(), &String::from_utf8_lossy(&output.stderr)),
            KeychainAccess::NeedsAuthorization
        );

        let stalled = directory.path().join("stalled");
        std::fs::write(&stalled, "#!/bin/sh\nexec sleep 30\n").unwrap();
        std::fs::set_permissions(&stalled, std::fs::Permissions::from_mode(0o755)).unwrap();
        let started = Instant::now();
        assert!(run_with_timeout(&stalled, VERIFY_KEYCHAIN_ARGUMENT, Duration::from_millis(300)).is_err());
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn scoop_paths_are_detected_from_original_and_normalized_paths() {
        let root = tempfile::tempdir().unwrap();
        let versioned = root.path().join("apps/dbx-mcp/1.2.3");
        std::fs::create_dir_all(&versioned).unwrap();
        let binary = versioned.join(if cfg!(windows) { "dbx-mcp.exe" } else { "dbx-mcp" });
        std::fs::write(&binary, b"fixture").unwrap();
        assert_eq!(classify_installation_kind(&binary), Some(NativeInstallationKind::Scoop));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let link = root.path().join(".dbx/bin/dbx-mcp");
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            symlink(&binary, &link).unwrap();
            assert_eq!(classify_installation_kind(&link), Some(NativeInstallationKind::Scoop));
        }
    }

    fn write_scoop_candidate(directory: &Path, version: &str) -> PathBuf {
        std::fs::create_dir_all(directory).unwrap();
        let binary = directory.join(if cfg!(windows) { "dbx-mcp.exe" } else { "dbx-mcp" });
        std::fs::write(&binary, b"fixture").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::write(directory.join(".dbx-mcp-version"), format!("{version}\n")).unwrap();
        binary
    }

    #[test]
    fn scoop_discovery_prefers_current_and_binds_one_candidate() {
        let root = tempfile::tempdir().unwrap();
        let current = write_scoop_candidate(&root.path().join("apps/dbx-mcp/current"), "1.2.3");
        write_scoop_candidate(&root.path().join("apps/dbx-mcp/1.3.0"), "1.3.0");
        let installation = discover_scoop_in([root.path().to_path_buf()]).unwrap();
        assert_eq!(installation.binary, current);
        assert_eq!(installation.version.as_deref(), Some("1.2.3"));
        assert_eq!(installation.source(), "scoop");
        assert_eq!(installation.update_command(), "scoop update dbx-mcp");
    }

    #[test]
    fn scoop_discovery_uses_the_newest_version_directory_without_current() {
        let root = tempfile::tempdir().unwrap();
        let newest = write_scoop_candidate(&root.path().join("apps/dbx-mcp/1.10.0"), "1.10.0");
        write_scoop_candidate(&root.path().join("apps/dbx-mcp/1.9.0"), "1.9.0");
        let installation = discover_scoop_in([root.path().to_path_buf()]).unwrap();
        assert_eq!(installation.binary, newest);
        assert_eq!(installation.version.as_deref(), Some("1.10.0"));
    }

    #[test]
    fn non_scoop_paths_remain_native() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("dbx-mcp");
        std::fs::write(&binary, b"fixture").unwrap();
        assert_eq!(classify_installation_kind(&binary), None);
        assert!(!is_standalone_launcher_path(&binary));
    }

    #[cfg(unix)]
    #[test]
    fn broken_standalone_launcher_symlink_is_fail_closed() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let launcher_dir = root.path().join(".dbx/bin");
        std::fs::create_dir_all(&launcher_dir).unwrap();
        let launcher = launcher_dir.join("dbx-mcp");
        symlink(root.path().join("missing-scoop-target"), &launcher).unwrap();

        let installation = discover(&launcher_dir).unwrap();
        assert_eq!(installation.binary, launcher);
        assert_eq!(installation.source(), "scoop");
        assert!(install_or_update(Some(&installation), false, None).unwrap_err().contains("scoop update dbx-mcp"));
        assert!(installation.uninstall().unwrap_err().contains("scoop uninstall dbx-mcp"));
    }

    #[test]
    fn absent_standalone_launcher_is_not_misclassified_as_scoop() {
        let root = tempfile::tempdir().unwrap();
        assert!(discover(&root.path().join(".dbx/bin")).is_none());
    }

    #[test]
    fn scoop_commands_are_fail_closed_without_mutating_candidate() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("apps/dbx-mcp/current/dbx-mcp");
        std::fs::create_dir_all(binary.parent().unwrap()).unwrap();
        std::fs::write(&binary, b"fixture").unwrap();
        let installation = NativeInstallation {
            binary: binary.clone(),
            version: Some("1.2.3".to_string()),
            #[cfg(windows)]
            version_from_marker: false,
            kind: NativeInstallationKind::Scoop,
        };

        assert_eq!(installation.source(), "scoop");
        assert_eq!(installation.update_command(), "scoop update dbx-mcp");
        assert_eq!(installation.uninstall_command(), "scoop uninstall dbx-mcp");
        assert!(install_or_update(Some(&installation), false, None).unwrap_err().contains("scoop update dbx-mcp"));
        assert!(installation.uninstall().unwrap_err().contains("scoop uninstall dbx-mcp"));
        assert_eq!(std::fs::read(&binary).unwrap(), b"fixture");
    }

    #[test]
    fn parses_version_output_and_rejects_marker_commands() {
        assert_eq!(parse_version("dbx-mcp 0.4.96\n").as_deref(), Some("0.4.96"));
        assert_eq!(parse_version("0.4.95\n").as_deref(), Some("0.4.95"));
        for invalid in ["", "0.4", "0.4.1; rm", "0.4.1\n0.4.2", "dbx-mcp unknown"] {
            assert!(parse_version(invalid).is_none());
        }
    }

    #[test]
    fn marker_alone_is_not_an_installation() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(directory.path().join(".dbx-mcp-version"), "0.4.96\n").unwrap();
        assert!(discover(directory.path()).is_none());
    }

    #[test]
    fn standalone_discovery_accepts_both_marker_formats_but_never_removes_an_external_copy() {
        let directory = tempfile::tempdir().unwrap();
        let bin = standalone_bin_directory(&directory.path().join("DBX 用户 & (test!)"));
        std::fs::create_dir_all(&bin).unwrap();
        let binary = bin.join(if cfg!(windows) { "dbx-mcp.exe" } else { "dbx-mcp" });
        let marker = bin.join(".dbx-mcp-version");
        // Model an old installation where --version cannot be executed.
        std::fs::write(&binary, "legacy").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        for (contents, version) in
            [("0.4.154\n", Some("0.4.154")), ("0.4.155\r\n", Some("0.4.155")), ("0.4.154\r\n0.4.155\r\n", None)]
        {
            std::fs::write(&marker, contents).unwrap();
            let installation = discover(&bin).unwrap();
            assert_eq!(installation.source(), "native");
            assert_eq!(installation.binary, binary);
            assert_eq!(installation.version.as_deref(), version);
            #[cfg(windows)]
            assert_eq!(installation.status_version(), None);
            assert!(installation.uninstall().is_err());
            assert_eq!(std::fs::read_to_string(&binary).unwrap(), "legacy");
            assert_eq!(std::fs::read_to_string(&marker).unwrap(), contents);
        }
    }

    #[cfg(unix)]
    #[test]
    fn invalid_or_failed_probes_cannot_override_the_legacy_marker() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let binary = directory.path().join("dbx-mcp");
        std::fs::write(directory.path().join(".dbx-mcp-version"), "0.4.154\n").unwrap();
        for body in ["printf 'dbx-mcp 9.9.9\\nextra\\n'", "echo 'dbx-mcp 9.9.9'; exit 1"] {
            std::fs::write(&binary, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(discover(directory.path()).unwrap().version.as_deref(), Some("0.4.154"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn native_version_precedes_marker_and_legacy_binary_uses_marker() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let binary = directory.path().join("dbx-mcp");
        std::fs::write(&binary, "#!/bin/sh\nprintf 'dbx-mcp 0.4.96\\n'\n").unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(directory.path().join(".dbx-mcp-version"), "0.4.95\n").unwrap();
        let installation = discover(directory.path()).unwrap();
        assert_eq!(installation.binary, binary);
        assert_eq!(installation.version.as_deref(), Some("0.4.96"));
        assert_eq!(installation.source(), "native");
        std::fs::write(&binary, "#!/bin/sh\nexit 1\n").unwrap();
        assert_eq!(discover(directory.path()).unwrap().version.as_deref(), Some("0.4.95"));
        std::fs::remove_file(directory.path().join(".dbx-mcp-version")).unwrap();
        assert!(discover(directory.path()).unwrap().version.is_none());
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(discover(directory.path()).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn stalled_version_probe_times_out_and_uses_marker() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let binary = directory.path().join("dbx-mcp");
        std::fs::write(&binary, "#!/bin/sh\nexec sleep 30\n").unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(directory.path().join(".dbx-mcp-version"), "0.4.95\n").unwrap();
        let started = Instant::now();
        assert_eq!(discover(directory.path()).unwrap().version.as_deref(), Some("0.4.95"));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn homebrew_keeps_a_stable_path_and_its_own_management_commands() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let directory = tempfile::tempdir().unwrap();
        let cellar_binary = directory.path().join("Cellar/dbx-mcp/0.4.96/bin/dbx-mcp");
        std::fs::create_dir_all(cellar_binary.parent().unwrap()).unwrap();
        std::fs::write(&cellar_binary, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&cellar_binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        let link = directory.path().join("dbx-mcp");
        symlink(&cellar_binary, &link).unwrap();
        let installation = discover_homebrew(&link).unwrap();
        assert_eq!(installation.binary, link);
        assert_eq!(installation.version.as_deref(), Some("0.4.96"));
        assert_eq!(installation.source(), "homebrew");
        assert_eq!(installation.install_command(), "brew install t8y2/tap/dbx-mcp");
        assert_eq!(installation.update_command(), "brew upgrade t8y2/tap/dbx-mcp");
        assert_eq!(installation.uninstall_command(), "brew uninstall t8y2/tap/dbx-mcp");
        // A brew upgrade can retarget the same stable symlink.
        let upgraded = directory.path().join("Cellar/dbx-mcp/0.4.97/bin/dbx-mcp");
        std::fs::create_dir_all(upgraded.parent().unwrap()).unwrap();
        std::fs::copy(&cellar_binary, &upgraded).unwrap();
        std::fs::remove_file(&link).unwrap();
        symlink(&upgraded, &link).unwrap();
        let refreshed = discover_homebrew(&link).unwrap();
        assert_eq!(refreshed.binary, link);
        assert_eq!(refreshed.version.as_deref(), Some("0.4.97"));
        assert_eq!(refreshed.update_command(), installation.update_command());
        std::fs::remove_file(upgraded).unwrap();
        assert!(discover_homebrew(&link).is_none());
        assert!(discover_homebrew(Path::new("/bin/sh")).is_none());
    }
}
