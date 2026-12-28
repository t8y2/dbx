use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSupportInfo {
    pub app_version: String,
    pub runtime: &'static str,
    pub os_name: String,
    pub os_version: Option<String>,
    pub arch: String,
    #[cfg(target_os = "linux")]
    pub desktop_environment: Option<String>,
}

#[tauri::command]
pub async fn get_app_support_info() -> AppSupportInfo {
    current_app_support_info()
}

pub(crate) fn current_app_support_info() -> AppSupportInfo {
    let (os_name, os_version) = platform_product();
    AppSupportInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        runtime: "desktop",
        os_name,
        os_version,
        arch: std::env::consts::ARCH.to_string(),
        #[cfg(target_os = "linux")]
        desktop_environment: linux_desktop_environment(|key| std::env::var(key).ok()),
    }
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn format_support_info_for_native_about() -> String {
    let info = current_app_support_info();
    let operating_system = format_operating_system(&info);

    ["Desktop".to_string(), unknown_if_empty(&operating_system), unknown_if_empty(&info.arch)].join(" • ")
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn format_support_info_for_clipboard(promoted: Option<&str>) -> String {
    let info = current_app_support_info();
    let operating_system = format_operating_system(&info);

    [
        format!("DBX Version: {}", clipboard_version(&info.app_version, promoted)),
        "Runtime: Desktop".to_string(),
        format!("Operating System: {}", unknown_if_empty(&operating_system)),
        format!("Architecture: {}", unknown_if_empty(&info.arch)),
    ]
    .join("\n")
}

/// Version line for the copied report. Matches what Settings → About does for a
/// promoted build: the stable version with the exact build in parentheses, so a
/// bug report still names the build that was actually installed.
#[cfg(any(target_os = "macos", test))]
fn clipboard_version(app_version: &str, promoted: Option<&str>) -> String {
    match dbx_platform::version::promoted_base_version(app_version, promoted) {
        Some(base) => format!("v{base} ({})", dbx_platform::version::normalize_version(app_version)),
        None => normalize_app_version(app_version),
    }
}

#[cfg(any(target_os = "macos", test))]
fn format_operating_system(info: &AppSupportInfo) -> String {
    let operating_system = [Some(info.os_name.as_str()), info.os_version.as_deref()]
        .into_iter()
        .flatten()
        .filter(|part| !part.trim().is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    operating_system
}

#[cfg(any(target_os = "macos", test))]
fn normalize_app_version(version: &str) -> String {
    let trimmed = version.trim();
    if trimmed.is_empty() {
        return "Unknown".to_string();
    }
    if trimmed.starts_with('v') || trimmed.starts_with('V') {
        format!("v{}", &trimmed[1..])
    } else {
        format!("v{trimmed}")
    }
}

#[cfg(any(target_os = "macos", test))]
fn unknown_if_empty(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        "Unknown".to_string()
    } else {
        trimmed.to_string()
    }
}

#[cfg(target_os = "macos")]
fn platform_product() -> (String, Option<String>) {
    let name = command_first_line("sw_vers", &["-productName"]).unwrap_or_else(|| std::env::consts::OS.to_string());
    (name, command_first_line("sw_vers", &["-productVersion"]))
}

#[cfg(target_os = "windows")]
fn platform_product() -> (String, Option<String>) {
    let version = command_first_line("cmd", &["/C", "ver"]).and_then(|line| extract_windows_version(&line));
    ("Windows".to_string(), version)
}

#[cfg(any(target_os = "windows", test))]
fn extract_windows_version(line: &str) -> Option<String> {
    line.split(|ch: char| !ch.is_ascii_digit() && ch != '.')
        .filter(|token| {
            token.contains('.')
                && token.split('.').all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
        })
        .max_by_key(|token| token.len())
        .map(ToOwned::to_owned)
}

#[cfg(target_os = "linux")]
fn platform_product() -> (String, Option<String>) {
    // os-release(5) gives /etc precedence. Keep both fields from the same file.
    let release = std::fs::read_to_string("/etc/os-release")
        .or_else(|_| std::fs::read_to_string("/usr/lib/os-release"))
        .unwrap_or_default();
    linux_product(&release)
}

#[cfg(any(target_os = "linux", test))]
fn linux_product(release: &str) -> (String, Option<String>) {
    let field = |key| parse_os_release_value(release, key);
    let name =
        field("PRETTY_NAME").or_else(|| field("NAME")).or_else(|| field("ID")).unwrap_or_else(|| "Linux".to_string());
    let version = field("VERSION_ID").or_else(|| field("VERSION"));
    (name, version)
}

#[cfg(any(target_os = "linux", test))]
fn linux_desktop_environment(get_env: impl Fn(&str) -> Option<String>) -> Option<String> {
    for value in ["XDG_CURRENT_DESKTOP", "XDG_SESSION_DESKTOP", "DESKTOP_SESSION"].into_iter().filter_map(get_env) {
        // Prefer the first known desktop: a session can precede it (ubuntu:GNOME),
        // and a compatibility desktop can follow it (Budgie:GNOME).
        // Keep unfamiliar desktop IDs, but never copy a session path or control characters.
        let mut fallback = None;
        for id in value.split(':').map(str::trim) {
            if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) {
                continue;
            }
            let desktop = match id.to_ascii_lowercase().as_str() {
                "gnome" | "gnome-wayland" | "gnome-xorg" => "GNOME",
                "kde" | "plasma" | "plasmawayland" | "plasmax11" => "KDE Plasma",
                "xfce" | "xfce4" => "Xfce",
                "x-cinnamon" | "cinnamon" => "Cinnamon",
                "mate" => "MATE",
                "lxqt" => "LXQt",
                "lxde" => "LXDE",
                "budgie" => "Budgie",
                "cosmic" => "COSMIC",
                "pantheon" => "Pantheon",
                "unity" => "Unity",
                _ => {
                    fallback.get_or_insert(id);
                    continue;
                }
            };
            return Some(desktop.to_string());
        }
        if let Some(id) = fallback {
            return Some(id.to_string());
        }
    }
    None
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn platform_product() -> (String, Option<String>) {
    (std::env::consts::OS.to_string(), None)
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn command_first_line(command: &str, args: &[&str]) -> Option<String> {
    let mut process = dbx_core::process::new_std_command(command);
    process.args(args);
    let output = process.output().ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8_lossy(&output.stdout).lines().map(str::trim).find(|line| !line.is_empty()).map(ToOwned::to_owned)
}

#[cfg(any(target_os = "linux", test))]
fn parse_os_release_value(content: &str, key: &str) -> Option<String> {
    for line in content.lines().rev() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((name, value)) = line.split_once('=') else {
            continue;
        };
        if name.trim() != key {
            continue;
        }
        let value = unquote_os_release_value(value.trim());
        let value = value.trim();
        return (!value.is_empty()).then(|| value.to_string());
    }
    None
}

#[cfg(any(target_os = "linux", test))]
fn unquote_os_release_value(value: &str) -> String {
    let quoted = value
        .strip_prefix('"')
        .and_then(|inner| inner.strip_suffix('"'))
        .or_else(|| value.strip_prefix('\'').and_then(|inner| inner.strip_suffix('\'')));
    let Some(inner) = quoted else {
        return value.to_string();
    };
    inner.replace("\\\"", "\"").replace("\\'", "'").replace("\\\\", "\\")
}

#[cfg(test)]
mod tests {
    use super::{
        clipboard_version, extract_windows_version, format_support_info_for_clipboard,
        format_support_info_for_native_about, linux_desktop_environment, linux_product, normalize_app_version,
        parse_os_release_value, unknown_if_empty, unquote_os_release_value,
    };

    #[test]
    fn normalizes_app_version_for_support_info() {
        assert_eq!(normalize_app_version("0.5.50"), "v0.5.50");
        assert_eq!(normalize_app_version("v0.5.50"), "v0.5.50");
        assert_eq!(normalize_app_version("V0.5.50"), "v0.5.50");
        assert_eq!(normalize_app_version(""), "Unknown");
    }

    #[test]
    fn formats_unknown_for_empty_support_info_values() {
        assert_eq!(unknown_if_empty(""), "Unknown");
        assert_eq!(unknown_if_empty(" aarch64 "), "aarch64");
    }

    #[test]
    fn formats_native_about_support_info_compactly() {
        let text = format_support_info_for_native_about();
        assert!(text.contains("Desktop"));
        assert!(!text.contains("DBX Version:"));
        assert!(!text.contains('\n'));
    }

    #[test]
    fn formats_clipboard_support_info_with_labels() {
        let text = format_support_info_for_clipboard(None);
        assert!(text.contains("DBX Version:"));
        assert!(text.contains("Runtime:"));
        assert!(text.contains("Operating System:"));
        assert!(text.contains("Architecture:"));
    }

    #[test]
    fn clipboard_support_info_matches_the_stable_version_of_a_promoted_build() {
        // `CARGO_PKG_VERSION` is a plain version in tests, so drive the branch
        // directly with a prerelease build string.
        assert_eq!(
            clipboard_version("0.6.67-beta.20261105.1", Some("0.6.67-beta.20261105.1")),
            "v0.6.67 (0.6.67-beta.20261105.1)"
        );
        assert_eq!(clipboard_version("0.6.67-beta.20261105.1", None), "v0.6.67-beta.20261105.1");
        assert_eq!(
            clipboard_version("0.6.67-beta.20261105.1", Some("0.6.67-beta.20261105.2")),
            "v0.6.67-beta.20261105.1"
        );
        assert_eq!(clipboard_version("0.6.67", Some("0.6.67")), "v0.6.67");
    }

    #[test]
    fn parses_linux_os_release_values() {
        let content = r#"
NAME="Ubuntu"
VERSION_ID="24.04"
PRETTY_NAME="Ubuntu 24.04.1 LTS"
"#;

        assert_eq!(linux_product(content), ("Ubuntu 24.04.1 LTS".to_string(), Some("24.04".to_string())));
    }

    #[test]
    fn falls_back_when_linux_release_fields_are_missing_or_blank() {
        for (content, name, version) in [
            ("PRETTY_NAME='  '\nNAME='openSUSE Leap'\nVERSION_ID=15.6", "openSUSE Leap", Some("15.6")),
            ("NAME=Debian\nVERSION_ID=\nVERSION='12 (bookworm)'", "Debian", Some("12 (bookworm)")),
            ("PRETTY_NAME='Arch Linux'", "Arch Linux", None),
            ("ID=alpine\nVERSION_ID=3.21", "alpine", Some("3.21")),
            ("VERSION_ID=9", "Linux", Some("9")),
            ("# missing or unreadable os-release", "Linux", None),
        ] {
            let (os_name, os_version) = linux_product(content);
            assert_eq!((os_name.as_str(), os_version.as_deref()), (name, version), "{content}");
        }
    }

    #[test]
    fn returns_none_for_missing_linux_os_release_value() {
        assert_eq!(parse_os_release_value("NAME=Ubuntu\n", "PRETTY_NAME"), None);
    }

    #[test]
    fn reports_the_current_desktop_before_session_fallbacks() {
        for (current, session, legacy, expected) in [
            ("ubuntu:GNOME", "ubuntu", "ubuntu", Some("GNOME")),
            ("GNOME-Classic:GNOME", "", "", Some("GNOME")),
            ("Budgie:GNOME", "", "", Some("Budgie")),
            ("COSMIC:GNOME", "", "", Some("COSMIC")),
            ("KDE", "gnome", "", Some("KDE Plasma")),
            ("X-Cinnamon", "", "", Some("Cinnamon")),
            ("sway", "gnome", "", Some("sway")),
            (" ", "xfce", "plasma", Some("Xfce")),
            ("", "", "plasmawayland", Some("KDE Plasma")),
            ("", "", "/home/example/private-session", None),
            ("bad\nlabel", "", "", None),
            ("", "", "", None),
        ] {
            let desktop = linux_desktop_environment(|key| match key {
                "XDG_CURRENT_DESKTOP" => Some(current.to_string()),
                "XDG_SESSION_DESKTOP" => Some(session.to_string()),
                "DESKTOP_SESSION" => Some(legacy.to_string()),
                _ => None,
            });
            assert_eq!(desktop.as_deref(), expected, "{current}/{session}/{legacy}");
        }
        assert_eq!(linux_desktop_environment(|_| None), None);
    }

    #[test]
    fn extracts_windows_version_from_english_output() {
        assert_eq!(
            extract_windows_version("Microsoft Windows [Version 10.0.26200.8655]").as_deref(),
            Some("10.0.26200.8655")
        );
    }

    #[test]
    fn extracts_windows_version_from_lossy_output() {
        assert_eq!(
            extract_windows_version("Microsoft Windows [�汾 10.0.26200.8655]").as_deref(),
            Some("10.0.26200.8655")
        );
    }

    #[test]
    fn returns_none_for_missing_windows_version() {
        assert_eq!(extract_windows_version("Microsoft Windows"), None);
    }

    #[test]
    fn rejects_malformed_windows_version_tokens() {
        assert_eq!(extract_windows_version(""), None);
        assert_eq!(extract_windows_version("10."), None);
        assert_eq!(extract_windows_version(".10"), None);
        assert_eq!(extract_windows_version("1..2"), None);
        assert_eq!(extract_windows_version("..."), None);
    }

    #[test]
    fn picks_longest_windows_version_candidate() {
        assert_eq!(extract_windows_version("cmd 1.0 build 10.0.26200.8655").as_deref(), Some("10.0.26200.8655"));
    }

    #[test]
    fn extracts_windows_version_from_gbk_bytes_decoded_lossily() {
        let mut raw = b"Microsoft Windows [".to_vec();
        raw.extend_from_slice(&[0xB0, 0xE6, 0xB1, 0xBE]);
        raw.extend_from_slice(b" 10.0.26200.8655]");
        let line = String::from_utf8_lossy(&raw);
        assert_eq!(extract_windows_version(&line).as_deref(), Some("10.0.26200.8655"));
    }

    #[test]
    fn formats_windows_operating_system_without_duplicated_name() {
        let info = super::AppSupportInfo {
            app_version: "0.5.52".to_string(),
            runtime: "desktop",
            os_name: "Windows".to_string(),
            os_version: Some("10.0.26200.8655".to_string()),
            arch: "x86_64".to_string(),
            #[cfg(target_os = "linux")]
            desktop_environment: None,
        };
        assert_eq!(super::format_operating_system(&info), "Windows 10.0.26200.8655");
    }

    #[test]
    fn unquotes_linux_os_release_escapes() {
        assert_eq!(unquote_os_release_value(r#""A \"quoted\" value""#), "A \"quoted\" value");
    }
}
