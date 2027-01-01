//! The private keys of this computer, for a field that names one: ssh_keys.rs of the desktop
//! client.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use russh::keys::{Error, decode_secret_key};
use serde::Serialize;

use crate::session::Session;

#[derive(Serialize)]
pub(crate) struct LocalKey {
    path: String,
    /// What its name suggests when it cannot be read, or nothing.
    algorithm: String,
    encrypted: bool,
}

fn is_key(name: &str) -> bool {
    !name.starts_with('.')
        && !name.ends_with(".pub")
        && (name == "identity" || name.starts_with("id_") || name.ends_with(".pem") || name.ends_with(".key"))
}

/// A key that the configuration names is relative to the directory of the configuration.
fn named(path: &str, home: &Path) -> PathBuf {
    match path.trim().strip_prefix('~') {
        Some(rest) => home.join(rest.trim_start_matches(['/', '\\'])),
        None => home.join(".ssh").join(path.trim()),
    }
}

fn inspect(path: &Path) -> LocalKey {
    let text = String::from_utf8_lossy(&std::fs::read(path).unwrap_or_default()).into_owned();
    let key = decode_secret_key(&text, None);
    let encrypted = matches!(key, Err(Error::KeyIsEncrypted)) || text.contains("ENCRYPTED");
    let algorithm = key.map(|key| key.algorithm().to_string()).unwrap_or_else(|_| {
        let name = path.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
        let known = [("ed25519", "ssh-ed25519"), ("ecdsa", "ecdsa"), ("dsa", "ssh-dss"), ("rsa", "ssh-rsa")];
        known.into_iter().find(|(part, _)| name.contains(part)).map(|(_, known)| known.into()).unwrap_or_default()
    });
    LocalKey { path: path.display().to_string(), algorithm, encrypted }
}

fn keys_in(home: &Path, configured: impl Iterator<Item = String>) -> Vec<LocalKey> {
    let mut paths: BTreeSet<PathBuf> =
        configured.filter(|path| !path.trim().is_empty()).map(|path| named(&path, home)).collect();
    for entry in std::fs::read_dir(home.join(".ssh")).into_iter().flatten().flatten() {
        if entry.file_name().to_str().is_some_and(is_key) {
            paths.insert(entry.path());
        }
    }
    paths.iter().filter(|path| path.is_file()).map(|path| inspect(path)).collect()
}

impl Session {
    pub(crate) fn ssh_keys(&self) -> Result<Vec<LocalKey>, String> {
        let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
        let home = PathBuf::from(home.ok_or("Could not resolve the home directory")?);
        let hosts = dbx_core::ssh_config::list_hosts().unwrap_or_default(); // there need not be a configuration
        Ok(keys_in(&home, hosts.into_iter().filter_map(|host| host.identity_file)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_keys_are_found_by_name_and_by_the_configuration() {
        let home = std::env::temp_dir().join(format!("dbx-viva-keys-{}", std::process::id()));
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        for (name, text) in [
            (".ssh/id_ed25519", "not a key"),
            (".ssh/old_rsa.pem", "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n"),
            (".ssh/id_rsa.pub", "public"),
            (".ssh/known_hosts", ""),
            (".ssh/work", ""),
            ("elsewhere", ""),
        ] {
            std::fs::write(home.join(name), text).unwrap();
        }
        let configured = ["work", "~/elsewhere", "~/gone", " "].map(String::from);
        let found = keys_in(&home, configured.into_iter());
        let names =
            found.iter().map(|key| (key.path.rsplit('/').next().unwrap(), key.algorithm.as_str(), key.encrypted));
        let expected = [
            ("id_ed25519", "ssh-ed25519", false),
            ("old_rsa.pem", "ssh-rsa", true),
            ("work", "", false),
            ("elsewhere", "", false),
        ];
        assert_eq!(names.collect::<Vec<_>>(), expected);
        let _ = std::fs::remove_dir_all(home);
    }
}
