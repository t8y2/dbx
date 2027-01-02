use dbx_core::persistence::secret_codec::SecretKeyPolicy;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

#[cfg(target_os = "windows")]
const PORTABLE_MARKER: &str = "portable.dbx";
#[cfg(target_os = "windows")]
const INSTALLER_MARKER: &str = "uninstall.exe";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DataDirMode {
    Default,
    EnvOverride,
    Installed,
    Portable { exe_dir: PathBuf },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataDirResolution {
    pub data_dir: PathBuf,
    pub default_data_dir: PathBuf,
    pub mode: DataDirMode,
    portable_data_dir: Option<PathBuf>,
    is_portable_executable: bool,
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
        matches!(self.mode, DataDirMode::EnvOverride | DataDirMode::Installed | DataDirMode::Portable { .. })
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

    /// Whether the running binary is a portable build (`portable.dbx` beside the
    /// executable and no `uninstall.exe`), regardless of `DBX_DATA_DIR`.
    ///
    /// `is_portable_mode()` only describes where the data directory lives. An
    /// explicit `DBX_DATA_DIR` selects `EnvOverride` for storage, which must not
    /// switch a portable executable to the installer update package.
    pub fn is_portable_executable(&self) -> bool {
        self.is_portable_executable
    }
}

pub fn resolve_data_dir_with_mode(default_app_data_dir: PathBuf) -> DataDirResolution {
    let env_data_dir = std::env::var_os("DBX_DATA_DIR").filter(|value| !value.is_empty()).map(PathBuf::from);

    #[cfg(target_os = "windows")]
    let exe_dir = current_exe_dir();
    #[cfg(not(target_os = "windows"))]
    let exe_dir = None;

    let portable_marker_exists = exe_dir.as_deref().is_some_and(portable_marker_exists);
    let installer_marker_exists = exe_dir.as_deref().is_some_and(installer_marker_exists);

    let installed = if installer_marker_exists && env_data_dir.is_none() {
        exe_dir.as_deref().and_then(installed_data_dir)
    } else {
        None
    };
    let resolution = resolve_data_dir_from_inputs(
        default_app_data_dir,
        exe_dir,
        portable_marker_exists,
        installer_marker_exists,
        env_data_dir,
    );
    apply_installed_data_dir(resolution, installed)
}

fn apply_installed_data_dir(mut resolution: DataDirResolution, installed: Option<PathBuf>) -> DataDirResolution {
    if resolution.mode == DataDirMode::Default {
        if let Some(path) = installed.filter(|p| p.is_absolute()) {
            resolution.data_dir = path;
            resolution.mode = DataDirMode::Installed;
        }
    }
    resolution
}

#[cfg(target_os = "windows")]
fn installed_data_dir(exe_dir: &Path) -> Option<PathBuf> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let key = RegKey::predef(HKEY_CURRENT_USER).open_subkey(r"Software\DBX\DataDirectories").ok()?;
    key.get_value::<String, _>(exe_dir.as_os_str()).ok().map(PathBuf::from)
}

#[cfg(not(target_os = "windows"))]
fn installed_data_dir(_: &Path) -> Option<PathBuf> {
    None
}

pub fn alternative_data_dir(resolution: &DataDirResolution) -> Option<PathBuf> {
    match &resolution.mode {
        DataDirMode::Portable { .. } => Some(resolution.default_data_dir.clone()),
        DataDirMode::Default => resolution.portable_data_dir.clone(),
        DataDirMode::EnvOverride | DataDirMode::Installed => None,
    }
}

pub fn is_portable_mode() -> bool {
    resolve_data_dir_with_mode(PathBuf::new()).is_portable_mode()
}

pub fn is_portable_executable() -> bool {
    resolve_data_dir_with_mode(PathBuf::new()).is_portable_executable()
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
) -> DataDirResolution {
    let portable_data_dir = exe_dir.as_ref().filter(|_| portable_marker_exists).map(|dir| dir.join("data"));
    let portable_exe_dir = exe_dir.filter(|_| portable_marker_exists && !installer_marker_exists);
    let is_portable_executable = portable_exe_dir.is_some();

    if let Some(env_dir) = env_data_dir {
        return DataDirResolution {
            data_dir: env_dir,
            default_data_dir: default_app_data_dir,
            mode: DataDirMode::EnvOverride,
            portable_data_dir,
            is_portable_executable,
        };
    }

    if let Some(exe_dir) = portable_exe_dir {
        return DataDirResolution {
            data_dir: exe_dir.join("data"),
            default_data_dir: default_app_data_dir,
            mode: DataDirMode::Portable { exe_dir },
            portable_data_dir,
            is_portable_executable,
        };
    }

    DataDirResolution {
        data_dir: default_app_data_dir.clone(),
        default_data_dir: default_app_data_dir,
        mode: DataDirMode::Default,
        portable_data_dir,
        is_portable_executable,
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::{alternative_data_dir, resolve_data_dir_from_inputs, DataDirMode, SecretKeyPolicy};

    #[test]
    fn installed_directory_keeps_explicit_overrides_and_portable_profiles() {
        let base = std::env::temp_dir().join("DBX test");
        let choice = base.join("用户 目录");
        let exe = base.join("install");
        let select = |portable, env| {
            let r = resolve_data_dir_from_inputs(base.clone(), Some(exe.clone()), portable, !portable, env);
            super::apply_installed_data_dir(r, Some(choice.clone()))
        };
        let configured = select(false, None);
        assert_eq!(configured.mode, DataDirMode::Installed);
        assert_eq!(configured.custom_data_dir(), Some(choice.as_path()));
        assert_eq!(configured.default_data_dir, base);
        assert_eq!(select(true, None).data_dir, exe.join("data"));
        assert_eq!(select(false, Some(exe.clone())).data_dir, exe);
        let default = resolve_data_dir_from_inputs(base.clone(), None, false, true, None);
        assert_eq!(super::apply_installed_data_dir(default.clone(), Some(PathBuf::from("relative"))), default);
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
        );
        let mut second = resolve_data_dir_from_inputs(
            temp.path().join("default"),
            None,
            false,
            false,
            Some(temp.path().join("second")),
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
        let mut first = resolve_data_dir_from_inputs(temp.path().join("profile"), None, false, false, None);
        first.prepare().unwrap();
        let mut alias = resolve_data_dir_from_inputs(temp.path().join("profile").join("."), None, false, false, None);
        alias.prepare().unwrap();
        assert_eq!(first.data_dir, alias.data_dir);
        assert_eq!(first.single_instance_secret(), alias.single_instance_secret());
    }

    #[test]
    fn prepare_fails_closed_when_the_profile_is_a_file() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("profile");
        std::fs::write(&file, b"not a directory").unwrap();
        let mut resolution = resolve_data_dir_from_inputs(file, None, false, false, None);
        assert!(resolution.prepare().is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_ascii_case_aliases_have_one_instance_secret() {
        let temp = tempfile::tempdir().unwrap();
        let mut first = resolve_data_dir_from_inputs(temp.path().join("Profile"), None, false, false, None);
        let mut alias = resolve_data_dir_from_inputs(temp.path().join("PROFILE"), None, false, false, None);
        first.prepare().unwrap();
        alias.prepare().unwrap();
        assert_eq!(first.single_instance_secret(), alias.single_instance_secret());
    }

    #[test]
    fn backup_worker_uses_portable_key_only_for_the_active_portable_profile() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().to_path_buf();
        let data = exe.join("data");
        std::fs::create_dir(&data).unwrap();
        let worker_dir = data.canonicalize().unwrap();
        let resolve =
            |installer, env| resolve_data_dir_from_inputs(data.clone(), Some(exe.clone()), true, installer, env);
        let portable = resolve(false, None);
        assert_eq!(portable.backup_secret_key_policy(&worker_dir), SecretKeyPolicy::ManagedDataDir);
        assert_eq!(portable.backup_secret_key_policy(&exe), SecretKeyPolicy::PlatformDefault);
        assert_eq!(resolve(true, None).backup_secret_key_policy(&worker_dir), SecretKeyPolicy::PlatformDefault);
        assert_eq!(
            resolve(false, Some(data.clone())).backup_secret_key_policy(&worker_dir),
            SecretKeyPolicy::PlatformDefault
        );
    }

    #[test]
    fn uses_portable_data_dir_when_marker_exists_without_installer_marker() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"D:\Apps\DBX");

        let resolution = resolve_data_dir_from_inputs(default_dir, Some(exe_dir.clone()), true, false, None);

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

        let resolution = resolve_data_dir_from_inputs(default_dir.clone(), Some(exe_dir), true, true, None);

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

        let resolution = resolve_data_dir_from_inputs(default_dir, Some(exe_dir), true, true, Some(env_dir.clone()));

        assert_eq!(resolution.data_dir, env_dir);
        assert_eq!(resolution.custom_data_dir(), Some(resolution.data_dir.as_path()));
        assert_eq!(resolution.mode, DataDirMode::EnvOverride);
        assert!(resolution.uses_custom_data_dir());
        assert!(!resolution.is_portable_mode());
    }

    #[test]
    fn portable_executable_kind_ignores_data_dir_env_override() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"D:\Apps\DBX");
        let env_dir = PathBuf::from(r"E:\DBXData");

        for (portable_marker, installer_marker, env_override, expected_portable_executable, expected_data_dir) in [
            // Standard portable ZIP build.
            (true, false, false, true, exe_dir.join("data")),
            // Portable ZIP build with an explicit data directory override: data
            // mode becomes EnvOverride, but updates must still use the ZIP.
            (true, false, true, true, env_dir.clone()),
            // Installed build carrying a stray portable.dbx marker.
            (true, true, false, false, default_dir.clone()),
            (true, true, true, false, env_dir.clone()),
            // Installed or unpackaged binary with DBX_DATA_DIR set.
            (false, false, true, false, env_dir.clone()),
            (false, false, false, false, default_dir.clone()),
        ] {
            let env_data_dir = env_override.then_some(env_dir.clone());
            let resolution = resolve_data_dir_from_inputs(
                default_dir.clone(),
                Some(exe_dir.clone()),
                portable_marker,
                installer_marker,
                env_data_dir,
            );
            assert_eq!(
                resolution.is_portable_executable(),
                expected_portable_executable,
                "portable_marker={portable_marker}, installer_marker={installer_marker}, env_override={env_override}"
            );
            assert_eq!(resolution.data_dir, expected_data_dir);
            // Data directory override still uses platform key storage, not the
            // portable profile's managed key.
            if portable_marker && !installer_marker && env_override {
                assert_eq!(resolution.mode, DataDirMode::EnvOverride);
                assert!(!resolution.is_portable_mode());
            }
        }

        // Non-Windows or unresolved executable directory never reports portable executable.
        assert!(!resolve_data_dir_from_inputs(default_dir, None, true, false, Some(env_dir)).is_portable_executable());
    }

    #[test]
    fn portable_mode_can_import_from_default_data_dir() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"D:\Apps\DBX");

        let resolution = resolve_data_dir_from_inputs(default_dir.clone(), Some(exe_dir), true, false, None);

        assert_eq!(alternative_data_dir(&resolution), Some(default_dir));
    }

    #[test]
    fn installed_mode_can_import_from_leftover_portable_data_dir() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"C:\Program Files\DBX");

        let resolution = resolve_data_dir_from_inputs(default_dir, Some(exe_dir.clone()), true, true, None);

        assert_eq!(alternative_data_dir(&resolution), Some(exe_dir.join("data")));
    }

    #[test]
    fn env_override_does_not_import_from_implicit_alternative_dir() {
        let default_dir = PathBuf::from(r"C:\Users\Administrator\AppData\Roaming\com.dbx.app");
        let exe_dir = PathBuf::from(r"D:\Apps\DBX");

        let resolution =
            resolve_data_dir_from_inputs(default_dir, Some(exe_dir), true, false, Some(PathBuf::from(r"E:\DBXData")));

        assert_eq!(alternative_data_dir(&resolution), None);
    }
}
