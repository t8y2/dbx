//! Keep the current-user NSIS entry in sync with a confirmed promotion.

use std::path::Path;

#[cfg(windows)]
pub(crate) fn sync_promoted_version(build: &str, promoted: &str) -> std::io::Result<()> {
    let Some(stable) = dbx_platform::version::promoted_base_version(build, Some(promoted)) else {
        return Ok(());
    };
    let exe = std::env::current_exe()?;
    let path = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\DBX";
    match update_entry(path, &exe, build, &stable) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

#[cfg(windows)]
fn update_entry(path: &str, exe: &Path, build: &str, stable: &str) -> std::io::Result<()> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE};
    use winreg::RegKey;

    // Open only the existing NSIS key. MSI has its own product-code entry.
    let key = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(path, KEY_QUERY_VALUE | KEY_SET_VALUE)?;
    if matches_install(
        exe,
        build,
        &key.get_value::<String, _>("InstallLocation")?,
        &key.get_value::<String, _>("MainBinaryName")?,
        &key.get_value::<String, _>("DBXBuildVersion")?,
        &key.get_value::<String, _>("DisplayVersion")?,
    ) {
        key.set_value("DisplayVersion", &stable)?;
    }
    Ok(())
}

fn matches_install(exe: &Path, build: &str, location: &str, binary: &str, installed: &str, display: &str) -> bool {
    // NSIS quotes InstallLocation. Check both path components separately so
    // a second copy of the same build cannot update this entry.
    let directory = Path::new(location.trim_matches('"'));
    build == installed
        && build == display
        && exe.parent().is_some_and(|parent| parent.as_os_str().eq_ignore_ascii_case(directory.as_os_str()))
        && exe.file_name().is_some_and(|name| name.eq_ignore_ascii_case(binary))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_matching_unmodified_nsis_entry_is_eligible() {
        let build = "0.6.71-beta.20261115.1";
        let exe = Path::new("Apps").join("DBX").join("dbx.exe");
        let location = format!(r#""{}""#, exe.parent().unwrap().display());
        let eligible = |dir, name, installed, display| matches_install(&exe, build, dir, name, installed, display);
        assert!(eligible(&location, "DBX.exe", build, build));
        assert!(!eligible("another directory", "dbx.exe", build, build));
        assert!(!eligible(&location, "other.exe", build, build));
        assert!(!eligible(&location, "dbx.exe", "0.6.71-beta.20261114.1", build));
        assert!(!eligible(&location, "dbx.exe", build, "0.6.71"));
        assert!(!eligible(&location, "dbx.exe", build, "0.6.72"));
    }

    #[cfg(windows)]
    #[test]
    fn promotion_changes_only_the_display_version() -> std::io::Result<()> {
        let hkcu = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
        let path = format!(r"Software\DBX-Uninstall-Test-{}", std::process::id());
        let build = "0.6.71-beta.20261115.1";
        let exe = Path::new(r"C:\Program Files\DBX\dbx.exe");
        let (key, _) = hkcu.create_subkey(&path)?;
        key.set_value("InstallLocation", &r#""C:\Program Files\DBX""#)?;
        key.set_value("MainBinaryName", &"dbx.exe")?;
        key.set_value("DBXBuildVersion", &build)?;
        key.set_value("DisplayVersion", &build)?;
        update_entry(&path, exe, build, "0.6.71")?;
        let display: String = key.get_value("DisplayVersion")?;
        let raw: String = key.get_value("DBXBuildVersion")?;
        drop(key);
        hkcu.delete_subkey(&path)?;
        assert_eq!(display, "0.6.71");
        assert_eq!(raw, build);
        Ok(())
    }
}
