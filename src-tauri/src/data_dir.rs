use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub const DATA_DIR_ARG: &str = "--data-dir";

#[cfg(target_os = "windows")]
const PORTABLE_MARKER: &str = "portable.dbx";
#[cfg(target_os = "windows")]
const INSTALLER_MARKER: &str = "uninstall.exe";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DataDirMode {
    Default,
    CliOverride,
    EnvOverride,
    Portable { exe_dir: PathBuf },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataDirResolution {
    pub data_dir: PathBuf,
    pub default_data_dir: PathBuf,
    pub mode: DataDirMode,
    portable_data_dir: Option<PathBuf>,
}

impl DataDirResolution {
    /// Resolve aliases before deriving the lock so two paths to one database
    /// cannot accidentally start separate writers.
    pub fn prepare(&mut self) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.data_dir)?;
        self.data_dir = std::fs::canonicalize(&self.data_dir)?;
        Ok(())
    }

    pub fn single_instance_secret(&self) -> String {
        let path = self.data_dir.as_os_str();
        #[cfg(target_os = "windows")]
        let path_bytes = {
            use std::os::windows::ffi::OsStrExt;
            path.encode_wide()
                .map(|unit| if (65..=90).contains(&unit) { unit + 32 } else { unit })
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>()
        };
        #[cfg(not(target_os = "windows"))]
        let path_bytes = path.as_encoded_bytes().to_vec();
        // 128 bits keeps the macOS Unix socket below its path-length limit.
        let digest = Sha256::digest(path_bytes);
        digest[..16].iter().map(|byte| format!("{byte:02x}")).collect()
    }

    pub fn uses_custom_data_dir(&self) -> bool {
        matches!(self.mode, DataDirMode::CliOverride | DataDirMode::EnvOverride | DataDirMode::Portable { .. })
    }

    pub fn custom_data_dir(&self) -> Option<&Path> {
        self.uses_custom_data_dir().then_some(self.data_dir.as_path())
    }

    pub fn is_portable_mode(&self) -> bool {
        matches!(self.mode, DataDirMode::Portable { .. })
    }

    /// Rejects a CLI profile whose canonical path is not valid Unicode.
    ///
    /// `prepare()` follows symlinks, so a Unicode `--data-dir` can still land
    /// on a directory with non-UTF-8 bytes on Unix. The single-instance lock
    /// hashes the raw canonical bytes while storage builds `dbx.db` through
    /// `to_string_lossy()`; letting that diverge could open a different
    /// configuration database than the one the lock protects.
    pub fn ensure_unicode_canonical_path(&self) -> Result<(), String> {
        if self.mode == DataDirMode::CliOverride && self.data_dir.to_str().is_none() {
            return Err(format!("{} does not resolve to a valid Unicode path", self.data_dir.display()));
        }
        Ok(())
    }
}

/// Extracts the desktop `--data-dir` option from process launch arguments.
///
/// Accepts `--data-dir <path>` and `--data-dir=<path>`. A malformed value is
/// an error rather than a silent fallback to the default data directory:
/// launching into the wrong profile is the misleading handoff reported in
/// issue #17539. The path must be absolute and valid Unicode (the single
/// instance plugin and storage convert args/paths through UTF-8); `prepare()`
/// still canonicalizes aliases afterwards so two spellings share one lock.
pub fn parse_data_dir_arg(args: &[OsString]) -> Result<Option<PathBuf>, String> {
    let mut parsed: Option<PathBuf> = None;
    let mut iter = args.iter().skip(1);
    while let Some(arg) = iter.next() {
        let value: OsString = if arg == DATA_DIR_ARG {
            match iter.next() {
                Some(value) if !value.is_empty() && !value.to_string_lossy().starts_with("--") => value.clone(),
                _ => return Err("--data-dir requires a directory path".to_string()),
            }
        } else if arg.to_string_lossy().starts_with("--data-dir=") {
            // Reject paths that are not valid Unicode instead of silently
            // ignoring them: plugin init (`std::env::args()`) and storage
            // (`to_string_lossy()`) cannot carry a non-UTF-8 profile path, so
            // accepting it here would panic or point at a different directory.
            let Some(text) = arg.to_str() else {
                return Err("--data-dir requires a valid Unicode path".to_string());
            };
            OsString::from(&text["--data-dir=".len()..])
        } else {
            continue;
        };
        if value.is_empty() {
            return Err("--data-dir requires a directory path".to_string());
        }
        if value.to_str().is_none() {
            return Err("--data-dir requires a valid Unicode path".to_string());
        }
        if parsed.is_some() {
            return Err("--data-dir may only be specified once".to_string());
        }
        let path = PathBuf::from(&value);
        if !path.is_absolute() {
            return Err("--data-dir requires an absolute path".to_string());
        }
        parsed = Some(path);
    }
    Ok(parsed)
}

/// Removes the desktop `--data-dir` option (both forms) from forwarded launch
/// arguments. The single-instance callback hands the second process's argv to
/// the running instance; without stripping, a profile path such as
/// `D:\dbx\profile.sql` would be opened as an SQL file in that instance.
pub fn strip_data_dir_args(args: &[String]) -> Vec<String> {
    let mut kept = Vec::with_capacity(args.len());
    let mut skip_value = false;
    for arg in args {
        if skip_value {
            skip_value = false;
            continue;
        }
        if arg == DATA_DIR_ARG {
            skip_value = true;
            continue;
        }
        if arg.starts_with("--data-dir=") {
            continue;
        }
        kept.push(arg.clone());
    }
    kept
}

/// Launch arguments (without the executable) for SQL/DB-file and deep-link
/// parsing. `args_os` keeps non-UTF-8 arguments from panicking here; a
/// non-UTF-8 `--data-dir` value was already rejected during startup parsing.
pub fn file_open_launch_args() -> Vec<String> {
    let args: Vec<String> = std::env::args_os().skip(1).map(|arg| arg.to_string_lossy().into_owned()).collect();
    strip_data_dir_args(&args)
}

pub fn resolve_data_dir_with_mode(default_app_data_dir: PathBuf) -> DataDirResolution {
    // Mid-run call sites (commands, updater, MCP config) resolve the active
    // profile again; `run()` already rejected malformed flags, so a parse
    // error here can only mean "no CLI override".
    let cli_data_dir = parse_data_dir_arg(&std::env::args_os().collect::<Vec<_>>()).ok().flatten();
    resolve_data_dir_with_mode_and_cli(default_app_data_dir, cli_data_dir)
}

/// Desktop startup resolution with an already parsed `--data-dir` override, so
/// `run()` can report a malformed flag itself instead of letting it degrade to
/// the default profile.
pub fn resolve_data_dir_with_mode_and_cli(
    default_app_data_dir: PathBuf,
    cli_data_dir: Option<PathBuf>,
) -> DataDirResolution {
    let env_data_dir = std::env::var_os("DBX_DATA_DIR").filter(|value| !value.is_empty()).map(PathBuf::from);

    #[cfg(target_os = "windows")]
    let exe_dir = current_exe_dir();
    #[cfg(not(target_os = "windows"))]
    let exe_dir = None;

    let portable_marker_exists = exe_dir.as_deref().is_some_and(portable_marker_exists);
    let installer_marker_exists = exe_dir.as_deref().is_some_and(installer_marker_exists);

    resolve_data_dir_from_inputs(
        default_app_data_dir,
        exe_dir,
        portable_marker_exists,
        installer_marker_exists,
        env_data_dir,
        cli_data_dir,
    )
}

pub fn alternative_data_dir(resolution: &DataDirResolution) -> Option<PathBuf> {
    match &resolution.mode {
        DataDirMode::Portable { .. } => Some(resolution.default_data_dir.clone()),
        DataDirMode::Default => resolution.portable_data_dir.clone(),
        DataDirMode::CliOverride | DataDirMode::EnvOverride => None,
    }
}

pub fn is_portable_mode() -> bool {
    resolve_data_dir_with_mode(PathBuf::new()).is_portable_mode()
}

#[cfg(target_os = "windows")]
fn current_exe_dir() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|path| path.parent().map(Path::to_path_buf))
}

#[cfg(target_os = "windows")]
fn portable_marker_exists(exe_dir: &Path) -> bool {
    exe_dir.join(PORTABLE_MARKER).is_file()
}

#[cfg(not(target_os = "windows"))]
fn portable_marker_exists(_exe_dir: &Path) -> bool {
    false
}

#[cfg(target_os = "windows")]
fn installer_marker_exists(exe_dir: &Path) -> bool {
    exe_dir.join(INSTALLER_MARKER).is_file()
}

#[cfg(not(target_os = "windows"))]
fn installer_marker_exists(_exe_dir: &Path) -> bool {
    false
}

fn resolve_data_dir_from_inputs(
    default_app_data_dir: PathBuf,
    exe_dir: Option<PathBuf>,
    portable_marker_exists: bool,
    installer_marker_exists: bool,
    env_data_dir: Option<PathBuf>,
    cli_data_dir: Option<PathBuf>,
) -> DataDirResolution {
    let portable_data_dir = exe_dir.as_ref().filter(|_| portable_marker_exists).map(|dir| dir.join("data"));

    // Precedence: explicit --data-dir > DBX_DATA_DIR > portable marker > default.
    if let Some(cli_dir) = cli_data_dir {
        return DataDirResolution {
            data_dir: cli_dir,
            default_data_dir: default_app_data_dir,
            mode: DataDirMode::CliOverride,
            portable_data_dir,
        };
    }

    if let Some(env_dir) = env_data_dir {
        return DataDirResolution {
            data_dir: env_dir,
            default_data_dir: default_app_data_dir,
            mode: DataDirMode::EnvOverride,
            portable_data_dir,
        };
    }

    if portable_marker_exists && !installer_marker_exists {
        if let Some(exe_dir) = exe_dir {
            return DataDirResolution {
                data_dir: exe_dir.join("data"),
                default_data_dir: default_app_data_dir,
                mode: DataDirMode::Portable { exe_dir },
                portable_data_dir,
            };
        }
    }

    DataDirResolution {
        data_dir: default_app_data_dir.clone(),
        default_data_dir: default_app_data_dir,
        mode: DataDirMode::Default,
        portable_data_dir,
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    use std::path::PathBuf;

    use super::{
        alternative_data_dir, parse_data_dir_arg, resolve_data_dir_from_inputs, strip_data_dir_args, DataDirMode,
    };

    fn os_args(args: &[&str]) -> Vec<OsString> {
        args.iter().map(OsString::from).collect()
    }

    #[test]
    fn profiles_have_stable_distinct_private_instance_secrets() {
        let temp = tempfile::tempdir().unwrap();
        let mut first = resolve_data_dir_from_inputs(
            temp.path().join("default"),
            None,
            false,
            false,
            Some(temp.path().join("first")),
            None,
        );
        let mut second = resolve_data_dir_from_inputs(
            temp.path().join("default"),
            None,
            false,
            false,
            Some(temp.path().join("second")),
            None,
        );
        first.prepare().unwrap();
        second.prepare().unwrap();
        assert_ne!(first.single_instance_secret(), second.single_instance_secret());
        assert_eq!(first.single_instance_secret(), first.clone().single_instance_secret());
        assert_eq!(first.single_instance_secret().len(), 32);
        assert!(first.single_instance_secret().bytes().all(|value| value.is_ascii_hexdigit()));
    }

    #[test]
    fn canonical_directory_aliases_share_one_instance_secret() {
        let temp = tempfile::tempdir().unwrap();
        let mut first = resolve_data_dir_from_inputs(temp.path().join("profile"), None, false, false, None, None);
        first.prepare().unwrap();
        let mut alias =
            resolve_data_dir_from_inputs(temp.path().join("profile").join("."), None, false, false, None, None);
        alias.prepare().unwrap();
        assert_eq!(first.data_dir, alias.data_dir);
        assert_eq!(first.single_instance_secret(), alias.single_instance_secret());
    }

    #[test]
    fn cli_directory_aliases_share_one_instance_secret() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("profile");
        let mut first =
            resolve_data_dir_from_inputs(temp.path().join("default"), None, false, false, None, Some(dir.clone()));
        let mut alias = resolve_data_dir_from_inputs(
            temp.path().join("default"),
            None,
            false,
            false,
            None,
            Some(dir.join("..").join("profile")),
        );
        first.prepare().unwrap();
        alias.prepare().unwrap();
        assert_eq!(first.data_dir, alias.data_dir);
        assert_eq!(first.single_instance_secret(), alias.single_instance_secret());
    }

    #[test]
    fn cli_and_env_profiles_have_distinct_instance_secrets() {
        let temp = tempfile::tempdir().unwrap();
        let mut cli = resolve_data_dir_from_inputs(
            temp.path().join("default"),
            None,
            false,
            false,
            None,
            Some(temp.path().join("cli-profile")),
        );
        let mut env = resolve_data_dir_from_inputs(
            temp.path().join("default"),
            None,
            false,
            false,
            Some(temp.path().join("env-profile")),
            None,
        );
        cli.prepare().unwrap();
        env.prepare().unwrap();
        assert_ne!(cli.single_instance_secret(), env.single_instance_secret());
    }

    #[test]
    fn prepare_fails_closed_when_the_profile_is_a_file() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("profile");
        std::fs::write(&file, b"not a directory").unwrap();
        let mut resolution = resolve_data_dir_from_inputs(file, None, false, false, None, None);
        assert!(resolution.prepare().is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_ascii_case_aliases_have_one_instance_secret() {
        let temp = tempfile::tempdir().unwrap();
        let mut first = resolve_data_dir_from_inputs(temp.path().join("Profile"), None, false, false, None, None);
        let mut alias = resolve_data_dir_from_inputs(temp.path().join("PROFILE"), None, false, false, None, None);
        first.prepare().unwrap();
        alias.prepare().unwrap();
        assert_eq!(first.single_instance_secret(), alias.single_instance_secret());
    }

    #[test]
    fn uses_portable_data_dir_when_marker_exists_without_installer_marker() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"D:\Apps\DBX");

        let resolution = resolve_data_dir_from_inputs(default_dir, Some(exe_dir.clone()), true, false, None, None);

        assert_eq!(resolution.data_dir, exe_dir.join("data"));
        assert_eq!(resolution.custom_data_dir(), Some(resolution.data_dir.as_path()));
        assert_eq!(resolution.mode, DataDirMode::Portable { exe_dir });
        assert!(resolution.uses_custom_data_dir());
        assert!(resolution.is_portable_mode());
    }

    #[test]
    fn installer_marker_keeps_installed_mode_even_when_portable_marker_exists() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"C:\Program Files\DBX");

        let resolution = resolve_data_dir_from_inputs(default_dir.clone(), Some(exe_dir), true, true, None, None);

        assert_eq!(resolution.data_dir, default_dir);
        assert_eq!(resolution.custom_data_dir(), None);
        assert_eq!(resolution.mode, DataDirMode::Default);
        assert!(!resolution.uses_custom_data_dir());
        assert!(!resolution.is_portable_mode());
    }

    #[test]
    fn env_override_wins_over_installer_and_portable_markers() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"C:\Program Files\DBX");
        let env_dir = PathBuf::from(r"E:\DBXData");

        let resolution =
            resolve_data_dir_from_inputs(default_dir, Some(exe_dir), true, true, Some(env_dir.clone()), None);

        assert_eq!(resolution.data_dir, env_dir);
        assert_eq!(resolution.custom_data_dir(), Some(resolution.data_dir.as_path()));
        assert_eq!(resolution.mode, DataDirMode::EnvOverride);
        assert!(resolution.uses_custom_data_dir());
        assert!(!resolution.is_portable_mode());
    }

    #[test]
    fn cli_override_wins_over_env_portable_and_installer_markers() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"D:\Apps\DBX");
        let env_dir = PathBuf::from(r"E:\DBXEnv");
        let cli_dir = PathBuf::from(r"E:\DBXCli");

        let resolution =
            resolve_data_dir_from_inputs(default_dir, Some(exe_dir), true, true, Some(env_dir), Some(cli_dir.clone()));

        assert_eq!(resolution.data_dir, cli_dir);
        assert_eq!(resolution.custom_data_dir(), Some(resolution.data_dir.as_path()));
        assert_eq!(resolution.mode, DataDirMode::CliOverride);
        assert!(resolution.uses_custom_data_dir());
        assert!(!resolution.is_portable_mode());
    }

    #[test]
    fn portable_mode_can_import_from_default_data_dir() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"D:\Apps\DBX");

        let resolution = resolve_data_dir_from_inputs(default_dir.clone(), Some(exe_dir), true, false, None, None);

        assert_eq!(alternative_data_dir(&resolution), Some(default_dir));
    }

    #[test]
    fn installed_mode_can_import_from_leftover_portable_data_dir() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"C:\Program Files\DBX");

        let resolution = resolve_data_dir_from_inputs(default_dir, Some(exe_dir.clone()), true, true, None, None);

        assert_eq!(alternative_data_dir(&resolution), Some(exe_dir.join("data")));
    }

    #[test]
    fn env_override_does_not_import_from_implicit_alternative_dir() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"D:\Apps\DBX");

        let resolution = resolve_data_dir_from_inputs(
            default_dir,
            Some(exe_dir),
            true,
            false,
            Some(PathBuf::from(r"E:\DBXData")),
            None,
        );

        assert_eq!(alternative_data_dir(&resolution), None);
    }

    #[test]
    fn cli_override_does_not_import_from_implicit_alternative_dir() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"D:\Apps\DBX");

        let resolution = resolve_data_dir_from_inputs(
            default_dir,
            Some(exe_dir),
            true,
            false,
            None,
            Some(PathBuf::from(r"E:\DBXData")),
        );

        assert_eq!(alternative_data_dir(&resolution), None);
    }

    #[test]
    fn cli_data_dir_accepts_separate_and_equals_forms() {
        let profile = std::env::temp_dir().join("dbx-cli-profile");
        let separate = os_args(&["dbx.exe", "--data-dir", profile.to_str().unwrap()]);
        assert_eq!(parse_data_dir_arg(&separate).unwrap(), Some(profile.clone()));
        let equals = os_args(&["dbx.exe", &format!("--data-dir={}", profile.display())]);
        assert_eq!(parse_data_dir_arg(&equals).unwrap(), Some(profile));
    }

    #[test]
    fn cli_data_dir_ignores_unrelated_arguments() {
        assert_eq!(parse_data_dir_arg(&os_args(&["dbx.exe", "query.sql"])).unwrap(), None);
        assert_eq!(parse_data_dir_arg(&os_args(&["dbx.exe"])).unwrap(), None);
    }

    #[test]
    fn cli_data_dir_rejects_malformed_values() {
        assert!(parse_data_dir_arg(&os_args(&["dbx.exe", "--data-dir"])).is_err());
        assert!(parse_data_dir_arg(&os_args(&["dbx.exe", "--data-dir", "--other"])).is_err());
        assert!(parse_data_dir_arg(&os_args(&["dbx.exe", "--data-dir="])).is_err());
        assert!(parse_data_dir_arg(&os_args(&["dbx.exe", "--data-dir", "relative/profile"])).is_err());
        let absolute = std::env::temp_dir().join("dbx-profile");
        let absolute = absolute.to_str().unwrap();
        assert!(parse_data_dir_arg(&os_args(&["dbx.exe", "--data-dir", absolute, "--data-dir", absolute])).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn cli_data_dir_rejects_non_unicode_paths() {
        use std::os::unix::ffi::OsStringExt;

        let equals = vec![OsString::from("dbx"), OsString::from_vec(b"--data-dir=/\xff".to_vec())];
        assert!(parse_data_dir_arg(&equals).is_err());
        let separate = vec![OsString::from("dbx"), OsString::from("--data-dir"), OsString::from_vec(vec![b'/', 0xff])];
        assert!(parse_data_dir_arg(&separate).is_err());
    }

    // Linux-only: macOS APFS rejects filenames that are not valid UTF-8, so
    // this filesystem fixture cannot be created there.
    #[cfg(target_os = "linux")]
    #[test]
    fn canonical_symlink_to_non_unicode_profile_is_rejected() {
        use std::os::unix::ffi::OsStringExt;

        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join(OsString::from_vec(vec![b'p', 0xff]));
        std::fs::create_dir(&target).unwrap();
        let link = temp.path().join("profile");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        let mut resolution =
            resolve_data_dir_from_inputs(temp.path().join("default"), None, false, false, None, Some(link));
        resolution.prepare().unwrap();
        assert!(resolution.ensure_unicode_canonical_path().is_err());

        let mut unicode = resolve_data_dir_from_inputs(
            temp.path().join("default"),
            None,
            false,
            false,
            None,
            Some(temp.path().join("unicode-profile")),
        );
        unicode.prepare().unwrap();
        assert!(unicode.ensure_unicode_canonical_path().is_ok());
    }

    #[test]
    fn stripping_data_dir_args_keeps_files_and_deep_links() {
        let args: Vec<String> = ["dbx.exe", "--data-dir", r"D:\DBX\profile.sql", r"D:\query.sql", "dbx://open"]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(
            strip_data_dir_args(&args),
            vec!["dbx.exe".to_string(), r"D:\query.sql".to_string(), "dbx://open".to_string()]
        );

        let equals: Vec<String> =
            ["dbx.exe", r"--data-dir=D:\DBX\profile2", r"D:\query.sql"].into_iter().map(String::from).collect();
        assert_eq!(strip_data_dir_args(&equals), vec!["dbx.exe".to_string(), r"D:\query.sql".to_string()]);

        let trailing: Vec<String> = ["dbx.exe", "--data-dir"].into_iter().map(String::from).collect();
        assert_eq!(strip_data_dir_args(&trailing), vec!["dbx.exe".to_string()]);
    }
}
