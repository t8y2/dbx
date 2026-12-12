//! Pure WebView2 runtime location and health classification.
//!
//! This module is deliberately dependency-free: it only uses `std`, so it can be
//! compiled and tested on its own. On Windows the package's unit-test binary
//! links tauri, which imports `TaskDialogIndirect` from the legacy comctl32 and
//! therefore never starts a test run (exit code 0xc0000139,
//! STATUS_ENTRYPOINT_NOT_FOUND) unless the executable carries a comctl32 v6
//! manifest. `src-tauri/tests/webview2_location.rs` includes this file as a
//! standalone test target, so these checks run on any machine (and in the Linux
//! CI test job) without that manifest.
//!
//! The Win32/registry side lives in `webview2_preflight`: it reads the EdgeUpdate
//! `location`/`pv` values, then hands the resolved inputs to
//! [`runtime_health_from`].

use std::path::{Path, PathBuf};

/// Folder every Evergreen runtime root shares below `ProgramFiles`,
/// `ProgramFiles(x86)` and `LOCALAPPDATA`.
pub(crate) const EVERGREEN_APPLICATION_PATH: [&str; 3] = ["Microsoft", "EdgeWebView", "Application"];

/// Health of the WebView2 runtime as seen by this process.
///
/// Distinguishing these three states is what keeps DBX from blaming security
/// software for a broken runtime installation:
/// - [`Available`](WebView2RuntimeHealth::Available): the runtime files were
///   found or the installation check was bypassed. Window creation is untested.
/// - [`Missing`](WebView2RuntimeHealth::Missing): nothing registered; Tauri would
///   show its generic English dialog and fail. Show install guidance.
/// - [`RegisteredButDamaged`](WebView2RuntimeHealth::RegisteredButDamaged): a
///   version is registered (so Tauri's own version check passes!) but the runtime
///   files are gone/corrupted. This is the state that produced the misleading
///   "enterprise compatibility mode" dialog on one affected client: the window
///   creation failed for minutes while DBX blamed AV blocking. Tell the user to
///   repair WebView2.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WebView2RuntimeHealth {
    Available,
    Missing,
    RegisteredButDamaged,
}

impl WebView2RuntimeHealth {
    /// Stable token for `startup.log` diagnostics.
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Available => "available",
            Self::Missing => "missing",
            Self::RegisteredButDamaged => "registered_but_damaged",
        }
    }
}

/// `parent\Microsoft\EdgeWebView\Application` as a real path, built component by
/// component so the same tree shape exists on every platform the tests run on.
pub(crate) fn application_dir(parent: &Path) -> PathBuf {
    let mut root = parent.to_path_buf();
    for part in EVERGREEN_APPLICATION_PATH {
        root.push(part);
    }
    root
}

/// Directories that may host the Evergreen runtime, in lookup order.
///
/// The EdgeUpdate-registered `location` comes first: it is the runtime's own
/// record of where it was installed, so it remains correct when
/// `ProgramFiles`/`ProgramFiles(x86)` point at a different drive than the one
/// WebView2 lives on (#16646). Per-machine 32/64-bit and per-user environment
/// folders stay as fallbacks for a missing or unrecognized registry value.
pub(crate) fn evergreen_application_roots_from(
    registry_location: Option<&str>,
    program_files_x86: Option<&str>,
    program_files: Option<&str>,
    local_app_data: Option<&str>,
) -> Vec<(PathBuf, &'static str)> {
    let mut roots: Vec<(PathBuf, &'static str)> = Vec::new();
    let mut push = |path: PathBuf, source: &'static str| {
        if !roots.iter().any(|(known, _source)| known.as_os_str().eq_ignore_ascii_case(path.as_os_str())) {
            roots.push((path, source));
        }
    };
    if let Some(location) = registry_location {
        if let Some(root) = application_root_from_location(Path::new(location.trim())) {
            push(root, "registry_location");
        }
    }
    for (value, source) in
        [(program_files_x86, "program_files_x86"), (program_files, "program_files"), (local_app_data, "local_appdata")]
    {
        if let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) {
            push(application_dir(Path::new(value)), source);
        }
    }
    roots
}

/// EdgeUpdate records `location` as the `...\Microsoft\EdgeWebView\Application`
/// folder itself. Accept the `EdgeWebView` parent too, and ignore any other shape
/// so a malformed value cannot shadow the environment-derived fallbacks.
pub(crate) fn application_root_from_location(location: &Path) -> Option<PathBuf> {
    let file_name = location.file_name().and_then(|name| name.to_str())?;
    if file_name.eq_ignore_ascii_case("Application") {
        Some(location.to_path_buf())
    } else if file_name.eq_ignore_ascii_case("EdgeWebView") {
        Some(location.join("Application"))
    } else {
        None
    }
}

/// A fixed runtime is usable when its folder holds the browser executable.
pub(crate) fn has_fixed_runtime_files(folder: &Path) -> bool {
    folder.join("msedgewebview2.exe").is_file()
}

/// Decide the runtime health from already-resolved inputs, so every branch is
/// testable without touching the real registry or environment.
///
/// `registered_version` is the version the runtime claims to have; `roots` are
/// the candidate `EdgeWebView\Application` folders in lookup order.
pub(crate) fn runtime_health_from(
    fixed_runtime: Option<&Path>,
    registered_version: Option<&str>,
    roots: &[(PathBuf, &'static str)],
) -> WebView2RuntimeHealth {
    if let Some(folder) = fixed_runtime {
        return if has_fixed_runtime_files(folder) {
            WebView2RuntimeHealth::Available
        } else {
            WebView2RuntimeHealth::RegisteredButDamaged
        };
    }
    let Some(registered_version) = registered_version else {
        return WebView2RuntimeHealth::Missing;
    };
    let mut runtime_files_found = false;
    for (root, _source) in roots {
        // The reported version is the strongest signal: a matching folder is
        // healthy even when the updater left multiple versions behind.
        if root.join(registered_version).join("msedgewebview2.exe").is_file() {
            return WebView2RuntimeHealth::Available;
        }
        let Ok(entries) = std::fs::read_dir(root) else { continue };
        for entry in entries.flatten() {
            if entry.path().join("msedgewebview2.exe").is_file() {
                runtime_files_found = true;
            }
        }
    }
    if runtime_files_found {
        WebView2RuntimeHealth::Available
    } else {
        WebView2RuntimeHealth::RegisteredButDamaged
    }
}

// ---------------------------------------------------------------------------
// Tests. Fake Evergreen trees are built under %TEMP% and passed in directly, so
// no test reads or writes the real registry, environment or Program Files.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    /// Instance version and redirected `ProgramFiles` values reported in #16646.
    const INSTALLED_VERSION: &str = "158.0.4370.61";
    const REDIRECTED_PROGRAM_FILES_X86: &str = r"D:\Program Files (x86)";
    const REDIRECTED_PROGRAM_FILES: &str = r"D:\Program Files";

    /// Throwaway `<temp>/<label>/Microsoft/EdgeWebView/Application` tree. The
    /// outer folder stands in for a `ProgramFiles(x86)` value, the inner one for
    /// the EdgeUpdate `location`.
    struct FakeInstallation {
        program_files: PathBuf,
    }

    impl FakeInstallation {
        fn new(label: &str, versions: &[(&str, bool)]) -> Self {
            use std::sync::atomic::{AtomicU32, Ordering};
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let program_files = std::env::temp_dir().join(format!(
                "dbx-webview2-{label}-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let application = application_dir(&program_files);
            std::fs::create_dir_all(&application).expect("create fake application folder");
            for (version, with_executable) in versions {
                let folder = application.join(version);
                std::fs::create_dir_all(&folder).expect("create fake version folder");
                if *with_executable {
                    std::fs::write(folder.join("msedgewebview2.exe"), b"stub").expect("write fake runtime");
                }
            }
            Self { program_files }
        }

        fn program_files_value(&self) -> String {
            self.program_files.to_string_lossy().into_owned()
        }

        /// The folder an EdgeUpdate `location` value would name.
        fn location_value(&self) -> String {
            application_dir(&self.program_files).to_string_lossy().into_owned()
        }
    }

    impl Drop for FakeInstallation {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.program_files);
        }
    }

    #[test]
    fn exposes_the_startup_log_tokens() {
        assert_eq!(WebView2RuntimeHealth::Available.as_str(), "available");
        assert_eq!(WebView2RuntimeHealth::Missing.as_str(), "missing");
        assert_eq!(WebView2RuntimeHealth::RegisteredButDamaged.as_str(), "registered_but_damaged");
    }

    #[test]
    fn registry_location_rescues_a_redirected_program_files() {
        // Precondition: no runtime below the redirected drive, which is what makes
        // environment-only roots look damaged exactly like the reported case.
        assert!(
            !application_dir(Path::new(REDIRECTED_PROGRAM_FILES_X86)).exists(),
            "{REDIRECTED_PROGRAM_FILES_X86} has a WebView2 runtime; the test needs it absent"
        );
        let installed = FakeInstallation::new("registered", &[(INSTALLED_VERSION, true)]);

        // Before the fix the environment variables were the only source, so the
        // runtime on C: was never probed and the machine was blocked.
        let environment_only = evergreen_application_roots_from(
            None,
            Some(REDIRECTED_PROGRAM_FILES_X86),
            Some(REDIRECTED_PROGRAM_FILES),
            None,
        );
        assert_eq!(
            runtime_health_from(None, Some(INSTALLED_VERSION), &environment_only),
            WebView2RuntimeHealth::RegisteredButDamaged
        );

        // With the EdgeUpdate location first, the same machine is recognised.
        let location = installed.location_value();
        let roots = evergreen_application_roots_from(
            Some(&location),
            Some(REDIRECTED_PROGRAM_FILES_X86),
            Some(REDIRECTED_PROGRAM_FILES),
            None,
        );
        assert_eq!(
            roots.first().map(|(path, source)| (path.clone(), *source)),
            Some((PathBuf::from(&location), "registry_location"))
        );
        assert_eq!(runtime_health_from(None, Some(INSTALLED_VERSION), &roots), WebView2RuntimeHealth::Available);
    }

    #[test]
    fn broken_or_missing_registration_stays_damaged() {
        // Registered but the folder holds no runtime: the original verdict survives.
        let empty = FakeInstallation::new("empty", &[(INSTALLED_VERSION, false)]);
        let empty_location = empty.location_value();
        let roots = evergreen_application_roots_from(
            Some(&empty_location),
            Some(REDIRECTED_PROGRAM_FILES_X86),
            Some(REDIRECTED_PROGRAM_FILES),
            None,
        );
        assert_eq!(
            runtime_health_from(None, Some(INSTALLED_VERSION), &roots),
            WebView2RuntimeHealth::RegisteredButDamaged
        );

        // A location that does not exist at all is equally unusable.
        let absent = FakeInstallation::new("absent", &[]);
        let absent_location = application_dir(&absent.program_files.join("never-installed"));
        let roots = evergreen_application_roots_from(Some(&absent_location.to_string_lossy()), None, None, None);
        assert_eq!(
            runtime_health_from(None, Some(INSTALLED_VERSION), &roots),
            WebView2RuntimeHealth::RegisteredButDamaged
        );

        // An unrecognized registry shape is ignored, leaving the environment fallbacks.
        let odd_location = absent.program_files.join("Installers");
        let roots = evergreen_application_roots_from(Some(&odd_location.to_string_lossy()), None, None, None);
        assert!(roots.is_empty(), "unexpected roots: {roots:?}");

        // Nothing registered: genuinely missing rather than damaged.
        assert_eq!(runtime_health_from(None, None, &roots), WebView2RuntimeHealth::Missing);
    }

    #[test]
    fn agreeing_environment_and_registry_probe_the_folder_once() {
        let installed = FakeInstallation::new("agreeing", &[(INSTALLED_VERSION, true)]);
        let location = installed.location_value();
        let program_files = installed.program_files_value();
        let roots = evergreen_application_roots_from(Some(&location), Some(&program_files), Some(&program_files), None);
        assert_eq!(roots.len(), 1, "the same folder must not be probed twice: {roots:?}");
        assert_eq!(runtime_health_from(None, Some(INSTALLED_VERSION), &roots), WebView2RuntimeHealth::Available);

        // A stale version in a leftover folder still counts as available, exactly as before.
        let older = FakeInstallation::new("older", &[(INSTALLED_VERSION, false), ("151.0.4123.30", true)]);
        let older_location = older.location_value();
        let roots = evergreen_application_roots_from(Some(&older_location), None, None, None);
        assert_eq!(runtime_health_from(None, Some(INSTALLED_VERSION), &roots), WebView2RuntimeHealth::Available);
    }

    #[test]
    fn accepts_application_and_edgewebview_location_shapes() {
        // The shape is read from the last component, so the fixtures are built with host
        // separators: a Windows literal is one single component on the Linux CI hosts.
        let parent = Path::new(r"C:\Program Files (x86)").join("Microsoft").join("EdgeWebView");
        let application = parent.join("Application");
        assert_eq!(application_root_from_location(&application), Some(application.clone()));
        assert_eq!(application_root_from_location(&parent), Some(application));
        // Unrecognized shapes are ignored so the environment fallbacks still apply.
        assert_eq!(application_root_from_location(&parent.with_file_name("Temp")), None);
        assert_eq!(application_root_from_location(Path::new("")), None);
    }

    #[test]
    fn fixed_runtime_folder_keeps_its_own_file_check() {
        let broken = FakeInstallation::new("fixed-broken", &[]);
        let folder = broken.program_files.join("fixed-runtime");
        std::fs::create_dir_all(&folder).expect("create fake fixed runtime folder");
        assert_eq!(runtime_health_from(Some(&folder), None, &[]), WebView2RuntimeHealth::RegisteredButDamaged);
        std::fs::write(folder.join("msedgewebview2.exe"), b"stub").expect("write fake fixed runtime");
        assert_eq!(runtime_health_from(Some(&folder), None, &[]), WebView2RuntimeHealth::Available);
    }
}
