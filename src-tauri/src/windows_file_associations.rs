//! Opt-in, per-user registrations for Windows "Open with" and Default Apps.
//! Never replace an extension's default value or Explorer's protected UserChoice.
//! Keep the identifiers in sync with windows/nsis/installer.nsi.

use std::io;

const EXTENSIONS: [&str; 5] = ["sql", "db", "sqlite", "sqlite3", "duckdb"];
const PROG_ID: &str = "com.dbx.app.File";
const COMMAND_KEY: &str = r"Software\Classes\com.dbx.app.File\shell\open\command";
const REGISTERED: &str = r"Software\RegisteredApplications";
const APP_ID: &str = "com.dbx.app";
const CAPABILITIES: &str = r"Software\com.dbx.app\Capabilities";
const ASSOCIATIONS: &str = r"Software\com.dbx.app\Capabilities\FileAssociations";

trait Registry {
    fn read(&self, key: &str, name: &str) -> io::Result<Option<String>>;
    fn write(&mut self, key: &str, name: &str, value: Option<&str>) -> io::Result<()>;
}

fn open_with(ext: &str) -> String {
    format!(r"Software\Classes\.{ext}\OpenWithProgids")
}

fn update(registry: &mut impl Registry, exe: &str, change: Option<(&str, bool)>) -> io::Result<Vec<String>> {
    if change.is_some_and(|(ext, _)| !EXTENSIONS.contains(&ext)) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "Unsupported file extension"));
    }
    let command = format!(r#""{exe}" "%1""#);
    let owner = registry.read(COMMAND_KEY, "")?;
    if owner.as_deref().is_some_and(|s| !s.eq_ignore_ascii_case(&command)) {
        return Err(io::Error::new(io::ErrorKind::AlreadyExists, "Another installation owns this registration"));
    }
    // Preserve the shared ProgID while any other extension references it,
    // even if Windows or a third-party utility removed one of its two entries.
    let mut another_reference = false;
    let mut enabled = Vec::new();
    for ext in EXTENSIONS {
        let listed =
            registry.read(ASSOCIATIONS, &format!(".{ext}"))?.is_some_and(|id| id.eq_ignore_ascii_case(PROG_ID));
        let offered = registry.read(&open_with(ext), PROG_ID)?.is_some();
        if change.is_some_and(|(target, _)| target != ext) && (listed || offered) {
            another_reference = true;
        }
        if listed && offered {
            enabled.push(ext.to_string());
        }
    }
    let Some((ext, on)) = change else {
        return Ok(if owner.is_some() { enabled } else { Vec::new() });
    };
    if !on && owner.is_none() {
        return Ok(Vec::new());
    }
    enabled.retain(|item| item != ext);
    if on {
        enabled.push(ext.to_string());
    }

    // Validate ownership before touching anything, including shared registration
    // values. A partial failure must not leave a dead option in the shell.
    let open_with_key = open_with(ext);
    let suffix = format!(".{ext}");
    let shared = [
        (COMMAND_KEY, "", command.as_str()),
        (CAPABILITIES, "ApplicationName", "DBX"),
        (CAPABILITIES, "ApplicationDescription", "DBX SQL Editor"),
        (REGISTERED, APP_ID, CAPABILITIES),
    ];
    let per_type = [(ASSOCIATIONS, suffix.as_str(), PROG_ID), (open_with_key.as_str(), PROG_ID, "")];
    let mut edits = Vec::new();
    for (key, name, value) in shared.into_iter().chain(per_type) {
        let previous = registry.read(key, name)?;
        if previous.as_deref().is_some_and(|old| !old.eq_ignore_ascii_case(value)) {
            return Err(io::Error::new(io::ErrorKind::AlreadyExists, "Another application owns this registration"));
        }
        let desired = if key == ASSOCIATIONS || key == open_with_key { on } else { on || another_reference };
        if previous.is_some() != desired {
            edits.push((key, name, previous, desired.then_some(value)));
        }
    }
    if !on {
        edits.reverse();
    }
    for (index, (key, name, _, value)) in edits.iter().enumerate() {
        if let Err(error) = registry.write(key, name, *value) {
            for (path, field, old, written) in edits[..index].iter().rev() {
                if registry.read(path, field).is_ok_and(|actual| actual.as_deref() == *written) {
                    let _ = registry.write(path, field, old.as_deref());
                }
            }
            return Err(error);
        }
    }
    Ok(enabled)
}

// An entry may have been repurposed since registration. Only remove
// matching values, never repair partial registrations during uninstall.
fn unregister_all(registry: &mut impl Registry, exe: &str) {
    let command = format!(r#""{exe}" "%1""#);
    if !registry.read(COMMAND_KEY, "").is_ok_and(|v| v.is_some_and(|s| s.eq_ignore_ascii_case(&command))) {
        return;
    }
    let mut remove = |key: &str, name: &str, expected: &str| {
        if registry.read(key, name).is_ok_and(|v| v.is_some_and(|s| s.eq_ignore_ascii_case(expected))) {
            let _ = registry.write(key, name, None);
        }
    };
    for ext in EXTENSIONS {
        remove(&open_with(ext), PROG_ID, "");
        remove(ASSOCIATIONS, &format!(".{ext}"), PROG_ID);
    }
    remove(REGISTERED, APP_ID, CAPABILITIES);
    remove(CAPABILITIES, "ApplicationName", "DBX");
    remove(CAPABILITIES, "ApplicationDescription", "DBX SQL Editor");
    remove(COMMAND_KEY, "", &command);
}

#[cfg(windows)]
mod native {
    use super::*;
    use windows_sys::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};
    use winreg::{
        enums::{HKEY_CURRENT_USER, KEY_SET_VALUE},
        RegKey,
    };

    impl Registry for RegKey {
        fn read(&self, key: &str, name: &str) -> io::Result<Option<String>> {
            match self.open_subkey(key).and_then(|k| k.get_value(name)) {
                Ok(value) => Ok(Some(value)),
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(error),
            }
        }

        fn write(&mut self, key: &str, name: &str, value: Option<&str>) -> io::Result<()> {
            match value {
                Some(text) => self.create_subkey(key)?.0.set_value(name, &text),
                None => self.open_subkey_with_flags(key, KEY_SET_VALUE)?.delete_value(name),
            }
        }
    }

    pub fn unregister_file_associations() {
        let Ok(exe) = std::env::current_exe() else { return };
        let Some(path) = exe.to_str() else { return };
        unregister_all(&mut RegKey::predef(HKEY_CURRENT_USER), path);
        // SAFETY: SHCNE_ASSOCCHANGED takes no item pointers.
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED as i32, SHCNF_IDLIST, std::ptr::null(), std::ptr::null()) };
    }

    pub(crate) fn apply(change: Option<(&str, bool)>) -> io::Result<Vec<String>> {
        let exe = std::env::current_exe()?;
        let path = exe.to_str().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Invalid executable path"))?;
        // Workspace windows share the same registry keys. A second call
        // must not observe a partial edit or race a rollback.
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let result = {
            let _guard = LOCK.lock().unwrap_or_else(|error| error.into_inner());
            update(&mut RegKey::predef(HKEY_CURRENT_USER), path, change)?
        };
        if change.is_some() {
            // SAFETY: SHCNE_ASSOCCHANGED takes no item pointers.
            unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED as i32, SHCNF_IDLIST, std::ptr::null(), std::ptr::null()) };
        }
        Ok(result)
    }
}

#[cfg(windows)]
pub(crate) use native::apply;
#[cfg(windows)]
pub use native::unregister_file_associations;

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    const EXE: &str = r"C:\Program Files (x86)\测试\DBX.exe";

    #[derive(Default)]
    struct TestRegistry {
        data: BTreeMap<(String, String), String>,
        fail_at: Option<usize>,
        writes: usize,
    }

    impl Registry for TestRegistry {
        fn read(&self, key: &str, name: &str) -> io::Result<Option<String>> {
            Ok(self.data.get(&(key.into(), name.into())).cloned())
        }
        fn write(&mut self, key: &str, name: &str, value: Option<&str>) -> io::Result<()> {
            self.writes += 1;
            if self.fail_at == Some(self.writes) {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            let address = (key.into(), name.into());
            if let Some(text) = value {
                self.data.insert(address, text.into());
            } else {
                self.data.remove(&address);
            }
            Ok(())
        }
    }

    #[test]
    fn uninstall_only_removes_associations_owned_by_this_copy() {
        let mut registry = TestRegistry::default();
        let default = (r"Software\Classes\.sql".to_string(), String::new());
        registry.data.insert(default, "Editor".to_string());
        let untouched = registry.data.clone();
        for ext in EXTENSIONS {
            update(&mut registry, EXE, Some((ext, true))).unwrap();
        }
        let registered = registry.data.clone();
        unregister_all(&mut registry, r"D:\Other\DBX.exe");
        assert_eq!(registry.data, registered);
        unregister_all(&mut registry, EXE);
        assert_eq!(registry.data, untouched);
        unregister_all(&mut registry, EXE);
        assert_eq!(registry.data, untouched);
    }

    #[test]
    fn uninstall_skips_foreign_values_without_abandoning_other_extensions() {
        let mut registry = TestRegistry::default();
        for ext in ["sql", "db"] {
            update(&mut registry, EXE, Some((ext, true))).unwrap();
        }
        let other = BTreeMap::from([
            ((ASSOCIATIONS.to_string(), ".sql".to_string()), "Other.Editor".to_string()),
            ((CAPABILITIES.to_string(), "ApplicationName".to_string()), "Other".to_string()),
        ]);
        registry.data.extend(other.clone());
        unregister_all(&mut registry, EXE);
        assert_eq!(registry.data, other);
    }

    #[test]
    fn reading_and_invalid_requests_never_write() {
        let mut registry = TestRegistry::default();
        assert!(update(&mut registry, EXE, None).unwrap().is_empty());
        for ext in ["", ".db", "sqlite2", "DB", "exe", "db ", r"db\shell\open", "sql\0"] {
            assert_eq!(update(&mut registry, EXE, Some((ext, true))).unwrap_err().kind(), io::ErrorKind::InvalidInput);
        }
        assert_eq!(registry.writes, 0);
    }

    #[test]
    fn each_extension_is_reversible_and_never_takes_over_default_apps() {
        let mut registry = TestRegistry::default();
        registry.write(r"Software\Classes\.db", "", Some("Other.Handler")).unwrap();
        registry.write(&open_with("db"), "Other.Handler", Some("")).unwrap();
        let original = registry.data.clone();
        for ext in EXTENSIONS {
            update(&mut registry, EXE, Some((ext, true))).unwrap();
        }
        assert_eq!(registry.read(COMMAND_KEY, "").unwrap().unwrap(), format!(r#""{EXE}" "%1""#));
        assert_eq!(registry.read(r"Software\Classes\.db", "").unwrap().unwrap(), "Other.Handler");
        assert_eq!(update(&mut registry, EXE, None).unwrap(), EXTENSIONS);
        let writes = registry.writes;
        update(&mut registry, EXE, Some(("sqlite", true))).unwrap();
        assert_eq!(registry.writes, writes);
        for (idx, ext) in EXTENSIONS.into_iter().enumerate() {
            update(&mut registry, EXE, Some((ext, false))).unwrap();
            assert_eq!(update(&mut registry, EXE, None).unwrap(), EXTENSIONS[idx + 1..]);
        }
        assert_eq!(registry.data, original);
    }

    #[test]
    fn never_replaces_a_different_install_or_unrelated_registry_value() {
        let mut registry = TestRegistry::default();
        update(&mut registry, EXE, Some(("sqlite", true))).unwrap();
        let previous = registry.data.clone();
        for enabled in [true, false] {
            assert!(update(&mut registry, r"D:\Other\dbx.exe", Some(("sqlite", enabled))).is_err());
        }
        assert_eq!(registry.data, previous);
        registry.write(ASSOCIATIONS, ".sqlite", Some("Other.Handler")).unwrap();
        let modified = registry.data.clone();
        assert!(update(&mut registry, EXE, Some(("sqlite", false))).is_err());
        assert_eq!(registry.data, modified);
    }

    #[test]
    fn removing_one_extension_keeps_others_with_partial_registrations() {
        let mut registry = TestRegistry::default();
        update(&mut registry, EXE, Some(("sqlite", true))).unwrap();
        update(&mut registry, EXE, Some(("db", true))).unwrap();
        registry.write(&open_with("sqlite"), PROG_ID, None).unwrap();
        update(&mut registry, EXE, Some(("db", false))).unwrap();
        // The other registration still points to this class in Default Apps.
        assert!(registry.read(COMMAND_KEY, "").unwrap().is_some());
        update(&mut registry, EXE, Some(("sqlite", true))).unwrap();
        assert_eq!(update(&mut registry, EXE, None).unwrap(), ["sqlite"]);
    }

    #[test]
    fn failure_at_each_write_restores_previous_state() {
        for enable in [true, false] {
            for position in 1..=6 {
                let mut registry = TestRegistry::default();
                if !enable {
                    update(&mut registry, EXE, Some(("db", true))).unwrap();
                }
                let original = registry.data.clone();
                registry.fail_at = Some(registry.writes + position);
                assert!(update(&mut registry, EXE, Some(("db", enable))).is_err());
                assert_eq!(registry.data, original);
            }
        }
    }
}
