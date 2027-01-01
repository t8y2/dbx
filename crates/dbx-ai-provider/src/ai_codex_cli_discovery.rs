#[cfg(windows)]
use crate::ai_cli_agent::cli_command;
use crate::ai_cli_agent::CliAgentCommandSpec;
use serde::{Deserialize, Serialize};
#[cfg(any(windows, test))]
use std::cmp::Ordering;
use std::collections::BTreeSet;
#[cfg(any(windows, test))]
use std::env;
#[cfg(any(windows, test))]
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::process::Stdio;
use std::time::Duration;
#[cfg(any(windows, test))]
use std::time::SystemTime;

pub(crate) const CODEX_PATH_MARKER: &str = "__DBX_CODEX_PATH__";
#[cfg(any(windows, test))]
const CODEX_VERSIONED_MARKER: &str = "__DBX_CODEX_VERSIONED__";
pub(crate) const CODEX_DISCOVERY_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
#[cfg(windows)]
const MAX_WSL_DISTROS_TO_PROBE: usize = 5;
const WSL_DEFAULT_LINUX_PATH: &str = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const WSL_URI_PREFIX: &str = "wsl://";

#[cfg(any(windows, test))]
const WSL_CODEX_PROBE_SCRIPT: &str = r#"printf '%s\n' '__DBX_CODEX_PATH__'
emit_if_linux_codex() {
  [ -n "$1" ] || return 0
  case "$1" in
    /mnt/*) return 0 ;;
    /*) [ -f "$1" ] && [ -x "$1" ] && printf '%s\n' "$1" ;;
  esac
}
emit_if_linux_codex "$(command -v codex 2>/dev/null || true)"
for p in \
  "$HOME/.local/bin/codex" \
  "$HOME/.npm-global/bin/codex" \
  "$HOME/.local/share/pnpm/codex" \
  "$HOME/.pnpm/codex" \
  "$HOME/.bun/bin/codex" \
  "$HOME/.cargo/bin/codex" \
  "$HOME/.volta/bin/codex" \
  "$HOME/.asdf/shims/codex" \
  "$HOME/.local/share/mise/shims/codex" \
  "$HOME/.n/bin/codex" \
  "/home/linuxbrew/.linuxbrew/bin/codex" \
  "/usr/local/bin/codex" \
  "/usr/bin/codex" \
  "/snap/bin/codex"
do
  emit_if_linux_codex "$p"
done
printf '%s\n' '__DBX_CODEX_VERSIONED__'
for p in \
  "$HOME"/.nvm/versions/node/*/bin/codex \
  "$HOME"/.fnm/node-versions/*/installation/bin/codex \
  "$HOME"/.local/share/fnm/node-versions/*/installation/bin/codex
do
  emit_if_linux_codex "$p"
done"#;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum CodexRuntimeSource {
    NativeCli,
    DesktopApp,
    Wsl,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredCodexRuntime {
    pub path: String,
    pub source: CodexRuntimeSource,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distro: Option<String>,
    #[serde(default)]
    pub is_default_distro: bool,
    #[serde(default)]
    pub recommended: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WslCodexTarget {
    pub distro: String,
    pub program: String,
}

pub fn is_valid_wsl_distro_name(distro: &str) -> bool {
    if distro.is_empty() || distro.len() > 128 || distro.starts_with('-') || distro == "." || distro == ".." {
        return false;
    }
    distro.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

pub(crate) fn is_valid_wsl_program(program: &str) -> bool {
    if program.is_empty() || program.len() > 1024 {
        return false;
    }
    if program.starts_with('-') || program.contains('=') || program.contains('\\') {
        return false;
    }
    if program.chars().any(char::is_control) {
        return false;
    }
    true
}

pub fn format_wsl_codex_target(distro: &str, program: &str) -> String {
    let trimmed = program.trim();
    if trimmed.is_empty() {
        format!("{WSL_URI_PREFIX}{distro}/codex")
    } else if trimmed.starts_with('/') {
        format!("{WSL_URI_PREFIX}{distro}{trimmed}")
    } else {
        format!("{WSL_URI_PREFIX}{distro}/{trimmed}")
    }
}

pub fn parse_wsl_codex_target(value: &str) -> Result<Option<WslCodexTarget>, String> {
    let trimmed = value.trim();
    let Some(rest) = strip_wsl_uri_prefix(trimmed) else {
        return Ok(None);
    };
    let (distro, tail) = match rest.split_once('/') {
        Some((distro, tail)) => (distro, tail),
        None => (rest, ""),
    };
    if !is_valid_wsl_distro_name(distro) {
        return Err(
            "[codexCliPathInvalid] Invalid WSL2 Codex target. Use `wsl://<distro>/<linux-path>`, for example `wsl://Ubuntu/usr/local/bin/codex`."
                .to_string(),
        );
    }
    let program = if tail.is_empty() {
        "codex".to_string()
    } else if tail.starts_with('/') {
        tail.to_string()
    } else if tail.contains('/') {
        format!("/{tail}")
    } else {
        tail.to_string()
    };
    if !is_valid_wsl_program(&program) {
        return Err(
            "[codexCliPathInvalid] Invalid WSL2 Codex executable path. Use an absolute Linux path or command name without shell flags or environment assignments."
                .to_string(),
        );
    }
    Ok(Some(WslCodexTarget { distro: distro.to_string(), program }))
}

fn strip_wsl_uri_prefix(value: &str) -> Option<&str> {
    if value.len() >= WSL_URI_PREFIX.len() && value[..WSL_URI_PREFIX.len()].eq_ignore_ascii_case(WSL_URI_PREFIX) {
        Some(&value[WSL_URI_PREFIX.len()..])
    } else {
        None
    }
}

pub fn windows_path_to_wsl_path(path: &str) -> Option<String> {
    let normalized = path.strip_prefix(r"\\?\").unwrap_or(path);
    if normalized.starts_with(r"\\") || normalized.starts_with("UNC\\") || normalized.starts_with("unc\\") {
        return None;
    }
    let bytes = normalized.as_bytes();
    if bytes.len() < 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || !matches!(bytes[2], b'\\' | b'/') {
        return None;
    }
    let drive = (bytes[0] as char).to_ascii_lowercase();
    let tail = normalized[3..].replace('\\', "/");
    let trimmed_tail = tail.trim_matches('/');
    if trimmed_tail.is_empty() {
        Some(format!("/mnt/{drive}"))
    } else {
        Some(format!("/mnt/{drive}/{trimmed_tail}"))
    }
}

pub(crate) fn merged_wsl_linux_path(program: &str, user_path: Option<&str>) -> String {
    let mut seen = BTreeSet::new();
    let mut segments = Vec::new();
    if let Some(parent) = posix_parent_dir(program) {
        if seen.insert(parent.to_string()) {
            segments.push(parent.to_string());
        }
    }
    if let Some(user_path) = user_path {
        for segment in user_path.split(':').map(str::trim).filter(|segment| !segment.is_empty()) {
            if seen.insert(segment.to_string()) {
                segments.push(segment.to_string());
            }
        }
    }
    for segment in WSL_DEFAULT_LINUX_PATH.split(':') {
        if seen.insert(segment.to_string()) {
            segments.push(segment.to_string());
        }
    }
    segments.join(":")
}

fn posix_parent_dir(path: &str) -> Option<&str> {
    if !path.starts_with('/') {
        return None;
    }
    let (parent, _) = path.rsplit_once('/')?;
    if parent.is_empty() {
        Some("/")
    } else {
        Some(parent)
    }
}

pub(crate) fn build_wsl_codex_command(
    wsl_exe: &str,
    target: &WslCodexTarget,
    codex_env: &[(String, String)],
) -> CliAgentCommandSpec {
    let user_path = codex_env.iter().find(|(key, _)| key == "PATH").map(|(_, value)| value.as_str());
    let linux_path = merged_wsl_linux_path(&target.program, user_path);
    let mut args = vec![
        "-d".to_string(),
        target.distro.clone(),
        "--exec".to_string(),
        "/usr/bin/env".to_string(),
        format!("PATH={linux_path}"),
    ];
    for (key, value) in codex_env {
        if key == "PATH" {
            continue;
        }
        args.push(format!("{key}={value}"));
    }
    args.push(target.program.clone());
    CliAgentCommandSpec { program: wsl_exe.to_string(), args }
}

pub(crate) fn decode_wsl_output(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let decoded = if bytes.starts_with(&[0xFF, 0xFE]) {
        decode_utf16le(&bytes[2..])
    } else if looks_like_utf16le(bytes) {
        decode_utf16le(bytes)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    decoded.trim_start_matches('\u{feff}').replace('\0', "")
}

fn looks_like_utf16le(bytes: &[u8]) -> bool {
    if bytes.len() < 2 || !bytes.len().is_multiple_of(2) || !bytes.contains(&0) {
        return false;
    }
    let odd_zeros = bytes.iter().skip(1).step_by(2).filter(|&&byte| byte == 0).count();
    let pairs = bytes.len() / 2;
    odd_zeros * 10 >= pairs * 4
}

fn decode_utf16le(bytes: &[u8]) -> String {
    let units = bytes.as_chunks::<2>().0.iter().map(|chunk| u16::from_le_bytes(*chunk)).collect::<Vec<_>>();
    String::from_utf16_lossy(&units)
}

#[cfg(any(windows, test))]
pub(crate) fn parse_wsl_distro_list(stdout: &[u8]) -> Vec<String> {
    let decoded = decode_wsl_output(stdout);
    let mut seen = BTreeSet::new();
    let mut distros = Vec::new();
    for line in decoded.lines().map(str::trim).filter(|line| !line.is_empty()) {
        if is_internal_wsl_distro(line) || !is_valid_wsl_distro_name(line) {
            continue;
        }
        if seen.insert(line.to_ascii_lowercase()) {
            distros.push(line.to_string());
        }
    }
    distros
}

#[cfg(any(windows, test))]
fn is_internal_wsl_distro(distro: &str) -> bool {
    distro.eq_ignore_ascii_case("docker-desktop") || distro.eq_ignore_ascii_case("docker-desktop-data")
}

#[cfg(any(windows, test))]
pub(crate) fn parse_wsl_codex_probe_output(stdout: &[u8]) -> Option<String> {
    let decoded = decode_wsl_output(stdout);
    let after_marker = decoded.find(CODEX_PATH_MARKER).map(|idx| &decoded[idx + CODEX_PATH_MARKER.len()..])?;
    let mut in_versioned = false;
    let mut versioned = Vec::new();

    for line in after_marker.lines().map(str::trim).filter(|line| !line.is_empty()) {
        if line == CODEX_VERSIONED_MARKER {
            in_versioned = true;
            continue;
        }
        if !line.starts_with('/') || line.starts_with("/mnt/") || !is_valid_wsl_program(line) {
            continue;
        }
        if !in_versioned {
            return Some(line.to_string());
        }
        versioned.push(line.to_string());
    }

    versioned.sort_by(|a, b| compare_versioned_strings_desc(a, b));
    versioned.into_iter().next()
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Default)]
pub(crate) struct WindowsDiscoveryEnv {
    pub path_env: Option<String>,
    pub app_data: Option<PathBuf>,
    pub local_app_data: Option<PathBuf>,
    pub user_profile: Option<PathBuf>,
    pub program_files: Option<PathBuf>,
    pub program_files_x86: Option<PathBuf>,
    pub nvm_symlink: Option<PathBuf>,
    pub appx_install_locations: Vec<PathBuf>,
    pub include_legacy_nvm4w: bool,
}

#[cfg(any(windows, test))]
pub(crate) fn is_windows_launchable_program(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|extension| extension.to_str()).map(str::to_ascii_lowercase).as_deref(),
        Some("exe" | "cmd" | "bat" | "com")
    )
}

#[cfg(any(windows, test))]
pub(crate) fn windows_program_path_candidates(dir: &Path, program: &str) -> Vec<PathBuf> {
    let path = Path::new(program);
    if path.extension().is_some() {
        return vec![dir.join(program)];
    }
    [".cmd", ".exe", ".bat", ".com", "", ".ps1"]
        .iter()
        .map(|extension| dir.join(format!("{program}{extension}")))
        .collect()
}

#[cfg(any(windows, test))]
pub(crate) fn first_windows_program_path(value: &str) -> Option<String> {
    value
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .find(|path| is_windows_launchable_program(Path::new(path)) && Path::new(path).is_file())
        .map(ToOwned::to_owned)
}

#[cfg(any(windows, test))]
pub(crate) fn windows_npm_codex_shim_command(program: &str) -> Option<CliAgentCommandSpec> {
    let path = Path::new(program);
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    if extension != "cmd" && extension != "bat" {
        return None;
    }

    let parent = path.parent()?;
    let codex_js = parent.join("node_modules").join("@openai").join("codex").join("bin").join("codex.js");
    if !codex_js.is_file() {
        return None;
    }

    let bundled_node = parent.join("node.exe");
    let node = if bundled_node.is_file() { bundled_node.to_string_lossy().to_string() } else { "node".to_string() };

    Some(CliAgentCommandSpec { program: node, args: vec![codex_js.to_string_lossy().to_string()] })
}

#[cfg(any(windows, test))]
pub(crate) fn windows_native_cli_dirs(env: &WindowsDiscoveryEnv) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(path_env) = env.path_env.as_deref() {
        dirs.extend(split_windows_path_env(path_env));
    }
    if let Some(nvm_symlink) = env.nvm_symlink.as_ref() {
        dirs.push(nvm_symlink.clone());
    }
    if let Some(app_data) = env.app_data.as_ref() {
        dirs.push(app_data.join("npm"));
    }
    if let Some(local_app_data) = env.local_app_data.as_ref() {
        dirs.push(local_app_data.join("pnpm"));
        dirs.push(local_app_data.join("Microsoft").join("WinGet").join("Links"));
        dirs.push(local_app_data.join("Programs").join("OpenAI").join("Codex").join("bin"));
        dirs.push(local_app_data.join("Programs").join("OpenAI").join("Codex"));
    }
    if let Some(user_profile) = env.user_profile.as_ref() {
        dirs.push(user_profile.join(".bun").join("bin"));
        dirs.push(user_profile.join(".cargo").join("bin"));
        dirs.push(user_profile.join("scoop").join("shims"));
    }
    if let Some(program_files) = env.program_files.as_ref() {
        dirs.push(program_files.join("nodejs"));
    }
    if let Some(program_files_x86) = env.program_files_x86.as_ref() {
        dirs.push(program_files_x86.join("nodejs"));
    }
    if env.include_legacy_nvm4w {
        dirs.push(PathBuf::from(r"C:\nvm4w\nodejs"));
    }
    dirs
}

#[cfg(any(windows, test))]
fn split_windows_path_env(path_env: &str) -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        env::split_paths(path_env).collect()
    }
    #[cfg(not(windows))]
    {
        // In non-Windows tests, Windows PATH fixtures use `;`, whereas native Unix paths may use `:`.
        if path_env.contains(';') {
            path_env.split(';').map(str::trim).filter(|entry| !entry.is_empty()).map(PathBuf::from).collect()
        } else {
            env::split_paths(path_env).collect()
        }
    }
}

#[cfg(any(windows, test))]
pub(crate) fn windows_desktop_codex_candidates(env: &WindowsDiscoveryEnv) -> Vec<PathBuf> {
    let mut candidates = Vec::new();

    if let Some(local_app_data) = env.local_app_data.as_ref() {
        // 1. User-writable staged binaries unpacked by OpenAI ChatGPT / Codex Desktop.
        let staged_bin = local_app_data.join("OpenAI").join("Codex").join("bin");
        collect_staged_codex_exes(&staged_bin, &mut candidates);

        // 2. MSIX App Execution Alias (always directly launchable without WindowsApps ACL issues).
        let windows_apps_alias = local_app_data.join("Microsoft").join("WindowsApps").join("codex.exe");
        if windows_apps_alias.is_file() {
            candidates.push(windows_apps_alias);
        }

        // 3. MSIX package local data directories for OpenAI.Codex_* / OpenAI.ChatGPT-Desktop_*.
        let packages_dir = local_app_data.join("Packages");
        for package_dir in matching_openai_package_dirs(&packages_dir) {
            collect_staged_codex_exes(
                &package_dir.join("LocalCache").join("Local").join("OpenAI").join("Codex").join("bin"),
                &mut candidates,
            );
            collect_staged_codex_exes(
                &package_dir.join("LocalCache").join("Roaming").join("Codex").join("bin"),
                &mut candidates,
            );
            for direct in [
                package_dir.join("LocalState").join("bin").join("codex.exe"),
                package_dir.join("LocalState").join("codex.exe"),
            ] {
                if direct.is_file() {
                    candidates.push(direct);
                }
            }
        }
    }

    // 4. MSIX InstallLocation entries from Get-AppxPackage (sorted newest version first)
    //    plus direct scan of Program Files\WindowsApps when readable.
    let mut install_roots = env.appx_install_locations.clone();
    if let Some(program_files) = env.program_files.as_ref() {
        install_roots.extend(matching_openai_package_dirs(&program_files.join("WindowsApps")));
    }
    install_roots.sort_by(|a, b| compare_versioned_strings_desc(&path_sort_name(a), &path_sort_name(b)));

    for root in install_roots {
        for relative in [
            Path::new("app").join("resources").join("codex.exe"),
            Path::new("resources").join("codex.exe"),
            Path::new("app").join("codex.exe"),
            PathBuf::from("codex.exe"),
        ] {
            let candidate = root.join(relative);
            if candidate.is_file() {
                candidates.push(candidate);
            }
        }
    }

    candidates
}

#[cfg(any(windows, test))]
fn collect_staged_codex_exes(bin_dir: &Path, out: &mut Vec<PathBuf>) {
    let direct = bin_dir.join("codex.exe");
    if direct.is_file() {
        out.push(direct);
    }
    let Ok(entries) = std::fs::read_dir(bin_dir) else {
        return;
    };
    let mut nested = Vec::new();
    for entry in entries.flatten() {
        let candidate = entry.path().join("codex.exe");
        if candidate.is_file() {
            let modified =
                candidate.metadata().ok().and_then(|meta| meta.modified().ok()).unwrap_or(SystemTime::UNIX_EPOCH);
            let name = entry.file_name().to_string_lossy().into_owned();
            nested.push((modified, name, candidate));
        }
    }
    nested.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| compare_versioned_strings_desc(&a.1, &b.1)));
    out.extend(nested.into_iter().map(|(_, _, path)| path));
}

#[cfg(any(windows, test))]
fn matching_openai_package_dirs(parent: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut dirs = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            (is_openai_codex_desktop_package_name(&name) && path.is_dir()).then_some((name, path))
        })
        .collect::<Vec<_>>();
    dirs.sort_by(|a, b| compare_versioned_strings_desc(&a.0, &b.0));
    dirs.into_iter().map(|(_, path)| path).collect()
}

#[cfg(any(windows, test))]
fn is_openai_codex_desktop_package_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("openai.codex_")
        || lower == "openai.codex"
        || lower.starts_with("openai.chatgpt-desktop_")
        || lower == "openai.chatgpt-desktop"
}

#[cfg(any(windows, test))]
fn path_sort_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

#[cfg(any(windows, test))]
fn compare_versioned_strings_desc(a: &str, b: &str) -> Ordering {
    compare_versioned_strings_asc(b, a)
}

#[cfg(any(windows, test))]
fn compare_versioned_strings_asc(a: &str, b: &str) -> Ordering {
    let mut a_rest = a;
    let mut b_rest = b;
    while !a_rest.is_empty() && !b_rest.is_empty() {
        let a_digit = a_rest.as_bytes()[0].is_ascii_digit();
        let b_digit = b_rest.as_bytes()[0].is_ascii_digit();
        if a_digit && b_digit {
            let a_end = a_rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(a_rest.len());
            let b_end = b_rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(b_rest.len());
            let a_num = a_rest[..a_end].trim_start_matches('0');
            let b_num = b_rest[..b_end].trim_start_matches('0');
            let cmp = a_num.len().cmp(&b_num.len()).then_with(|| a_num.cmp(b_num));
            if cmp != Ordering::Equal {
                return cmp;
            }
            a_rest = &a_rest[a_end..];
            b_rest = &b_rest[b_end..];
        } else {
            let a_end = a_rest.find(|c: char| c.is_ascii_digit()).unwrap_or(a_rest.len());
            let b_end = b_rest.find(|c: char| c.is_ascii_digit()).unwrap_or(b_rest.len());
            let cmp = a_rest[..a_end].to_ascii_lowercase().cmp(&b_rest[..b_end].to_ascii_lowercase());
            if cmp != Ordering::Equal {
                return cmp;
            }
            a_rest = &a_rest[a_end..];
            b_rest = &b_rest[b_end..];
        }
    }
    a_rest.len().cmp(&b_rest.len()).then_with(|| a.cmp(b))
}

#[cfg(any(windows, test))]
pub(crate) fn discover_windows_filesystem_codex_runtimes(env: &WindowsDiscoveryEnv) -> Vec<DiscoveredCodexRuntime> {
    let mut runtimes = Vec::new();
    let desktop_candidates = windows_desktop_codex_candidates(env);
    let desktop_keys =
        desktop_candidates.iter().map(|path| runtime_dedup_key(&path.to_string_lossy())).collect::<BTreeSet<_>>();

    for dir in windows_native_cli_dirs(env) {
        for candidate in windows_program_path_candidates(&dir, "codex") {
            if is_windows_launchable_program(&candidate) && candidate.is_file() {
                let path_str = candidate.to_string_lossy().to_string();
                let key = runtime_dedup_key(&path_str);
                let is_desktop_alias = desktop_keys.contains(&key);
                runtimes.push(DiscoveredCodexRuntime {
                    path: path_str,
                    source: if is_desktop_alias {
                        CodexRuntimeSource::DesktopApp
                    } else {
                        CodexRuntimeSource::NativeCli
                    },
                    label: if is_desktop_alias {
                        "ChatGPT / Codex Desktop".to_string()
                    } else {
                        "Codex CLI".to_string()
                    },
                    distro: None,
                    is_default_distro: false,
                    recommended: false,
                });
                break;
            }
        }
    }

    for candidate in desktop_candidates {
        runtimes.push(DiscoveredCodexRuntime {
            path: candidate.to_string_lossy().to_string(),
            source: CodexRuntimeSource::DesktopApp,
            label: "ChatGPT / Codex Desktop".to_string(),
            distro: None,
            is_default_distro: false,
            recommended: false,
        });
    }

    dedup_and_rank_runtimes(runtimes)
}

pub(crate) fn dedup_and_rank_runtimes(runtimes: Vec<DiscoveredCodexRuntime>) -> Vec<DiscoveredCodexRuntime> {
    let mut seen = BTreeSet::new();
    let mut result = Vec::new();
    for mut runtime in runtimes {
        let key = runtime_dedup_key(&runtime.path);
        if seen.insert(key) {
            runtime.recommended = result.is_empty();
            result.push(runtime);
        }
    }
    result
}

fn runtime_dedup_key(path: &str) -> String {
    if strip_wsl_uri_prefix(path).is_some() {
        return path.trim().to_string();
    }
    let normalized = path.trim();
    if cfg!(windows) || normalized.contains('\\') || normalized.as_bytes().get(1) == Some(&b':') {
        normalized.replace('/', "\\").to_ascii_lowercase()
    } else {
        normalized.to_string()
    }
}

pub(crate) fn wsl_program_for_host() -> String {
    #[cfg(windows)]
    {
        find_windows_wsl_exe().unwrap_or_else(|| "wsl.exe".to_string())
    }
    #[cfg(not(windows))]
    {
        "wsl.exe".to_string()
    }
}

#[cfg(windows)]
fn find_windows_wsl_exe() -> Option<String> {
    if let Ok(system_root) = env::var("SystemRoot") {
        let candidate = PathBuf::from(system_root).join("System32").join("wsl.exe");
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    if let Ok(path_env) = env::var("PATH") {
        for dir in env::split_paths(&path_env) {
            let candidate = dir.join("wsl.exe");
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
    }
    None
}

#[cfg(windows)]
pub(crate) fn current_windows_discovery_env(appx_install_locations: Vec<PathBuf>) -> WindowsDiscoveryEnv {
    WindowsDiscoveryEnv {
        path_env: env::var("PATH").ok(),
        app_data: env::var_os("APPDATA").map(PathBuf::from),
        local_app_data: env::var_os("LOCALAPPDATA").map(PathBuf::from),
        user_profile: env::var_os("USERPROFILE").map(PathBuf::from),
        program_files: env::var_os("ProgramFiles").map(PathBuf::from),
        program_files_x86: env::var_os("ProgramFiles(x86)").map(PathBuf::from),
        nvm_symlink: env::var_os("NVM_SYMLINK").map(PathBuf::from),
        appx_install_locations,
        include_legacy_nvm4w: true,
    }
}

#[cfg(windows)]
pub(crate) async fn query_windows_appx_install_locations() -> Vec<PathBuf> {
    let script = "@(Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue; \
                  Get-AppxPackage -Name 'OpenAI.ChatGPT-Desktop' -ErrorAction SilentlyContinue) \
                  | Where-Object { $_.InstallLocation } | ForEach-Object { $_.InstallLocation }";
    let mut command = cli_command("powershell.exe");
    command
        .args(["-NoProfile", "-Command", script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let Ok(Ok(output)) = tokio::time::timeout(CODEX_DISCOVERY_PROBE_TIMEOUT, command.output()).await else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
        .collect()
}

#[cfg(windows)]
pub(crate) async fn discover_wsl_codex_runtimes() -> Vec<DiscoveredCodexRuntime> {
    let Some(wsl_exe) = find_windows_wsl_exe() else {
        return Vec::new();
    };
    let mut list_cmd = cli_command(&wsl_exe);
    list_cmd
        .args(["-l", "-q"])
        .env("WSL_UTF8", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let Ok(Ok(output)) = tokio::time::timeout(CODEX_DISCOVERY_PROBE_TIMEOUT, list_cmd.output()).await else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let distros = parse_wsl_distro_list(&output.stdout);
    let probes = distros.into_iter().take(MAX_WSL_DISTROS_TO_PROBE).enumerate().map(|(index, distro)| {
        let wsl_exe = wsl_exe.clone();
        async move {
            let mut probe_cmd = cli_command(&wsl_exe);
            probe_cmd
                .args(["-d", &distro, "--exec", "/bin/sh", "-c", WSL_CODEX_PROBE_SCRIPT])
                .env("WSL_UTF8", "1")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            let Ok(Ok(probe_output)) = tokio::time::timeout(CODEX_DISCOVERY_PROBE_TIMEOUT, probe_cmd.output()).await
            else {
                return None;
            };
            if !probe_output.status.success() {
                return None;
            }
            let linux_path = parse_wsl_codex_probe_output(&probe_output.stdout)?;
            let target = format_wsl_codex_target(&distro, &linux_path);
            Some(DiscoveredCodexRuntime {
                path: target,
                source: CodexRuntimeSource::Wsl,
                label: format!("WSL2 ({distro})"),
                distro: Some(distro),
                is_default_distro: index == 0,
                recommended: false,
            })
        }
    });

    futures::future::join_all(probes).await.into_iter().flatten().collect()
}

pub async fn discover_codex_runtimes() -> Vec<DiscoveredCodexRuntime> {
    #[cfg(windows)]
    {
        let (shell_path, appx_locations, wsl_runtimes) = tokio::join!(
            super::shell_program_path("codex"),
            query_windows_appx_install_locations(),
            discover_wsl_codex_runtimes()
        );
        let env = current_windows_discovery_env(appx_locations);
        let fs_runtimes = discover_windows_filesystem_codex_runtimes(&env);
        let mut combined = Vec::new();
        let (native_fs, desktop_fs): (Vec<_>, Vec<_>) =
            fs_runtimes.into_iter().partition(|item| item.source == CodexRuntimeSource::NativeCli);
        let desktop_keys = desktop_fs.iter().map(|item| runtime_dedup_key(&item.path)).collect::<BTreeSet<_>>();

        combined.extend(native_fs);
        if let Some(path) = shell_path {
            if !desktop_keys.contains(&runtime_dedup_key(&path)) {
                combined.push(DiscoveredCodexRuntime {
                    path,
                    source: CodexRuntimeSource::NativeCli,
                    label: "Codex CLI".to_string(),
                    distro: None,
                    is_default_distro: false,
                    recommended: false,
                });
            }
        }
        combined.extend(desktop_fs);
        combined.extend(wsl_runtimes);
        dedup_and_rank_runtimes(combined)
    }

    #[cfg(not(windows))]
    {
        let mut runtimes = Vec::new();
        for dir in super::common_executable_dirs() {
            let candidate = dir.join("codex");
            if candidate.is_file() {
                runtimes.push(DiscoveredCodexRuntime {
                    path: candidate.to_string_lossy().to_string(),
                    source: CodexRuntimeSource::NativeCli,
                    label: "Codex CLI".to_string(),
                    distro: None,
                    is_default_distro: false,
                    recommended: false,
                });
            }
        }
        if let Some(path) = super::shell_program_path("codex").await {
            runtimes.push(DiscoveredCodexRuntime {
                path,
                source: CodexRuntimeSource::NativeCli,
                label: "Codex CLI".to_string(),
                distro: None,
                is_default_distro: false,
                recommended: false,
            });
        }
        dedup_and_rank_runtimes(runtimes)
    }
}

#[cfg(windows)]
pub(crate) async fn resolve_windows_auto_codex_target() -> Option<String> {
    let fs_only_env = current_windows_discovery_env(Vec::new());
    let fs_runtimes = discover_windows_filesystem_codex_runtimes(&fs_only_env);
    if let Some(native) = fs_runtimes.iter().find(|runtime| runtime.source == CodexRuntimeSource::NativeCli) {
        return Some(native.path.clone());
    }
    if let Some(shell_path) = super::shell_program_path("codex").await {
        return Some(shell_path);
    }
    if let Some(desktop) = fs_runtimes.iter().find(|runtime| runtime.source == CodexRuntimeSource::DesktopApp) {
        return Some(desktop.path.clone());
    }
    let appx_locations = query_windows_appx_install_locations().await;
    if !appx_locations.is_empty() {
        let appx_env = current_windows_discovery_env(appx_locations);
        if let Some(desktop) = discover_windows_filesystem_codex_runtimes(&appx_env)
            .into_iter()
            .find(|runtime| runtime.source == CodexRuntimeSource::DesktopApp)
        {
            return Some(desktop.path);
        }
    }
    discover_wsl_codex_runtimes().await.into_iter().next().map(|runtime| runtime.path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write_file(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, b"stub").unwrap();
    }

    fn utf16le_bytes(text: &str, with_bom: bool) -> Vec<u8> {
        let mut out = Vec::new();
        if with_bom {
            out.extend_from_slice(&[0xFF, 0xFE]);
        }
        for unit in text.encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        out
    }

    #[test]
    fn discovers_windows_chatgpt_desktop_staged_and_msix_packages_in_priority_order() {
        let root = tempfile::tempdir().unwrap();
        let local_app_data = root.path().join("AppDataLocal");
        let program_files = root.path().join("ProgramFiles");

        // Staged Codex Desktop binary under %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe
        let older_staged = local_app_data.join("OpenAI").join("Codex").join("bin").join("100").join("codex.exe");
        let newer_staged = local_app_data.join("OpenAI").join("Codex").join("bin").join("200").join("codex.exe");
        write_file(&older_staged);
        write_file(&newer_staged);

        // MSIX App Execution Alias
        let alias = local_app_data.join("Microsoft").join("WindowsApps").join("codex.exe");
        write_file(&alias);

        // MSIX Packages LocalCache
        let pkg_cache = local_app_data
            .join("Packages")
            .join("OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0")
            .join("LocalCache")
            .join("Local")
            .join("OpenAI")
            .join("Codex")
            .join("bin")
            .join("codex.exe");
        write_file(&pkg_cache);

        // Protected WindowsApps MSIX packages (version 26.1000 must outrank 26.928)
        let msix_old = program_files
            .join("WindowsApps")
            .join("OpenAI.Codex_26.928.3736.0_x64__2p2nqsd0c76g0")
            .join("app")
            .join("resources")
            .join("codex.exe");
        let msix_new = program_files
            .join("WindowsApps")
            .join("OpenAI.Codex_26.1000.1.0_x64__2p2nqsd0c76g0")
            .join("app")
            .join("resources")
            .join("codex.exe");
        write_file(&msix_old);
        write_file(&msix_new);

        let env = WindowsDiscoveryEnv {
            local_app_data: Some(local_app_data),
            program_files: Some(program_files),
            ..Default::default()
        };
        let discovered = discover_windows_filesystem_codex_runtimes(&env);

        assert!(discovered.iter().all(|item| item.source == CodexRuntimeSource::DesktopApp));
        assert!(discovered[0].recommended);
        assert!(discovered[1..].iter().all(|item| !item.recommended));
        // User-writable staged copy comes before WindowsApps alias and MSIX install dir.
        let alias_pos = discovered.iter().position(|item| item.path == alias.to_string_lossy()).unwrap();
        let pkg_cache_pos = discovered.iter().position(|item| item.path == pkg_cache.to_string_lossy()).unwrap();
        let msix_new_pos = discovered.iter().position(|item| item.path == msix_new.to_string_lossy()).unwrap();
        let msix_old_pos = discovered.iter().position(|item| item.path == msix_old.to_string_lossy()).unwrap();
        assert!(alias_pos > 0);
        assert!(alias_pos < pkg_cache_pos);
        assert!(pkg_cache_pos < msix_new_pos);
        assert!(msix_new_pos < msix_old_pos);
    }

    #[test]
    fn discovers_windows_standard_cli_locations_and_deduplicates() {
        let root = tempfile::tempdir().unwrap();
        let app_data = root.path().join("Roaming");
        let local_app_data = root.path().join("Local");
        let user_profile = root.path().join("Home");

        let npm_codex = app_data.join("npm").join("codex.cmd");
        let cargo_codex = user_profile.join(".cargo").join("bin").join("codex.exe");
        let programs_codex = local_app_data.join("Programs").join("OpenAI").join("Codex").join("bin").join("codex.exe");
        let desktop_codex = local_app_data.join("OpenAI").join("Codex").join("bin").join("codex.exe");
        write_file(&npm_codex);
        write_file(&cargo_codex);
        write_file(&programs_codex);
        write_file(&desktop_codex);

        // Put %APPDATA%\npm in PATH as well to verify deduplication.
        let env = WindowsDiscoveryEnv {
            path_env: Some(app_data.join("npm").to_string_lossy().to_string()),
            app_data: Some(app_data),
            local_app_data: Some(local_app_data),
            user_profile: Some(user_profile),
            ..Default::default()
        };
        let discovered = discover_windows_filesystem_codex_runtimes(&env);

        assert_eq!(discovered.len(), 4);
        assert_eq!(discovered[0].path, npm_codex.to_string_lossy());
        assert_eq!(discovered[0].source, CodexRuntimeSource::NativeCli);
        assert!(discovered[0].recommended);
        assert!(discovered.iter().any(|item| item.path == cargo_codex.to_string_lossy()));
        assert!(discovered.iter().any(|item| item.path == programs_codex.to_string_lossy()));
        let desktop = discovered.iter().find(|item| item.path == desktop_codex.to_string_lossy()).unwrap();
        assert_eq!(desktop.source, CodexRuntimeSource::DesktopApp);
    }

    #[test]
    fn windows_apps_alias_in_path_is_classified_as_desktop_app() {
        let root = tempfile::tempdir().unwrap();
        let local_app_data = root.path().join("Local");
        let windows_apps_dir = local_app_data.join("Microsoft").join("WindowsApps");
        let alias = windows_apps_dir.join("codex.exe");
        write_file(&alias);

        let env = WindowsDiscoveryEnv {
            path_env: Some(windows_apps_dir.to_string_lossy().to_string()),
            local_app_data: Some(local_app_data),
            ..Default::default()
        };
        let discovered = discover_windows_filesystem_codex_runtimes(&env);

        assert_eq!(discovered.len(), 1);
        assert_eq!(discovered[0].source, CodexRuntimeSource::DesktopApp);
        assert_eq!(discovered[0].path, alias.to_string_lossy());
    }

    #[test]
    fn appx_install_locations_discover_chatgpt_desktop_msix_without_readable_windowsapps() {
        let root = tempfile::tempdir().unwrap();
        let appx_dir = root.path().join("OpenAI.ChatGPT-Desktop_1.2026.10_x64__2p2nqsd0c76g0");
        let bundled = appx_dir.join("resources").join("codex.exe");
        write_file(&bundled);

        let env = WindowsDiscoveryEnv { appx_install_locations: vec![appx_dir], ..Default::default() };
        let discovered = discover_windows_filesystem_codex_runtimes(&env);

        assert_eq!(discovered.len(), 1);
        assert_eq!(discovered[0].source, CodexRuntimeSource::DesktopApp);
        assert_eq!(discovered[0].path, bundled.to_string_lossy());
    }

    #[test]
    fn parses_wsl_distro_list_in_utf16le_and_utf8_and_filters_internal_distros() {
        let utf16_bom = utf16le_bytes("Ubuntu-24.04\r\ndocker-desktop\r\ndocker-desktop-data\r\nDebian\r\n", true);
        assert_eq!(parse_wsl_distro_list(&utf16_bom), vec!["Ubuntu-24.04", "Debian"]);

        let utf16_no_bom = utf16le_bytes("Ubuntu\r\nArch\r\n", false);
        assert_eq!(parse_wsl_distro_list(&utf16_no_bom), vec!["Ubuntu", "Arch"]);

        let utf8 = "\u{feff}Ubuntu\nUbuntu\n-bad-flag\nbad distro;rm -rf\nFedoraLinux-42\n".as_bytes();
        assert_eq!(parse_wsl_distro_list(utf8), vec!["Ubuntu", "FedoraLinux-42"]);
    }

    #[test]
    fn parses_wsl_probe_output_ignoring_windows_mnt_paths_and_selecting_newest_node_version() {
        let with_mnt_leak = format!(
            "noise\n{CODEX_PATH_MARKER}\n/mnt/c/Users/Alice/AppData/Roaming/npm/codex\n/home/alice/.local/bin/codex\n{CODEX_VERSIONED_MARKER}\n"
        );
        assert_eq!(
            parse_wsl_codex_probe_output(with_mnt_leak.as_bytes()).as_deref(),
            Some("/home/alice/.local/bin/codex")
        );

        let versioned_only = format!(
            "{CODEX_PATH_MARKER}\n/mnt/c/Program Files/nodejs/codex\n{CODEX_VERSIONED_MARKER}\n\
             /home/alice/.nvm/versions/node/v9.11.2/bin/codex\n\
             /home/alice/.nvm/versions/node/v22.14.0/bin/codex\n\
             /home/alice/.nvm/versions/node/v20.19.1/bin/codex\n"
        );
        assert_eq!(
            parse_wsl_codex_probe_output(versioned_only.as_bytes()).as_deref(),
            Some("/home/alice/.nvm/versions/node/v22.14.0/bin/codex")
        );

        let mnt_only =
            format!("{CODEX_PATH_MARKER}\n/mnt/c/Users/Alice/AppData/Roaming/npm/codex\n{CODEX_VERSIONED_MARKER}\n");
        assert_eq!(parse_wsl_codex_probe_output(mnt_only.as_bytes()), None);
    }

    #[test]
    fn parses_and_validates_wsl_codex_targets_against_injection() {
        assert_eq!(parse_wsl_codex_target("C:\\Tools\\codex.exe").unwrap(), None);
        assert_eq!(parse_wsl_codex_target("/usr/local/bin/codex").unwrap(), None);

        let abs = parse_wsl_codex_target("wsl://Ubuntu-24.04/home/alice/.nvm/versions/node/v22.14.0/bin/codex")
            .unwrap()
            .unwrap();
        assert_eq!(abs.distro, "Ubuntu-24.04");
        assert_eq!(abs.program, "/home/alice/.nvm/versions/node/v22.14.0/bin/codex");
        assert_eq!(
            format_wsl_codex_target(&abs.distro, &abs.program),
            "wsl://Ubuntu-24.04/home/alice/.nvm/versions/node/v22.14.0/bin/codex"
        );

        let double_slash = parse_wsl_codex_target("wsl://Ubuntu//usr/local/bin/codex").unwrap().unwrap();
        assert_eq!(double_slash.program, "/usr/local/bin/codex");

        let bare = parse_wsl_codex_target("wsl://Ubuntu/codex").unwrap().unwrap();
        assert_eq!(bare.distro, "Ubuntu");
        assert_eq!(bare.program, "codex");

        let shorthand = parse_wsl_codex_target("wsl://Ubuntu").unwrap().unwrap();
        assert_eq!(shorthand.distro, "Ubuntu");
        assert_eq!(shorthand.program, "codex");

        for invalid in [
            "wsl://",
            "wsl:///usr/bin/codex",
            "wsl://-d/usr/bin/codex",
            "wsl://Ubuntu;whoami/codex",
            "wsl://Ubuntu name/codex",
            "wsl://../codex",
            "wsl://Ubuntu/-flag",
            "wsl://Ubuntu/KEY=VAL",
            "wsl://Ubuntu/usr/bin/codex\nrm -rf /",
            r"wsl://Ubuntu/C:\codex.exe",
        ] {
            let err = parse_wsl_codex_target(invalid).unwrap_err();
            assert!(err.contains("[codexCliPathInvalid]"), "expected rejection for {invalid:?}, got {err}");
        }
    }

    #[test]
    fn builds_wsl_codex_command_safely_with_posix_path_and_user_env() {
        let target = WslCodexTarget {
            distro: "Ubuntu-24.04".to_string(),
            program: "/home/alice/.nvm/versions/node/v22.14.0/bin/codex".to_string(),
        };
        let env = vec![
            ("HTTPS_PROXY".to_string(), "http://10.0.0.2:7890".to_string()),
            ("PATH".to_string(), "/custom/linux/bin:/usr/bin".to_string()),
        ];

        let spec = build_wsl_codex_command(r"C:\Windows\System32\wsl.exe", &target, &env);

        assert_eq!(spec.program, r"C:\Windows\System32\wsl.exe");
        assert_eq!(spec.args[0], "-d");
        assert_eq!(spec.args[1], "Ubuntu-24.04");
        assert_eq!(spec.args[2], "--exec");
        assert_eq!(spec.args[3], "/usr/bin/env");
        assert_eq!(
            spec.args[4],
            "PATH=/home/alice/.nvm/versions/node/v22.14.0/bin:/custom/linux/bin:/usr/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/sbin:/bin"
        );
        assert_eq!(spec.args[5], "HTTPS_PROXY=http://10.0.0.2:7890");
        assert_eq!(spec.args[6], "/home/alice/.nvm/versions/node/v22.14.0/bin/codex");
    }

    #[test]
    fn converts_windows_paths_to_wsl_mount_paths() {
        assert_eq!(
            windows_path_to_wsl_path(r"C:\Users\Alice\.dbx\bin\dbx-mcp.exe").as_deref(),
            Some("/mnt/c/Users/Alice/.dbx/bin/dbx-mcp.exe")
        );
        assert_eq!(
            windows_path_to_wsl_path(r"\\?\D:\Temp\dbx-ai-images\attachment-1.png").as_deref(),
            Some("/mnt/d/Temp/dbx-ai-images/attachment-1.png")
        );
        assert_eq!(windows_path_to_wsl_path(r"C:\").as_deref(), Some("/mnt/c"));
        assert_eq!(windows_path_to_wsl_path("/usr/local/bin/dbx-mcp-server"), None);
        assert_eq!(windows_path_to_wsl_path("dbx-mcp-server"), None);
        assert_eq!(windows_path_to_wsl_path(r"\\server\share\dbx-mcp.exe"), None);
    }

    #[test]
    fn windows_npm_shim_and_program_selection_helpers_work_cross_platform() {
        let dir = tempfile::tempdir().unwrap();
        let extensionless = dir.path().join("codex");
        let cmd = dir.path().join("codex.cmd");
        let node = dir.path().join("node.exe");
        let codex_js = dir.path().join("node_modules").join("@openai").join("codex").join("bin").join("codex.js");
        write_file(&extensionless);
        write_file(&cmd);
        write_file(&node);
        write_file(&codex_js);

        let output = format!("{}\n{}\n", extensionless.display(), cmd.display());
        assert_eq!(first_windows_program_path(&output).as_deref(), Some(cmd.to_string_lossy().as_ref()));

        let shim = windows_npm_codex_shim_command(cmd.to_string_lossy().as_ref()).unwrap();
        assert_eq!(shim.program, node.to_string_lossy());
        assert_eq!(shim.args, vec![codex_js.to_string_lossy().to_string()]);

        // Ensure probe script stays POSIX-safe and excludes /mnt/* Windows PATH entries.
        assert!(WSL_CODEX_PROBE_SCRIPT.contains(CODEX_PATH_MARKER));
        assert!(WSL_CODEX_PROBE_SCRIPT.contains(CODEX_VERSIONED_MARKER));
        assert!(WSL_CODEX_PROBE_SCRIPT.contains("/mnt/*) return 0 ;;"));
    }
}
