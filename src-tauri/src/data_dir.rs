use dbx_core::persistence::secret_codec::SecretKeyPolicy;
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub const DATA_DIR_ARG: &str = "--data-dir";
/// Internal launch flag for background backup workers carrying the desktop
/// profile's credential policy (`managed` or `platform`).
pub const WORKER_SECRET_KEY_POLICY_ARG: &str = "--secret-key-policy";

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

    pub fn desktop_secret_key_policy(&self) -> SecretKeyPolicy {
        if self.is_portable_mode() {
            SecretKeyPolicy::ManagedDataDir
        } else {
            SecretKeyPolicy::PlatformDefault
        }
    }

    /// Workers receive an explicit, usually canonicalized --data-dir. Do not
    /// apply a portable executable's key to a different registered profile.
    pub fn backup_secret_key_policy(&self, worker_dir: &Path) -> SecretKeyPolicy {
        if matches!((self.data_dir.canonicalize(), worker_dir.canonicalize()), (Ok(profile), Ok(worker)) if profile == worker)
        {
            self.desktop_secret_key_policy()
        } else {
            SecretKeyPolicy::PlatformDefault
        }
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

/// Record (under `database-backups/`) of the credential policy the desktop
/// last selected for this data directory. A managed backup worker outlives the
/// desktop, so its launch arguments go stale when the profile is relaunched in
/// another mode; the worker re-reads this file to switch stores cleanly.
pub const WORKER_SECRET_KEY_POLICY_FILE: &str = "secret-key-policy";

pub fn worker_secret_key_policy_path(data_dir: &Path) -> PathBuf {
    data_dir.join("database-backups").join(WORKER_SECRET_KEY_POLICY_FILE)
}

/// Token carried by the worker launch flag for the desktop profile's
/// credential policy. Only the mode is passed, never key material.
pub fn worker_secret_key_policy_arg(policy: SecretKeyPolicy) -> &'static str {
    match policy {
        SecretKeyPolicy::ManagedDataDir => "managed",
        // Every other policy (platform default, and the test-only/explicit
        // variants that never reach a spawned worker) maps to the platform store.
        _ => "platform",
    }
}

fn parse_worker_secret_key_policy_token(value: &str) -> Option<SecretKeyPolicy> {
    match value {
        "managed" => Some(SecretKeyPolicy::ManagedDataDir),
        "platform" => Some(SecretKeyPolicy::PlatformDefault),
        _ => None,
    }
}

/// Writes the record through a unique temp file in the same directory, so an
/// unwritable directory fails at creation and never truncates an existing
/// record; a failure leaves the previous record intact.
pub fn write_worker_secret_key_policy(data_dir: &Path, policy: SecretKeyPolicy) -> std::io::Result<()> {
    let path = worker_secret_key_policy_path(data_dir);
    let parent =
        path.parent().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing parent"))?;
    std::fs::create_dir_all(parent)?;
    let temp = parent.join(format!("{WORKER_SECRET_KEY_POLICY_FILE}.{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut created = false;
    let result = (|| {
        // `create_new` refuses an existing temp file (including a planted link).
        let file = std::fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
        created = true;
        let mut file = file;
        std::io::Write::write_all(&mut file, format!("{}\n", worker_secret_key_policy_arg(policy)).as_bytes())?;
        file.sync_all()?;
        drop(file);
        // `rename` replaces the directory entry itself (on Windows via
        // MoveFileEx, which refuses to overwrite an existing directory), so an
        // existing link at `path` is replaced rather than followed.
        std::fs::rename(&temp, &path)
    })();
    if result.is_err() && created {
        // Only remove the temp file this call created; an earlier failure may
        // be someone else's entry at the same path.
        let _ = std::fs::remove_file(&temp);
    }
    result
}

/// Outcome of reading the recorded credential policy. The claim boundary and
/// the worker poll must not treat a transient read failure or an unusable
/// record as confirmation that the previous launch's policy still applies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerSecretKeyPolicyRecord {
    /// No record exists yet: an older registration that never wrote one.
    Missing,
    Policy(SecretKeyPolicy),
    /// The path exists but is not a usable record (directory, link, oversized
    /// or unrecognized content).
    Invalid,
    /// The record could not be inspected or read; the policy is unknown now.
    Unreadable,
}

pub fn read_worker_secret_key_policy_record(data_dir: &Path) -> WorkerSecretKeyPolicyRecord {
    use WorkerSecretKeyPolicyRecord::*;
    let path = worker_secret_key_policy_path(data_dir);
    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Missing,
        Err(_) => return Unreadable,
    };
    if !metadata.file_type().is_file() || metadata.len() > 64 {
        return Invalid;
    }
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        // Removed between the metadata check and the read: report as missing
        // so an old registration still falls back to its launch flag.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Missing,
        Err(_) => return Unreadable,
    };
    match std::str::from_utf8(&bytes).ok().and_then(|text| parse_worker_secret_key_policy_token(text.trim())) {
        Some(policy) => Policy(policy),
        None => Invalid,
    }
}

pub fn read_worker_secret_key_policy(data_dir: &Path) -> Option<SecretKeyPolicy> {
    match read_worker_secret_key_policy_record(data_dir) {
        WorkerSecretKeyPolicyRecord::Policy(policy) => Some(policy),
        _ => None,
    }
}

/// Policy for the claim boundary and the running worker's poll. An unreadable
/// record returns `None` instead of falling back to launch arguments that may
/// be stale, so a claim is refused and retried on a later tick. Missing records
/// (older registrations) and invalid content keep the documented fallback.
pub fn resolve_worker_secret_key_policy_strict(
    data_dir: &Path,
    args_policy: Option<SecretKeyPolicy>,
    fallback: impl FnOnce() -> SecretKeyPolicy,
) -> Option<SecretKeyPolicy> {
    match read_worker_secret_key_policy_record(data_dir) {
        WorkerSecretKeyPolicyRecord::Policy(policy) => Some(policy),
        WorkerSecretKeyPolicyRecord::Missing | WorkerSecretKeyPolicyRecord::Invalid => {
            Some(args_policy.unwrap_or_else(fallback))
        }
        WorkerSecretKeyPolicyRecord::Unreadable => None,
    }
}

/// Directory containing the backup state, leases, worker logs, and the policy
/// record above. An unwritable policy record must not disable the backup
/// feature outright (the desktop can still query and stop it), so the desktop
/// proceeds and logs a warning instead of failing construction when only the
/// record cannot be persisted.
pub fn write_worker_secret_key_policy_best_effort(data_dir: &Path, policy: SecretKeyPolicy) {
    if let Err(error) = write_worker_secret_key_policy(data_dir, policy) {
        log::warn!("[database-backup] credential policy record failed: {error}");
    }
}

/// Parses the optional worker credential-policy flag. Returns `None` when the
/// flag is absent or unrecognized so workers registered by older builds keep
/// the previous marker-derived policy, and so a worker's own `--data-dir`
/// never re-runs desktop CLI parsing: a portable install launched with
/// `--data-dir` naming its own `data` directory is a CLI profile on the
/// desktop, while the worker's argv would resolve back to the portable marker
/// and read a different credential store.
pub fn parse_worker_secret_key_policy_arg(args: &[OsString]) -> Option<SecretKeyPolicy> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let value = if arg == WORKER_SECRET_KEY_POLICY_ARG {
            iter.next().and_then(|value| value.to_str())
        } else {
            arg.to_str().and_then(|text| text.strip_prefix("--secret-key-policy="))
        };
        if let Some(value) = value {
            return parse_worker_secret_key_policy_token(value);
        }
    }
    None
}

/// Credential policy a worker process opens storage with. The desktop's
/// recorded policy wins over the worker's own launch flag (the service
/// definition may predate the latest desktop launch), then the flag, then the
/// marker-derived fallback for registrations written by older builds.
pub fn resolve_worker_secret_key_policy(
    data_dir: &Path,
    args_policy: Option<SecretKeyPolicy>,
    fallback: impl FnOnce() -> SecretKeyPolicy,
) -> SecretKeyPolicy {
    read_worker_secret_key_policy(data_dir).or(args_policy).unwrap_or_else(fallback)
}

pub fn resolve_data_dir_with_mode(default_app_data_dir: PathBuf) -> DataDirResolution {
    // Desktop `--data-dir` is parsed at the desktop entry point (`run()`) and
    // passed through `resolve_data_dir_with_mode_and_cli`. Shared callers such
    // as the backup worker receive their own required `--data-dir` argument;
    // treating that as a desktop override would turn a portable worker into a
    // CLI profile and select the platform credential policy instead of the
    // portable key.
    resolve_data_dir_with_mode_and_cli(default_app_data_dir, None)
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
        alternative_data_dir, parse_data_dir_arg, parse_worker_secret_key_policy_arg, read_worker_secret_key_policy,
        resolve_data_dir_from_inputs, resolve_worker_secret_key_policy, strip_data_dir_args,
        worker_secret_key_policy_arg, write_worker_secret_key_policy, DataDirMode, SecretKeyPolicy,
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
    fn backup_worker_secret_key_policy_arg_round_trips_and_tolerates_old_registrations() {
        assert_eq!(worker_secret_key_policy_arg(SecretKeyPolicy::ManagedDataDir), "managed");
        assert_eq!(worker_secret_key_policy_arg(SecretKeyPolicy::PlatformDefault), "platform");
        assert_eq!(
            parse_worker_secret_key_policy_arg(&os_args(&[
                "dbx.exe",
                "--ui-backup-worker",
                "--secret-key-policy",
                "managed"
            ])),
            Some(SecretKeyPolicy::ManagedDataDir)
        );
        assert_eq!(
            parse_worker_secret_key_policy_arg(&os_args(&["dbx.exe", "--secret-key-policy=platform"])),
            Some(SecretKeyPolicy::PlatformDefault)
        );
        // Registered by an older build: fall back to the marker-derived policy.
        assert_eq!(parse_worker_secret_key_policy_arg(&os_args(&["dbx.exe", "--data-dir", r"D:\DBX\data"])), None);
        assert_eq!(parse_worker_secret_key_policy_arg(&os_args(&["dbx.exe", "--secret-key-policy", "other"])), None);
    }

    #[test]
    fn worker_secret_key_policy_file_wins_over_stale_launch_args() {
        let dir = tempfile::tempdir().unwrap();
        // No record and no flag yet: registration from an older build falls back.
        assert_eq!(read_worker_secret_key_policy(dir.path()), None);
        assert_eq!(
            resolve_worker_secret_key_policy(dir.path(), None, || SecretKeyPolicy::ManagedDataDir),
            SecretKeyPolicy::ManagedDataDir
        );
        // A flag without a record is honored (the desktop wrote it right before launch).
        assert_eq!(
            resolve_worker_secret_key_policy(dir.path(), Some(SecretKeyPolicy::PlatformDefault), || {
                SecretKeyPolicy::ManagedDataDir
            }),
            SecretKeyPolicy::PlatformDefault
        );
        // The desktop re-records its policy on every launch; an already-running
        // managed worker whose service definition still says `managed` must
        // follow the recorded `platform` policy instead.
        write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::PlatformDefault).unwrap();
        assert_eq!(read_worker_secret_key_policy(dir.path()), Some(SecretKeyPolicy::PlatformDefault));
        assert_eq!(
            resolve_worker_secret_key_policy(dir.path(), Some(SecretKeyPolicy::ManagedDataDir), || {
                SecretKeyPolicy::ManagedDataDir
            }),
            SecretKeyPolicy::PlatformDefault
        );
        write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::ManagedDataDir).unwrap();
        assert_eq!(
            resolve_worker_secret_key_policy(dir.path(), Some(SecretKeyPolicy::PlatformDefault), || {
                SecretKeyPolicy::PlatformDefault
            }),
            SecretKeyPolicy::ManagedDataDir
        );
        // Corrupt or unknown record falls back to the launch flag.
        std::fs::write(super::worker_secret_key_policy_path(dir.path()), "bogus").unwrap();
        assert_eq!(read_worker_secret_key_policy(dir.path()), None);
        assert_eq!(
            resolve_worker_secret_key_policy(dir.path(), Some(SecretKeyPolicy::PlatformDefault), || {
                SecretKeyPolicy::ManagedDataDir
            }),
            SecretKeyPolicy::PlatformDefault
        );
    }

    #[test]
    fn worker_secret_key_policy_write_replaces_links_without_touching_targets() {
        let dir = tempfile::tempdir().unwrap();
        let path = super::worker_secret_key_policy_path(dir.path());
        let sentinel = dir.path().join("sentinel.txt");
        std::fs::write(&sentinel, "keep").unwrap();
        std::fs::create_dir_all(dir.path().join("database-backups")).unwrap();
        std::fs::hard_link(&sentinel, &path).unwrap();

        write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::ManagedDataDir).unwrap();
        // The record replaced the directory entry; the linked sentinel is intact.
        assert_eq!(std::fs::read_to_string(&sentinel).unwrap(), "keep");
        assert!(std::fs::symlink_metadata(&path).unwrap().file_type().is_file());
        assert_eq!(read_worker_secret_key_policy(dir.path()), Some(SecretKeyPolicy::ManagedDataDir));

        #[cfg(unix)]
        {
            std::fs::remove_file(&path).unwrap();
            let other = dir.path().join("other.txt");
            std::fs::write(&other, "keep").unwrap();
            std::os::unix::fs::symlink(&other, &path).unwrap();
            write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::PlatformDefault).unwrap();
            assert_eq!(std::fs::read_to_string(&other).unwrap(), "keep");
            assert!(!std::fs::symlink_metadata(&path).unwrap().file_type().is_symlink());
            assert_eq!(read_worker_secret_key_policy(dir.path()), Some(SecretKeyPolicy::PlatformDefault));
        }
    }

    #[test]
    fn concurrent_policy_reads_only_observe_complete_values() {
        let dir = tempfile::tempdir().unwrap();
        write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::ManagedDataDir).unwrap();
        let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reader_done = done.clone();
        let reader_dir = dir.path().to_path_buf();
        let reader = std::thread::spawn(move || {
            while !reader_done.load(std::sync::atomic::Ordering::Relaxed) {
                let policy = read_worker_secret_key_policy(&reader_dir);
                assert!(
                    matches!(policy, Some(SecretKeyPolicy::ManagedDataDir | SecretKeyPolicy::PlatformDefault)),
                    "reader observed an incomplete record: {policy:?}"
                );
            }
        });
        for index in 0..200 {
            let policy =
                if index % 2 == 0 { SecretKeyPolicy::PlatformDefault } else { SecretKeyPolicy::ManagedDataDir };
            write_worker_secret_key_policy(dir.path(), policy).unwrap();
        }
        done.store(true, std::sync::atomic::Ordering::Relaxed);
        reader.join().unwrap();
    }

    #[test]
    fn failed_policy_replace_keeps_the_previous_record() {
        let dir = tempfile::tempdir().unwrap();
        write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::ManagedDataDir).unwrap();
        #[cfg(unix)]
        let parent = dir.path().join("database-backups");
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let path = super::worker_secret_key_policy_path(dir.path());
            // An exclusive handle on the existing record makes the rename fail
            // deterministically (sharing violation) without relying on attributes.
            let holder = std::fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
            assert!(write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::PlatformDefault).is_err());
            // The previous record is still readable once the holder closes; its
            // contents were never replaced by a partial write.
            drop(holder);
            assert_eq!(read_worker_secret_key_policy(dir.path()), Some(SecretKeyPolicy::ManagedDataDir));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let original = std::fs::metadata(&parent).unwrap().permissions();
            std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o555)).unwrap();
            assert!(write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::PlatformDefault).is_err());
            assert_eq!(read_worker_secret_key_policy(dir.path()), Some(SecretKeyPolicy::ManagedDataDir));
            std::fs::set_permissions(&parent, original).unwrap();
        }
        // Once the obstacle is gone the record updates normally.
        assert!(write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::PlatformDefault).is_ok());
        assert_eq!(read_worker_secret_key_policy(dir.path()), Some(SecretKeyPolicy::PlatformDefault));
    }

    #[test]
    fn policy_record_classification_separates_missing_invalid_and_unreadable() {
        use super::{
            read_worker_secret_key_policy_record, resolve_worker_secret_key_policy_strict, WorkerSecretKeyPolicyRecord,
        };
        let dir = tempfile::tempdir().unwrap();
        let record = super::worker_secret_key_policy_path(dir.path());
        // Missing: older registration without a record keeps the fallback.
        assert_eq!(read_worker_secret_key_policy_record(dir.path()), WorkerSecretKeyPolicyRecord::Missing);
        assert_eq!(
            resolve_worker_secret_key_policy_strict(dir.path(), None, || SecretKeyPolicy::ManagedDataDir),
            Some(SecretKeyPolicy::ManagedDataDir)
        );
        assert_eq!(
            resolve_worker_secret_key_policy_strict(dir.path(), Some(SecretKeyPolicy::PlatformDefault), || {
                SecretKeyPolicy::ManagedDataDir
            }),
            Some(SecretKeyPolicy::PlatformDefault)
        );
        // Present record always wins over stale launch arguments.
        write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::PlatformDefault).unwrap();
        assert_eq!(
            read_worker_secret_key_policy_record(dir.path()),
            WorkerSecretKeyPolicyRecord::Policy(SecretKeyPolicy::PlatformDefault)
        );
        assert_eq!(
            resolve_worker_secret_key_policy_strict(dir.path(), Some(SecretKeyPolicy::ManagedDataDir), || {
                SecretKeyPolicy::ManagedDataDir
            }),
            Some(SecretKeyPolicy::PlatformDefault)
        );
        // Invalid content is classified separately and keeps the fallback.
        std::fs::write(&record, "bogus").unwrap();
        assert_eq!(read_worker_secret_key_policy_record(dir.path()), WorkerSecretKeyPolicyRecord::Invalid);
        assert_eq!(
            resolve_worker_secret_key_policy_strict(dir.path(), Some(SecretKeyPolicy::PlatformDefault), || {
                SecretKeyPolicy::ManagedDataDir
            }),
            Some(SecretKeyPolicy::PlatformDefault)
        );
        // A non-regular entry (directory) is invalid, not missing.
        std::fs::remove_file(&record).unwrap();
        std::fs::create_dir(&record).unwrap();
        assert_eq!(read_worker_secret_key_policy_record(dir.path()), WorkerSecretKeyPolicyRecord::Invalid);
        std::fs::remove_dir(&record).unwrap();

        // Unreadable: an I/O error while reading the record yields None so the
        // claim boundary and the poll never fall back to stale launch arguments.
        // On Windows an exclusive handle produces a sharing violation; on Unix a
        // record whose parent directory forbids traversal is not readable.
        #[cfg(windows)]
        {
            write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::ManagedDataDir).unwrap();
            use std::os::windows::fs::OpenOptionsExt;
            let holder = std::fs::OpenOptions::new().read(true).share_mode(0).open(&record).unwrap();
            // Metadata is still readable on Windows; the read itself fails.
            let record_state = read_worker_secret_key_policy_record(dir.path());
            assert!(
                matches!(record_state, WorkerSecretKeyPolicyRecord::Unreadable),
                "expected unreadable, got {record_state:?}"
            );
            assert_eq!(
                resolve_worker_secret_key_policy_strict(dir.path(), Some(SecretKeyPolicy::ManagedDataDir), || {
                    SecretKeyPolicy::ManagedDataDir
                }),
                None
            );
            drop(holder);
            assert_eq!(
                read_worker_secret_key_policy_record(dir.path()),
                WorkerSecretKeyPolicyRecord::Policy(SecretKeyPolicy::ManagedDataDir)
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::ManagedDataDir).unwrap();
            let parent = dir.path().join("database-backups");
            let original = std::fs::metadata(&parent).unwrap().permissions();
            std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o000)).unwrap();
            let record_state = read_worker_secret_key_policy_record(dir.path());
            let strict =
                resolve_worker_secret_key_policy_strict(dir.path(), Some(SecretKeyPolicy::ManagedDataDir), || {
                    SecretKeyPolicy::ManagedDataDir
                });
            std::fs::set_permissions(&parent, original).unwrap();
            // Root ignores the permission bits and still reads the record.
            if record_state == WorkerSecretKeyPolicyRecord::Unreadable {
                assert_eq!(strict, None);
            }
            assert_eq!(
                read_worker_secret_key_policy_record(dir.path()),
                WorkerSecretKeyPolicyRecord::Policy(SecretKeyPolicy::ManagedDataDir)
            );
        }
    }

    #[test]
    fn policy_record_read_rejects_non_regular_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = super::worker_secret_key_policy_path(dir.path());
        std::fs::create_dir_all(&path).unwrap();
        // A directory (or link / oversized file) at the record path is ignored,
        // and writing fails without following or truncating it.
        assert_eq!(read_worker_secret_key_policy(dir.path()), None);
        assert!(write_worker_secret_key_policy(dir.path(), SecretKeyPolicy::ManagedDataDir).is_err());
        assert!(path.is_dir());
        std::fs::remove_dir(&path).unwrap();
        std::fs::write(&path, "managed".repeat(16)).unwrap();
        assert_eq!(read_worker_secret_key_policy(dir.path()), None);
    }

    #[test]
    fn portable_cli_profile_and_its_worker_agree_on_credential_policy() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().to_path_buf();
        let data = exe.join("data");
        std::fs::create_dir(&data).unwrap();

        // Portable install, desktop launched without `--data-dir`: portable key.
        let portable = resolve_data_dir_from_inputs(data.clone(), Some(exe.clone()), true, false, None, None);
        let managed = worker_secret_key_policy_arg(portable.desktop_secret_key_policy());
        // The worker independently resolves the portable profile from its own
        // (CLI-free) resolver and canonical worker directory.
        let worker_dir = data.canonicalize().unwrap();
        let worker_portable = resolve_data_dir_from_inputs(data.clone(), Some(exe.clone()), true, false, None, None);
        let worker_args = os_args(&["dbx.exe", "--ui-backup-worker", "--data-dir", worker_dir.to_str().unwrap()]);
        assert_eq!(managed, "managed");
        assert_eq!(
            resolve_worker_secret_key_policy(&worker_dir, parse_worker_secret_key_policy_arg(&worker_args), || {
                worker_portable.backup_secret_key_policy(&worker_dir)
            },),
            portable.desktop_secret_key_policy()
        );

        // Portable install, desktop launched with `--data-dir` at its own data dir:
        // the desktop is a CLI profile (platform key), so the worker must use the
        // same policy even though its own `--data-dir` resolves as portable.
        let aliased = exe.join("data").join(".");
        let cli = resolve_data_dir_from_inputs(data.clone(), Some(exe.clone()), true, false, None, Some(aliased));
        let platform = worker_secret_key_policy_arg(cli.desktop_secret_key_policy());
        assert_eq!(cli.desktop_secret_key_policy(), SecretKeyPolicy::PlatformDefault);
        assert_eq!(platform, "platform");
        let worker_args = os_args(&[
            "dbx.exe",
            "--ui-backup-worker",
            "--data-dir",
            worker_dir.to_str().unwrap(),
            "--secret-key-policy",
            platform,
        ]);
        assert_eq!(
            resolve_worker_secret_key_policy(&worker_dir, parse_worker_secret_key_policy_arg(&worker_args), || {
                worker_portable.backup_secret_key_policy(&worker_dir)
            },),
            SecretKeyPolicy::PlatformDefault
        );
        // The worker still reads only the canonicalized dir it was given.
        assert_eq!(cli.backup_secret_key_policy(&worker_dir), SecretKeyPolicy::PlatformDefault);
        // A worker registered by an older build (no flag, no record) still falls
        // back to the marker-derived portable key for the active portable profile.
        assert_eq!(
            resolve_worker_secret_key_policy(&worker_dir, None, || worker_portable
                .backup_secret_key_policy(&worker_dir)),
            SecretKeyPolicy::ManagedDataDir
        );
        // A CLI launch at another directory is a platform profile whose worker
        // must not inherit the portable key.
        let other = resolve_data_dir_from_inputs(
            data.clone(),
            Some(exe.clone()),
            true,
            false,
            None,
            Some(dir.path().join("other-profile")),
        );
        assert_eq!(other.desktop_secret_key_policy(), SecretKeyPolicy::PlatformDefault);
        assert_eq!(worker_secret_key_policy_arg(other.desktop_secret_key_policy()), "platform");
    }

    #[test]
    fn backup_worker_uses_portable_key_only_for_the_active_portable_profile() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().to_path_buf();
        let data = exe.join("data");
        std::fs::create_dir(&data).unwrap();
        let worker_dir = data.canonicalize().unwrap();
        let resolve =
            |installer, env| resolve_data_dir_from_inputs(data.clone(), Some(exe.clone()), true, installer, env, None);
        let portable = resolve(false, None);
        assert_eq!(portable.backup_secret_key_policy(&worker_dir), SecretKeyPolicy::ManagedDataDir);
        assert_eq!(portable.backup_secret_key_policy(&exe), SecretKeyPolicy::PlatformDefault);
        assert_eq!(resolve(true, None).backup_secret_key_policy(&worker_dir), SecretKeyPolicy::PlatformDefault);
        assert_eq!(
            resolve(false, Some(data.clone())).backup_secret_key_policy(&worker_dir),
            SecretKeyPolicy::PlatformDefault
        );
        let cli = resolve_data_dir_from_inputs(data.clone(), Some(exe.clone()), true, false, None, Some(data.clone()));
        assert_eq!(cli.backup_secret_key_policy(&worker_dir), SecretKeyPolicy::PlatformDefault);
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
