//! What the pages of plugins keep: small JSON values in the directory of the plugin, in the
//! file the desktop client has them in. See plugin_storage.rs of src-tauri.

use std::io::Write;
use std::path::Path;
use std::sync::{Mutex, PoisonError};

use serde_json::{Map, Value};

const FILE: &str = "ui-storage.json";
const LARGEST_VALUE: usize = 256 * 1024;
const LARGEST: usize = 1024 * 1024;
const MOST_KEYS: usize = 1024;
const LONGEST_KEY: usize = 256;

/// Two pages of a plugin can change it at once.
static CHANGES: Mutex<()> = Mutex::new(());

fn read(directory: &Path) -> Result<Map<String, Value>, String> {
    let path = directory.join(FILE);
    let content = match std::fs::read(&path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(format!("cannot read plugin UI storage: {error}")),
    };
    if let Ok(entries) = serde_json::from_slice(&content) {
        return Ok(entries);
    }
    // A damaged file is put aside for the user, and the plugin begins anew.
    std::fs::rename(&path, directory.join(format!("{FILE}.corrupt"))).map_err(|error| error.to_string())?;
    Ok(Map::new())
}

fn write(directory: &Path, entries: &Map<String, Value>) -> Result<(), String> {
    let content = serde_json::to_vec(entries).map_err(|error| error.to_string())?;
    if content.len() > LARGEST {
        return Err(format!("plugin UI storage exceeds {LARGEST} bytes"));
    }
    let temporary = directory.join(format!("{FILE}.tmp"));
    let replace = || {
        std::fs::create_dir_all(directory)?;
        let mut file = std::fs::File::create(&temporary)?;
        file.write_all(&content)?;
        file.sync_all()?;
        std::fs::rename(&temporary, directory.join(FILE))
    };
    replace().map_err(|error| format!("cannot write plugin UI storage: {error}"))
}

/// Read a value, or with a change put another in its place; None removes it.
pub(crate) fn access(directory: &Path, key: &str, change: Option<Option<Value>>) -> Result<Value, String> {
    if key.is_empty() || key.chars().count() > LONGEST_KEY || key.chars().any(char::is_control) {
        return Err("storage key is invalid".into());
    }
    let _one = CHANGES.lock().unwrap_or_else(PoisonError::into_inner);
    let mut entries = read(directory)?;
    match change {
        None => return Ok(entries.remove(key).unwrap_or_default()),
        Some(Some(value)) => {
            if value.to_string().len() > LARGEST_VALUE {
                return Err(format!("host.storage value exceeds {LARGEST_VALUE} bytes"));
            }
            entries.insert(key.into(), value);
            if entries.len() > MOST_KEYS {
                return Err(format!("plugin UI storage exceeds {MOST_KEYS} keys"));
            }
        }
        Some(None) => {
            if entries.remove(key).is_none() {
                return Ok(Value::Null);
            }
        }
    }
    write(directory, &entries).map(|()| Value::Null)
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{FILE, access};

    #[test]
    fn values_are_kept_within_limits() {
        let at = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        assert_eq!(access(&at, "theme", None), Ok(Value::Null));
        access(&at, "theme", Some(Some(json!({"dark": true})))).unwrap();
        access(&at, "other", Some(Some(json!(1)))).unwrap();
        assert_eq!(access(&at, "theme", None), Ok(json!({"dark": true})));
        access(&at, "theme", Some(None)).unwrap();
        assert_eq!(access(&at, "theme", None), Ok(Value::Null));
        assert!(access(&at, "a\nb", None).is_err() && access(&at, "", None).is_err());
        assert!(access(&at, "big", Some(Some("x".repeat(300_000).into()))).is_err());
        assert_eq!(access(&at, "other", None), Ok(json!(1)));

        std::fs::write(at.join(FILE), "{broken").unwrap();
        assert_eq!(access(&at, "other", None), Ok(Value::Null));
        assert!(at.join("ui-storage.json.corrupt").exists());
        std::fs::remove_dir_all(at).unwrap();
    }
}
