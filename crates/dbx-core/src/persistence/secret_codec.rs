//! Encryption primitives for values persisted in `connection_secrets`.
//!
//! The database deliberately stores only an envelope (`dbxenc1...`) for new
//! values. Desktop builds keep the local key in the operating system
//! credential store (macOS Keychain, Windows Credential Manager, or Linux
//! Secret Service). `DBX_SECRET_KEY` and `DBX_SECRET_KEY_FILE` are supported
//! for headless deployments. A per-user key file remains as a compatibility
//! fallback for installations created before native credential storage was
//! enabled; on key-file-first platforms it may also be provisioned
//! automatically when no credential store is reachable. The key is always
//! outside the database and never enters a sync file.

use aes_gcm::{
    aead::{rand_core::RngCore, Aead, KeyInit, OsRng},
    Aes256Gcm, Nonce,
};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine as _;

const PREFIX: &str = "dbxenc1";
#[cfg(feature = "os-keyring")]
const KEYRING_SERVICE: &str = "com.dbx.app.secret-store.v1";
#[cfg(feature = "os-keyring")]
const KEYRING_USER: &str = "local-data-encryption-key";
// Secret Service attribute layout written by the keyring crate (the desktop
// writer): target is always present and defaults to "default"; entries from
// older keyring versions may lack it, so lookups fall back to the two-attribute
// search.
#[cfg(all(feature = "os-keyring", target_os = "linux"))]
const KEYRING_TARGET: &str = "default";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretKeyPolicy {
    PlatformDefault,
    ManagedDataDir,
    ExternalOnly,
    #[cfg(any(test, feature = "test-support"))]
    TestDataDir,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretKeySource {
    ExplicitFile,
    ExplicitEnv,
    ManagedDataDir,
    PlatformStore,
    Unavailable,
}

impl SecretKeySource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ExplicitFile => "explicit_file",
            Self::ExplicitEnv => "explicit_env",
            Self::ManagedDataDir => "managed_data_dir",
            Self::PlatformStore => "platform_store",
            Self::Unavailable => "unavailable",
        }
    }
}

#[derive(Clone, Copy)]
pub struct SecretKeyResolution {
    pub codec: SecretCodec,
    pub source: SecretKeySource,
}

#[derive(Clone, Copy)]
pub struct SecretCodec {
    key: [u8; 32],
}

pub(super) enum SecretReadError {
    Invalid(&'static str),
    Authentication,
}

impl SecretCodec {
    /// Explicit, destructive-recovery provisioning only. Unlike the ordinary
    /// first-write path, never accept another writer's key as our new key.
    pub(crate) fn create_credential_recovery_key(
        policy: SecretKeyPolicy,
        data_dir: &std::path::Path,
    ) -> Result<Self, String> {
        if std::env::var_os("DBX_SECRET_KEY").is_some() || std::env::var_os("DBX_SECRET_KEY_FILE").is_some() {
            return Err("CREDENTIAL_RESET_EXTERNAL_KEY".to_string());
        }
        match Self::resolve(policy, data_dir, false) {
            Err(error) if matches!(error.as_str(), "MISSING_MANAGED_KEY" | "KEY_PROVIDER_UNAVAILABLE") => {}
            _ => return Err("CREDENTIAL_RESET_KEY_CHANGED".to_string()),
        }
        let mut key = [0u8; 32];
        OsRng.fill_bytes(&mut key);
        let codec = Self::new(key);
        match policy {
            SecretKeyPolicy::ManagedDataDir => {
                codec.persist_managed_data_dir_key(data_dir)?;
            }
            #[cfg(any(test, feature = "test-support"))]
            SecretKeyPolicy::TestDataDir => {
                codec.persist_managed_data_dir_key(data_dir)?;
            }
            #[cfg(all(target_os = "windows", feature = "os-keyring"))]
            SecretKeyPolicy::PlatformDefault => {
                let _creation_lock = lock_platform_key_creation()?;
                let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
                    .map_err(|_| "KEYRING_ACCESS_FAILED".to_string())?;
                match entry.get_password() {
                    Err(keyring::Error::NoEntry) => {}
                    Ok(_) => return Err("CREDENTIAL_RESET_KEY_CHANGED".to_string()),
                    Err(_) => return Err("KEYRING_ACCESS_FAILED".to_string()),
                }
                let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(key);
                entry.set_password(&encoded).map_err(|_| "KEYRING_WRITE_FAILED".to_string())?;
            }
            _ => return Err("CREDENTIAL_RESET_UNSUPPORTED".to_string()),
        }
        // Bypass all Storage caches: persistence and source precedence must be
        // verified before the caller is allowed to commit credential removal.
        let persisted = Self::resolve(policy, data_dir, false)?.codec;
        if persisted.key != codec.key {
            return Err("CREDENTIAL_RESET_KEY_CHANGED".to_string());
        }
        let probe = codec.encrypt("credential-reset", "verification", "readback")?;
        if persisted.decrypt("credential-reset", "verification", &probe)? != "readback" {
            return Err("CREDENTIAL_RESET_KEY_VERIFICATION_FAILED".to_string());
        }
        Ok(persisted)
    }

    pub const fn new(key: [u8; 32]) -> Self {
        Self { key }
    }

    /// Build a codec from a high-entropy passphrase using Argon2id.
    pub fn from_passphrase(passphrase: &str) -> Result<Self, String> {
        if passphrase.is_empty() {
            return Err("secret key cannot be empty".to_string());
        }
        let mut key = [0u8; 32];
        let params = Params::new(19 * 1024, 2, 1, Some(32)).map_err(|e| e.to_string())?;
        Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
            .hash_password_into(passphrase.as_bytes(), b"dbx-local-secret-store-v1", &mut key)
            .map_err(|e| e.to_string())?;
        Ok(Self::new(key))
    }

    /// Resolve the configured key without exposing key material in errors.
    /// `allow_create` is intentionally explicit so status checks remain read-only.
    pub fn resolve(
        policy: SecretKeyPolicy,
        data_dir: &std::path::Path,
        allow_create: bool,
    ) -> Result<SecretKeyResolution, String> {
        Self::resolve_with_env(policy, data_dir, allow_create, |name| std::env::var_os(name))
    }

    /// [`Self::resolve`] with the environment lookup injected. `DBX_SECRET_KEY`
    /// and `DBX_SECRET_KEY_FILE` are process global, so tests drive the explicit
    /// key branches through here instead of mutating the environment: a mutation
    /// in flight would silently change the key every other test in the same
    /// binary resolves, and the tests that encrypt with one key would fail to
    /// decrypt once it is restored.
    fn resolve_with_env<F>(
        policy: SecretKeyPolicy,
        data_dir: &std::path::Path,
        allow_create: bool,
        env_lookup: F,
    ) -> Result<SecretKeyResolution, String>
    where
        F: Fn(&str) -> Option<std::ffi::OsString>,
    {
        #[cfg(any(test, feature = "test-support"))]
        if matches!(policy, SecretKeyPolicy::TestDataDir) {
            return Self::resolve_managed_data_dir(data_dir, allow_create);
        }
        if let Some(path) = env_lookup("DBX_SECRET_KEY_FILE") {
            let path = std::path::PathBuf::from(path);
            let codec = Self::read_key_file(&path, false)?;
            return Ok(SecretKeyResolution { codec, source: SecretKeySource::ExplicitFile });
        }
        if let Some(value) = env_lookup("DBX_SECRET_KEY") {
            let value = value.to_str().ok_or_else(|| "SECRET_KEY_INVALID".to_string())?;
            let codec = Self::from_key_material(value.trim()).map_err(|_| "SECRET_KEY_INVALID".to_string())?;
            return Ok(SecretKeyResolution { codec, source: SecretKeySource::ExplicitEnv });
        }

        match policy {
            SecretKeyPolicy::ManagedDataDir => Self::resolve_managed_data_dir(data_dir, allow_create),
            SecretKeyPolicy::ExternalOnly => Err("MISSING_EXTERNAL_KEY".to_string()),
            #[cfg(any(test, feature = "test-support"))]
            SecretKeyPolicy::TestDataDir => Self::resolve_managed_data_dir(data_dir, allow_create),
            SecretKeyPolicy::PlatformDefault => {
                Self::resolve_platform_default(default_key_path(), allow_create, platform_keyring_codec)
            }
        }
    }

    fn resolve_managed_data_dir(data_dir: &std::path::Path, allow_create: bool) -> Result<SecretKeyResolution, String> {
        let path = managed_key_path(data_dir);
        match path.symlink_metadata() {
            Ok(metadata) if metadata.file_type().is_symlink() => Err("KEY_FILE_UNAVAILABLE".to_string()),
            Ok(_) => {
                if allow_create {
                    secure_managed_key_permissions(&path)?;
                }
                let codec = read_key_file_with_retry(&path, true)?;
                Ok(SecretKeyResolution { codec, source: SecretKeySource::ManagedDataDir })
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && allow_create => {
                let codec = create_managed_key(&path)?;
                Ok(SecretKeyResolution { codec, source: SecretKeySource::ManagedDataDir })
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err("MISSING_MANAGED_KEY".to_string()),
            Err(_) => Err("KEY_FILE_UNAVAILABLE".to_string()),
        }
    }

    fn resolve_platform_default<F>(
        compatibility_path: Option<std::path::PathBuf>,
        allow_create: bool,
        platform_provider: F,
    ) -> Result<SecretKeyResolution, String>
    where
        F: FnOnce(bool) -> Result<Option<SecretCodec>, String>,
    {
        let compatibility_error = if let Some(path) = compatibility_path.as_ref().filter(|path| path.exists()) {
            // Another process may have just created this file and not finished
            // writing it yet; retry briefly before treating it as corrupt.
            match read_key_file_with_retry(path, false) {
                Ok(codec) => return Ok(SecretKeyResolution { codec, source: SecretKeySource::ManagedDataDir }),
                Err(error) => Some(error),
            }
        } else {
            None
        };
        // A keychain item that exists but cannot be read must not silently
        // fall through to provisioning a brand-new key, which would strand the
        // existing ciphertext behind the wrong key.
        match platform_provider(allow_create) {
            Ok(Some(codec)) => return Ok(SecretKeyResolution { codec, source: SecretKeySource::PlatformStore }),
            Ok(None) => {}
            Err(detail) => return Err(detail),
        }
        if let Some(error) = compatibility_error {
            return Err(error);
        }
        // Auto-provisioning the per-user fallback key is reserved for
        // key-file platforms (Linux without a reachable Secret Service). On
        // macOS and Windows the OS credential store is canonical: when the
        // platform provider is absent (keyring feature compiled out, e.g.
        // `--no-default-features` runs), writing a competing global key file
        // next to real installations would strand them behind the wrong key,
        // because this file outranks the keychain on every later launch.
        // Test builds are exempt so unit tests keep working without the
        // native backend; `default_key_path` sandboxes their key to the
        // system temp directory in that case.
        #[cfg(any(not(any(target_os = "macos", target_os = "windows")), test))]
        if allow_create {
            if let Some(path) = compatibility_path {
                let codec = create_key_file(&path, false)?;
                return Ok(SecretKeyResolution { codec, source: SecretKeySource::ManagedDataDir });
            }
        }
        Err("KEY_PROVIDER_UNAVAILABLE".to_string())
    }

    /// Read an explicitly configured key, then an existing compatibility key
    /// file, then the platform credential store. The file is checked before
    /// creating a new keyring entry so upgrades cannot strand an existing
    /// database behind a newly generated device key.
    pub fn from_env_or_default() -> Result<Self, String> {
        Self::resolve(SecretKeyPolicy::PlatformDefault, std::path::Path::new("."), true).map(|resolved| resolved.codec)
    }

    /// Inspect existing key material without creating files or keyring entries.
    /// Headless migration must use an explicitly configured persistent key.
    pub fn from_existing_provider(require_external: bool) -> Result<Self, String> {
        let policy = if require_external { SecretKeyPolicy::ExternalOnly } else { SecretKeyPolicy::PlatformDefault };
        Self::resolve(policy, std::path::Path::new("."), false).map(|resolved| resolved.codec)
    }

    /// Provision only after a read-only probe found no usable provider. This
    /// is called by the desktop migration wizard only for plaintext-only
    /// legacy data; headless callers never use it. If the platform keyring is
    /// unavailable, the documented per-user key-file fallback keeps Linux
    /// desktop upgrades recoverable without putting a key in SQLite.
    pub fn provision_for_migration() -> Result<Self, String> {
        Self::resolve(SecretKeyPolicy::PlatformDefault, std::path::Path::new("."), true).map(|resolved| resolved.codec)
    }

    pub(crate) fn from_platform_store() -> Result<Option<Self>, String> {
        platform_keyring_codec(false)
    }

    pub(crate) fn persist_managed_data_dir_key(&self, data_dir: &std::path::Path) -> Result<(), String> {
        let path = managed_key_path(data_dir);
        let parent = path.parent().ok_or_else(|| "KEY_FILE_UNAVAILABLE".to_string())?;
        std::fs::create_dir_all(parent).map_err(|_| "KEY_FILE_UNAVAILABLE".to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| "KEY_FILE_UNAVAILABLE".to_string())?;
        }
        let persisted = write_key_file(&path, true, *self)?;
        if persisted.key != self.key {
            return Err("SECRET_KEY_MISMATCH".to_string());
        }
        secure_managed_key_permissions(&path)
    }

    fn read_key_file(path: &std::path::Path, reject_symlink: bool) -> Result<Self, String> {
        let metadata = if reject_symlink { path.symlink_metadata() } else { path.metadata() }
            .map_err(|_| "KEY_FILE_UNAVAILABLE".to_string())?;
        if (reject_symlink && metadata.file_type().is_symlink()) || !metadata.is_file() {
            return Err("KEY_FILE_UNAVAILABLE".to_string());
        }
        let value = std::fs::read_to_string(path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::InvalidData {
                "SECRET_KEY_INVALID"
            } else {
                "KEY_FILE_UNAVAILABLE"
            }
        })?;
        Self::from_key_material(value.trim()).map_err(|_| "SECRET_KEY_INVALID".to_string())
    }

    fn from_key_material(value: &str) -> Result<Self, String> {
        if let Ok(bytes) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(value) {
            if bytes.len() == 32 {
                return bytes.try_into().map(Self::new).map_err(|_| "invalid key".into());
            }
        }
        if value.is_ascii() && value.len() == 64 {
            let mut out = [0u8; 32];
            for (i, slot) in out.iter_mut().enumerate() {
                *slot = u8::from_str_radix(&value[i * 2..i * 2 + 2], 16).map_err(|_| "invalid hex key")?;
            }
            return Ok(Self::new(out));
        }
        Self::from_passphrase(value)
    }

    pub fn encrypt(&self, namespace: &str, key: &str, plaintext: &str) -> Result<String, String> {
        let mut nonce = [0u8; 12];
        OsRng.fill_bytes(&mut nonce);
        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|e| e.to_string())?;
        let ciphertext = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                aes_gcm::aead::Payload { msg: plaintext.as_bytes(), aad: aad(namespace, key).as_bytes() },
            )
            .map_err(|_| "secret encryption failed".to_string())?;
        let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
        Ok(format!("{PREFIX}.{}.{}", b64.encode(nonce), b64.encode(ciphertext)))
    }

    pub fn decrypt(&self, namespace: &str, key: &str, envelope: &str) -> Result<String, String> {
        self.decrypt_classified(namespace, key, envelope).map_err(|error| match error {
            SecretReadError::Invalid(message) => message.to_string(),
            SecretReadError::Authentication => "secret decryption failed".to_string(),
        })
    }

    pub(super) fn decrypt_classified(
        &self,
        namespace: &str,
        key: &str,
        envelope: &str,
    ) -> Result<String, SecretReadError> {
        use SecretReadError::Invalid;
        let mut parts = envelope.split('.');
        if parts.next() != Some(PREFIX) {
            return Err(Invalid("unsupported secret envelope"));
        }
        let nonce = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(parts.next().ok_or(Invalid("invalid secret envelope"))?)
            .map_err(|_| Invalid("invalid secret nonce"))?;
        let ciphertext = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(parts.next().ok_or(Invalid("invalid secret envelope"))?)
            .map_err(|_| Invalid("invalid secret ciphertext"))?;
        if parts.next().is_some() || nonce.len() != 12 || ciphertext.len() < 16 {
            return Err(Invalid("invalid secret envelope"));
        }
        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|_| Invalid("invalid secret key"))?;
        let plaintext = cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                aes_gcm::aead::Payload { msg: &ciphertext, aad: aad(namespace, key).as_bytes() },
            )
            .map_err(|_| SecretReadError::Authentication)?;
        String::from_utf8(plaintext).map_err(|_| Invalid("secret is not valid UTF-8"))
    }
}

#[cfg(all(feature = "os-keyring", target_os = "macos"))]
fn platform_keyring_codec(allow_create: bool) -> Result<Option<SecretCodec>, String> {
    #[cfg(target_os = "windows")]
    let _creation_lock = if allow_create { Some(lock_platform_key_creation()?) } else { None };
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|error| format!("keyring entry unavailable: {error}"))?;
    match entry.get_password() {
        Ok(value) => {
            let codec = SecretCodec::from_key_material(value.trim()).map_err(|_| "SECRET_KEY_INVALID".to_string())?;
            return Ok(Some(codec));
        }
        Err(keyring::Error::NoEntry) => {}
        // Distinguish a present-but-unreadable keychain item (ACL denial,
        // locked keychain) from a missing one: callers surface this class in
        // diagnostics instead of the generic provider-unavailable code.
        Err(error) => return Err(format!("KEYRING_ACCESS_FAILED: {error}")),
    }
    if !allow_create {
        return Ok(None);
    }
    let mut key = [0u8; 32];
    OsRng.fill_bytes(&mut key);
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(key);
    entry.set_password(&encoded).map_err(|error| format!("KEYRING_WRITE_FAILED: {error}"))?;
    Ok(Some(SecretCodec::new(key)))
}

// The Windows credential API has no create-if-absent operation. Serialize DBX
// provisioners across data directories before the NoEntry check and write.
// Read-only probes never create or acquire this lock.
#[cfg(all(target_os = "windows", feature = "os-keyring"))]
fn lock_platform_key_creation() -> Result<std::fs::File, String> {
    let path =
        default_key_path().ok_or_else(|| "KEYRING_WRITE_FAILED".to_string())?.with_file_name(".dbx-key-provision.lock");
    std::fs::create_dir_all(path.parent().ok_or("KEYRING_WRITE_FAILED")?)
        .map_err(|_| "KEYRING_WRITE_FAILED".to_string())?;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|_| "KEYRING_WRITE_FAILED".to_string())?;
    fs2::FileExt::try_lock_exclusive(&file).map_err(|_| "KEYRING_WRITE_FAILED".to_string())?;
    Ok(file)
}

#[cfg(all(feature = "os-keyring", target_os = "windows"))]
fn platform_keyring_codec(allow_create: bool) -> Result<Option<SecretCodec>, String> {
    // Mirror restores and fresh-key creation both write to the shared
    // credential entry, so serialize them across data directories exactly like
    // fresh provisioning (see `lock_platform_key_creation`).
    let _creation_lock = if allow_create { Some(lock_platform_key_creation()?) } else { None };
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|error| format!("keyring entry unavailable: {error}"))?;
    let keyring_read = match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        // Same classification contract as macOS: an unreadable item is an
        // access failure, never a trigger for mirror recovery or replacement.
        Err(error) => return Err(format!("KEYRING_ACCESS_FAILED: {error}")),
    };
    let keyring_write =
        move |material: &str| entry.set_password(material).map_err(|error| format!("KEYRING_WRITE_FAILED: {error}"));
    keyring_codec_with_recovery_mirror(
        keyring_read,
        &keyring_write,
        recovery_mirror_path().as_deref(),
        &dpapi_protect,
        &dpapi_unprotect,
        allow_create,
    )
}

// Windows "cache cleaners" routinely delete Windows Credential Manager
// entries, which would strand every stored secret envelope behind a lost key.
// The credential-store key is therefore mirrored into a DPAPI-protected file
// next to the per-user DBX key location: system cleaners leave application
// data files alone, and DPAPI keeps the same only-this-user-on-this-machine
// protection that the Credential Manager itself provides. The mirror never
// holds independently provisioned key material — it is only ever a copy of
// the live credential-store key, so it can never outrank or replace it.
/// Seals or opens the recovery-mirror blob (DPAPI in production, a fake in tests).
#[cfg(any(test, all(feature = "os-keyring", target_os = "windows")))]
type MirrorTransform<'a> = &'a dyn Fn(&[u8]) -> Result<Vec<u8>, String>;

#[cfg(any(test, all(feature = "os-keyring", target_os = "windows")))]
fn keyring_codec_with_recovery_mirror(
    keyring_read: Result<Option<String>, String>,
    keyring_write: &dyn Fn(&str) -> Result<(), String>,
    mirror_path: Option<&std::path::Path>,
    protect: MirrorTransform<'_>,
    unprotect: MirrorTransform<'_>,
    allow_create: bool,
) -> Result<Option<SecretCodec>, String> {
    match keyring_read {
        Ok(Some(material)) => {
            let codec =
                SecretCodec::from_key_material(material.trim()).map_err(|_| "SECRET_KEY_INVALID".to_string())?;
            if let Some(path) = mirror_path {
                if recovery_mirror_needs_refresh(path, material.trim(), unprotect) {
                    if let Err(error) = write_recovery_mirror(path, material.trim(), protect) {
                        log::warn!("DBX secret key recovery mirror could not be refreshed: {error}");
                    }
                }
            }
            Ok(Some(codec))
        }
        Ok(None) => {
            if let Some(path) = mirror_path {
                if let Some(material) = read_recovery_mirror(path, unprotect) {
                    match SecretCodec::from_key_material(material.trim()) {
                        Ok(codec) => {
                            if allow_create {
                                // Restore the credential entry so the mirror and
                                // the store stay in sync for the next launch.
                                // Failure is not fatal: the mirror keeps working.
                                if let Err(error) = keyring_write(material.trim()) {
                                    log::warn!(
                                        "DBX secret key could not be restored into the credential store: {error}"
                                    );
                                }
                            }
                            return Ok(Some(codec));
                        }
                        Err(_) => log::warn!("Ignoring unreadable DBX secret key recovery mirror"),
                    }
                }
            }
            if !allow_create {
                return Ok(None);
            }
            let mut key = [0u8; 32];
            OsRng.fill_bytes(&mut key);
            let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(key);
            keyring_write(&encoded)?;
            if let Some(path) = mirror_path {
                if let Err(error) = write_recovery_mirror(path, &encoded, protect) {
                    log::warn!("DBX secret key recovery mirror could not be created: {error}");
                }
            }
            Ok(Some(SecretCodec::new(key)))
        }
        Err(error) => Err(error),
    }
}

#[cfg(any(test, all(feature = "os-keyring", target_os = "windows")))]
const RECOVERY_MIRROR_MAGIC: &[u8] = b"DBXDPAPI1";

#[cfg(any(test, all(feature = "os-keyring", target_os = "windows")))]
fn recovery_mirror_path() -> Option<std::path::PathBuf> {
    // Sibling of the per-user compatibility key file; shares its test sandbox.
    default_key_path().map(|path| path.with_file_name("secret-store.key.dpapi"))
}

#[cfg(any(test, all(feature = "os-keyring", target_os = "windows")))]
fn read_recovery_mirror(path: &std::path::Path, unprotect: MirrorTransform<'_>) -> Option<String> {
    let contents = std::fs::read(path).ok()?;
    let blob = contents.strip_prefix(RECOVERY_MIRROR_MAGIC)?;
    let material = unprotect(blob).ok()?;
    String::from_utf8(material).ok()
}

#[cfg(any(test, all(feature = "os-keyring", target_os = "windows")))]
fn recovery_mirror_needs_refresh(path: &std::path::Path, live_material: &str, unprotect: MirrorTransform<'_>) -> bool {
    match read_recovery_mirror(path, unprotect) {
        Some(material) => material.trim() != live_material,
        None => true,
    }
}

#[cfg(any(test, all(feature = "os-keyring", target_os = "windows")))]
fn write_recovery_mirror(path: &std::path::Path, material: &str, protect: MirrorTransform<'_>) -> Result<(), String> {
    let blob = protect(material.as_bytes())?;
    let mut contents = Vec::with_capacity(RECOVERY_MIRROR_MAGIC.len() + blob.len());
    contents.extend_from_slice(RECOVERY_MIRROR_MAGIC);
    contents.extend_from_slice(&blob);
    let parent = path.parent().ok_or_else(|| "KEY_FILE_UNAVAILABLE".to_string())?;
    std::fs::create_dir_all(parent).map_err(|_| "KEY_FILE_UNAVAILABLE".to_string())?;
    let temp = path.with_extension("dpapi.tmp");
    std::fs::write(&temp, &contents).map_err(|_| "KEY_FILE_UNAVAILABLE".to_string())?;
    // Windows rename refuses to replace an existing file; the mirror is only
    // rewritten with the canonical live key, so drop-and-rename loses nothing.
    if std::fs::rename(&temp, path).is_err() {
        let _ = std::fs::remove_file(path);
        std::fs::rename(&temp, path).map_err(|_| "KEY_FILE_UNAVAILABLE".to_string())?;
    }
    Ok(())
}

#[cfg(all(feature = "os-keyring", target_os = "windows"))]
fn dpapi_protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};

    let input = CRYPT_INTEGER_BLOB { cbData: plaintext.len() as u32, pbData: plaintext.as_ptr() as *mut u8 };
    // Optional entropy binds the blob to the DBX service name so unrelated
    // DPAPI blobs cannot be substituted for the mirror content.
    let entropy: Vec<u16> = KEYRING_SERVICE.encode_utf16().collect();
    let entropy_blob = CRYPT_INTEGER_BLOB { cbData: (entropy.len() * 2) as u32, pbData: entropy.as_ptr() as *mut u8 };
    let mut output = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        CryptProtectData(
            &input,
            windows_sys::w!("DBX secret-store key"),
            &entropy_blob,
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return Err("DPAPI protect failed".to_string());
    }
    take_crypt_blob(output)
}

#[cfg(all(feature = "os-keyring", target_os = "windows"))]
fn dpapi_unprotect(blob: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB { cbData: blob.len() as u32, pbData: blob.as_ptr() as *mut u8 };
    let entropy: Vec<u16> = KEYRING_SERVICE.encode_utf16().collect();
    let entropy_blob = CRYPT_INTEGER_BLOB { cbData: (entropy.len() * 2) as u32, pbData: entropy.as_ptr() as *mut u8 };
    let mut output = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            &entropy_blob,
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return Err("DPAPI unprotect failed".to_string());
    }
    take_crypt_blob(output)
}

/// Copies a CryptProtectData output blob out of its LocalAlloc buffer and
/// frees the allocation, so callers never own raw DPAPI memory.
#[cfg(all(feature = "os-keyring", target_os = "windows"))]
fn take_crypt_blob(blob: windows_sys::Win32::Security::Cryptography::CRYPT_INTEGER_BLOB) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;

    if blob.pbData.is_null() {
        return Ok(Vec::new());
    }
    let bytes = unsafe { std::slice::from_raw_parts(blob.pbData, blob.cbData as usize) }.to_vec();
    unsafe {
        LocalFree(blob.pbData as _);
    }
    Ok(bytes)
}

#[cfg(all(feature = "os-keyring", target_os = "linux"))]
fn platform_keyring_codec(allow_create: bool) -> Result<Option<SecretCodec>, String> {
    run_secret_service_operation(move || secret_service_keyring_codec(allow_create))
}

#[cfg(any(test, all(feature = "os-keyring", target_os = "linux")))]
fn run_secret_service_operation<F>(operation: F) -> Result<Option<SecretCodec>, String>
where
    F: FnOnce() -> Result<Option<SecretCodec>, String> + Send + 'static,
{
    let worker = std::thread::Builder::new()
        .name("dbx-secret-service".to_string())
        .spawn(operation)
        .map_err(|_| "KEYRING_ACCESS_FAILED: secret service worker unavailable".to_string())?;
    worker.join().map_err(|_| "KEYRING_ACCESS_FAILED: secret service worker failed".to_string())?
}

#[cfg(any(test, all(feature = "os-keyring", target_os = "linux")))]
fn read_secret_service_item<I, U, R, E>(mut is_locked: I, mut unlock: U, mut read: R) -> Result<Vec<u8>, String>
where
    I: FnMut() -> Result<bool, E>,
    U: FnMut() -> Result<(), E>,
    R: FnMut() -> Result<Vec<u8>, E>,
    E: std::fmt::Display,
{
    let locked =
        is_locked().map_err(|error| format!("KEYRING_ACCESS_FAILED: secret lock status check failed: {error}"))?;
    if locked {
        // Unlock drives the provider's prompt flow (KWallet, GNOME Keyring,
        // and other Secret Service implementations). Never treat a denied or
        // failed prompt as a missing item: doing so could provision a
        // replacement key and strand existing ciphertext.
        unlock().map_err(|error| format!("KEYRING_ACCESS_FAILED: secret unlock failed: {error}"))?;
        let still_locked = is_locked()
            .map_err(|error| format!("KEYRING_ACCESS_FAILED: secret lock status check failed after unlock: {error}"))?;
        if still_locked {
            return Err("KEYRING_ACCESS_FAILED: secret remained locked after unlock".to_string());
        }
    }
    read().map_err(|error| format!("KEYRING_ACCESS_FAILED: secret read failed: {error}"))
}

#[cfg(all(feature = "os-keyring", target_os = "linux"))]
fn secret_service_keyring_codec(allow_create: bool) -> Result<Option<SecretCodec>, String> {
    use secret_service::{blocking::SecretService, EncryptionType, Error as SecretServiceError};
    use std::collections::HashMap;

    // A missing session bus (headless server/container) means the provider is
    // absent rather than broken; return None so callers fall back to the
    // managed .dbx/secret.key file exactly as before.
    let service = match SecretService::connect(EncryptionType::Dh) {
        Ok(service) => service,
        Err(error) if secret_service_provider_is_missing(&error.to_string()) => return Ok(None),
        Err(error) => return Err(format!("KEYRING_ACCESS_FAILED: secret service connection failed: {error}")),
    };

    let mut attributes = HashMap::new();
    attributes.insert("target", KEYRING_TARGET);
    attributes.insert("service", KEYRING_SERVICE);
    attributes.insert("username", KEYRING_USER);
    // SearchItems on the service is the Secret Service API's interoperable
    // lookup: it searches every collection. This also lets us recover an
    // existing DBX key when the default alias points at a stale collection.
    let search = service
        .search_items(attributes)
        .map_err(|error| format!("KEYRING_ACCESS_FAILED: secret search failed: {error}"))?;

    let item = search.unlocked.into_iter().next().or_else(|| search.locked.into_iter().next());
    if let Some(item) = item {
        let secret = read_secret_service_item(|| item.is_locked(), || item.unlock(), || item.get_secret())?;
        let material = String::from_utf8(secret).map_err(|_| "SECRET_KEY_INVALID".to_string())?;
        let codec = SecretCodec::from_key_material(material.trim()).map_err(|_| "SECRET_KEY_INVALID".to_string())?;
        return Ok(Some(codec));
    }

    // Older DBX/keyring entries may omit `target`. Preserve that compatibility
    // search, but only against a live default collection. Secret Service
    // implementations can return a stale object path for the `default` alias;
    // calling SearchItems on that path produces UnknownMethod even though the
    // provider itself is healthy. Confirming it appears in Collections keeps
    // that specific missing-collection case on the documented file fallback
    // path without swallowing access or API errors.
    let collection = match service.get_default_collection() {
        Ok(collection) => collection,
        Err(SecretServiceError::NoResult | SecretServiceError::Unavailable) => return Ok(None),
        Err(error) => return Err(format!("KEYRING_ACCESS_FAILED: default collection lookup failed: {error}")),
    };
    let default_path = collection.collection_path.as_str().to_string();
    let collections = service
        .get_all_collections()
        .map_err(|error| format!("KEYRING_ACCESS_FAILED: collection enumeration failed: {error}"))?;
    if !collection_path_is_registered(
        &default_path,
        collections.iter().map(|candidate| candidate.collection_path.as_str()),
    ) {
        return Ok(None);
    }

    let mut legacy = HashMap::new();
    legacy.insert("service", KEYRING_SERVICE);
    legacy.insert("username", KEYRING_USER);
    let found = collection
        .search_items(legacy)
        .map_err(|error| format!("KEYRING_ACCESS_FAILED: secret search failed: {error}"))?;
    let item = found.into_iter().next();
    match item {
        Some(item) => {
            let secret = read_secret_service_item(|| item.is_locked(), || item.unlock(), || item.get_secret())?;
            let material = String::from_utf8(secret).map_err(|_| "SECRET_KEY_INVALID".to_string())?;
            let codec =
                SecretCodec::from_key_material(material.trim()).map_err(|_| "SECRET_KEY_INVALID".to_string())?;
            Ok(Some(codec))
        }
        None if allow_create => {
            let mut key = [0u8; 32];
            OsRng.fill_bytes(&mut key);
            let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(key);
            let mut created = HashMap::new();
            created.insert("target", KEYRING_TARGET);
            created.insert("service", KEYRING_SERVICE);
            created.insert("username", KEYRING_USER);
            collection
                .create_item("DBX secret-store key", created, encoded.as_bytes(), true, "text/plain")
                .map_err(|error| format!("KEYRING_WRITE_FAILED: {error}"))?;
            Ok(Some(SecretCodec::new(key)))
        }
        None => Ok(None),
    }
}

#[cfg(all(feature = "os-keyring", target_os = "linux"))]
fn secret_service_provider_is_missing(error: &str) -> bool {
    error.contains("org.freedesktop.DBus.Error.ServiceUnknown")
        || error.contains("org.freedesktop.DBus.Error.NameHasNoOwner")
        || error.contains("no secret service provider or dbus session found")
}

#[cfg(any(test, all(feature = "os-keyring", target_os = "linux")))]
fn collection_path_is_registered<'a>(path: &str, collection_paths: impl IntoIterator<Item = &'a str>) -> bool {
    collection_paths.into_iter().any(|candidate| candidate == path)
}

#[cfg(not(feature = "os-keyring"))]
fn platform_keyring_codec(_allow_create: bool) -> Result<Option<SecretCodec>, String> {
    // Cross/server builds compile without the OS keyring backend; the managed
    // .dbx/secret.key file remains the key material source.
    Ok(None)
}

fn create_managed_key(path: &std::path::Path) -> Result<SecretCodec, String> {
    let parent = path.parent().ok_or_else(|| "KEY_FILE_UNAVAILABLE".to_string())?;
    std::fs::create_dir_all(parent).map_err(|_| "KEY_FILE_UNAVAILABLE".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| "KEY_FILE_UNAVAILABLE".to_string())?;
    }
    create_key_file(path, true)
}

fn secure_managed_key_permissions(path: &std::path::Path) -> Result<(), String> {
    if path.symlink_metadata().map_or(true, |metadata| metadata.file_type().is_symlink() || !metadata.is_file()) {
        return Err("KEY_FILE_UNAVAILABLE".to_string());
    }
    let parent = path.parent().ok_or_else(|| "KEY_FILE_UNAVAILABLE".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| "KEY_FILE_UNAVAILABLE".to_string())?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|_| "KEY_FILE_UNAVAILABLE".to_string())?;
    }
    Ok(())
}

fn create_key_file(path: &std::path::Path, managed: bool) -> Result<SecretCodec, String> {
    let mut key = [0u8; 32];
    OsRng.fill_bytes(&mut key);
    write_key_file(path, managed, SecretCodec::new(key))
}

fn write_key_file(path: &std::path::Path, managed: bool, codec: SecretCodec) -> Result<SecretCodec, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "KEY_FILE_UNAVAILABLE".to_string())?;
    }
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(codec.key);
    let write_result = {
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path).and_then(|mut file| {
                std::io::Write::write_all(&mut file, encoded.as_bytes())?;
                file.sync_all()
            })
        }
        #[cfg(not(unix))]
        {
            std::fs::OpenOptions::new().write(true).create_new(true).open(path).and_then(|mut file| {
                std::io::Write::write_all(&mut file, encoded.as_bytes())?;
                file.sync_all()
            })
        }
    };
    if write_result.is_ok() {
        return SecretCodec::read_key_file(path, managed);
    }
    match path.symlink_metadata() {
        Ok(metadata) if managed && metadata.file_type().is_symlink() => Err("KEY_FILE_UNAVAILABLE".to_string()),
        // The winner of the `create_new` race may still be mid-write, so read
        // through the same retry loop the managed key path uses.
        Ok(_) => read_key_file_with_retry(path, managed),
        Err(_) => Err("KEY_FILE_UNAVAILABLE".to_string()),
    }
}

pub fn managed_key_path(data_dir: &std::path::Path) -> std::path::PathBuf {
    data_dir.join(".dbx").join("secret.key")
}

impl SecretKeyPolicy {
    /// Cache validation must never read a key from an unrelated profile.
    pub(super) fn key_files(self, data_dir: &std::path::Path) -> Vec<std::path::PathBuf> {
        #[cfg(any(test, feature = "test-support"))]
        if self == Self::TestDataDir {
            return vec![managed_key_path(data_dir)];
        }
        if let Some(path) = std::env::var_os("DBX_SECRET_KEY_FILE") {
            return vec![path.into()];
        }
        if std::env::var_os("DBX_SECRET_KEY").is_some() {
            return Vec::new();
        }
        match self {
            Self::PlatformDefault => default_key_path().into_iter().collect(),
            Self::ExternalOnly => Vec::new(),
            _ => vec![managed_key_path(data_dir)],
        }
    }
}

/// Every file that can supply key material on its own, in resolution order.
/// Callers that cache a resolved codec can digest these paths to notice a key
/// file that was added, replaced, or removed afterwards.
pub fn key_file_candidates(data_dir: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut paths = Vec::new();
    if let Some(path) = std::env::var_os("DBX_SECRET_KEY_FILE") {
        paths.push(std::path::PathBuf::from(path));
    }
    if let Some(path) = default_key_path() {
        paths.push(path);
    }
    paths.push(managed_key_path(data_dir));
    paths
}

fn read_key_file_with_retry(path: &std::path::Path, reject_symlink: bool) -> Result<SecretCodec, String> {
    let mut last_error = "KEY_FILE_UNAVAILABLE".to_string();
    for attempt in 0..20 {
        match SecretCodec::read_key_file(path, reject_symlink) {
            Ok(codec) => return Ok(codec),
            Err(error) => {
                let retryable = attempt < 19 && error == "SECRET_KEY_INVALID" && path.metadata().is_ok();
                last_error = error;
                if !retryable {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
    }
    // Surface what the file actually said: callers tell a corrupt key
    // (SECRET_KEY_INVALID) apart from an unreadable one, and retrying must not
    // blur that distinction once the retries are exhausted.
    Err(last_error)
}

fn default_key_path() -> Option<std::path::PathBuf> {
    // Unit tests must never read or create the developer's real per-user key
    // file; their auto-provisioned fallback lives in the system temp dir.
    #[cfg(test)]
    {
        Some(std::env::temp_dir().join("dbx-test-secret.key"))
    }
    #[cfg(not(test))]
    {
        #[cfg(target_os = "macos")]
        if let Ok(home) = std::env::var("HOME") {
            return Some(std::path::PathBuf::from(home).join("Library/Application Support/dbx/secret.key"));
        }
        if let Ok(config) = std::env::var("XDG_CONFIG_HOME") {
            return Some(std::path::PathBuf::from(config).join("dbx/secret.key"));
        }
        std::env::var_os("APPDATA").map(std::path::PathBuf::from).map(|path| path.join("dbx/secret.key")).or_else(
            || std::env::var_os("HOME").map(std::path::PathBuf::from).map(|path| path.join(".config/dbx/secret.key")),
        )
    }
}

fn aad(namespace: &str, key: &str) -> String {
    format!("dbx-secret-v1\0{namespace}\0{key}")
}

#[cfg(test)]
mod tests {
    #[test]
    fn isolated_test_policy_never_reads_process_credentials() {
        let directory = tempfile::tempdir().unwrap();
        let resolved =
            super::SecretCodec::resolve_with_env(super::SecretKeyPolicy::TestDataDir, directory.path(), true, |_| {
                panic!("test storage must not inspect process credential overrides")
            })
            .unwrap();
        assert_eq!(resolved.source, super::SecretKeySource::ManagedDataDir);
        assert!(super::managed_key_path(directory.path()).is_file());
    }

    use super::{
        keyring_codec_with_recovery_mirror, managed_key_path, read_key_file_with_retry, read_recovery_mirror,
        read_secret_service_item, recovery_mirror_path, run_secret_service_operation, write_recovery_mirror,
        SecretCodec, SecretKeyPolicy, SecretKeySource, RECOVERY_MIRROR_MAGIC,
    };
    use base64::Engine as _;
    use std::sync::{Mutex, OnceLock};

    fn fake_protect(bytes: &[u8]) -> Result<Vec<u8>, String> {
        let mut out = Vec::with_capacity(bytes.len() + 1);
        out.push(0xAB);
        out.extend_from_slice(bytes);
        Ok(out)
    }

    fn fake_unprotect(bytes: &[u8]) -> Result<Vec<u8>, String> {
        match bytes.split_first() {
            Some((0xAB, rest)) => Ok(rest.to_vec()),
            _ => Err("fake unprotect failed".to_string()),
        }
    }

    fn mirror_material() -> String {
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7u8; 32])
    }

    #[test]
    fn recovery_mirror_roundtrips_the_live_keyring_key() {
        let dir = tempfile::tempdir().unwrap();
        let mirror = dir.path().join("secret-store.key.dpapi");
        let material = mirror_material();
        let codec = keyring_codec_with_recovery_mirror(
            Ok(Some(material.clone())),
            &|_| panic!("existing entry must not be rewritten"),
            Some(&mirror),
            &fake_protect,
            &fake_unprotect,
            true,
        )
        .unwrap()
        .expect("live key must resolve");
        assert_eq!(codec.key, [7u8; 32]);
        let contents = std::fs::read(&mirror).unwrap();
        assert!(contents.starts_with(RECOVERY_MIRROR_MAGIC));
        assert_eq!(read_recovery_mirror(&mirror, &fake_unprotect).as_deref(), Some(material.as_str()));
    }

    #[test]
    fn missing_credential_entry_recovers_from_the_mirror_without_writing() {
        let dir = tempfile::tempdir().unwrap();
        let mirror = dir.path().join("secret-store.key.dpapi");
        let material = mirror_material();
        let live = keyring_codec_with_recovery_mirror(
            Ok(Some(material)),
            &|_| panic!("existing entry must not be rewritten"),
            Some(&mirror),
            &fake_protect,
            &fake_unprotect,
            true,
        )
        .unwrap()
        .unwrap();

        // Simulate the credential entry being wiped by a system cleaner: a
        // read-only probe (allow_create = false) must still resolve the key
        // from the mirror without touching the credential store.
        let recovered = keyring_codec_with_recovery_mirror(
            Ok(None),
            &|_| panic!("read-only probes must not write"),
            Some(&mirror),
            &fake_protect,
            &fake_unprotect,
            false,
        )
        .unwrap()
        .expect("mirror must recover the key");
        assert_eq!(recovered.key, live.key);
    }

    #[test]
    fn mirror_recovery_restores_the_credential_entry_when_creation_is_allowed() {
        let dir = tempfile::tempdir().unwrap();
        let mirror = dir.path().join("secret-store.key.dpapi");
        let material = mirror_material();
        write_recovery_mirror(&mirror, &material, &fake_protect).unwrap();

        let restored: std::cell::RefCell<Vec<String>> = std::cell::RefCell::new(Vec::new());
        let codec = keyring_codec_with_recovery_mirror(
            Ok(None),
            &|value: &str| {
                restored.borrow_mut().push(value.to_string());
                Ok(())
            },
            Some(&mirror),
            &fake_protect,
            &fake_unprotect,
            true,
        )
        .unwrap()
        .unwrap();
        assert_eq!(codec.key, [7u8; 32]);
        assert_eq!(
            restored.borrow().as_slice(),
            [material.as_str()],
            "the mirrored material must be restored verbatim"
        );
    }

    #[test]
    fn credential_access_failures_never_fall_back_to_the_mirror() {
        let dir = tempfile::tempdir().unwrap();
        let mirror = dir.path().join("secret-store.key.dpapi");
        let material = mirror_material();
        write_recovery_mirror(&mirror, &material, &fake_protect).unwrap();

        let error = match keyring_codec_with_recovery_mirror(
            Err("KEYRING_ACCESS_FAILED: locked".to_string()),
            &|_| panic!("access failures must not write"),
            Some(&mirror),
            &fake_protect,
            &fake_unprotect,
            true,
        ) {
            Err(error) => error,
            // SecretCodec deliberately has no Debug impl (key material), so
            // assert on a match instead of unwrap_err.
            Ok(_) => panic!("access failures must propagate, not resolve"),
        };
        assert!(error.starts_with("KEYRING_ACCESS_FAILED"));
        // The mirror is untouched so a later launch can still recover.
        assert_eq!(read_recovery_mirror(&mirror, &fake_unprotect).as_deref(), Some(material.as_str()));
    }

    #[test]
    fn new_key_creation_replaces_a_corrupt_mirror() {
        let dir = tempfile::tempdir().unwrap();
        let mirror = dir.path().join("secret-store.key.dpapi");
        // A mirror whose blob cannot be unprotected is treated as absent.
        std::fs::write(&mirror, [RECOVERY_MIRROR_MAGIC, [0xFF, 0xFE].as_slice()].concat()).unwrap();

        let written: std::cell::RefCell<Option<String>> = std::cell::RefCell::new(None);
        let codec = keyring_codec_with_recovery_mirror(
            Ok(None),
            &|value: &str| {
                *written.borrow_mut() = Some(value.to_string());
                Ok(())
            },
            Some(&mirror),
            &fake_protect,
            &fake_unprotect,
            true,
        )
        .unwrap()
        .unwrap();
        let created = written.borrow().clone().expect("a fresh key must land in the credential store");
        assert_eq!(read_recovery_mirror(&mirror, &fake_unprotect).as_deref(), Some(created.as_str()));
        assert_ne!(created, mirror_material());
        assert!(codec.key != [7u8; 32]);
    }

    #[test]
    fn recovery_mirror_path_stays_in_the_test_sandbox() {
        let path = recovery_mirror_path().expect("test builds keep a sandboxed path");
        assert_eq!(path.parent(), Some(std::env::temp_dir().as_path()));
        assert_eq!(path.file_name().and_then(|name| name.to_str()), Some("secret-store.key.dpapi"));
    }

    fn env_lock() -> &'static Mutex<()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
    }

    #[cfg(all(feature = "os-keyring", target_os = "linux"))]
    fn restore_env(name: &str, value: Option<std::ffi::OsString>) {
        if let Some(value) = value {
            std::env::set_var(name, value);
        } else {
            std::env::remove_var(name);
        }
    }

    fn assert_secret_service_runtime_isolated() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("secret.key");
        let original = SecretCodec::new([7u8; 32]);
        let envelope = original.encrypt("connection", "password", "existing secret").unwrap();
        let resolved = SecretCodec::resolve_platform_default(Some(path.clone()), true, |_| {
            run_secret_service_operation(|| {
                let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
                runtime.block_on(async { Ok(Some(SecretCodec::new([7u8; 32]))) })
            })
        })
        .unwrap();
        assert_eq!(resolved.source, SecretKeySource::PlatformStore);
        assert_eq!(resolved.codec.decrypt("connection", "password", &envelope).unwrap(), "existing secret");
        assert!(!path.exists());
    }

    #[test]
    fn secret_service_worker_supports_synchronous_callers() {
        assert_secret_service_runtime_isolated();
    }

    #[tokio::test]
    async fn secret_service_worker_isolates_current_thread_runtime() {
        assert_secret_service_runtime_isolated();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn secret_service_worker_isolates_multi_thread_runtime() {
        assert_secret_service_runtime_isolated();
    }

    #[tokio::test]
    async fn secret_service_worker_preserves_missing_provider() {
        assert!(matches!(run_secret_service_operation(|| Ok(None)), Ok(None)));
    }

    #[tokio::test]
    async fn secret_service_worker_preserves_access_errors_without_creating_a_fallback() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("secret.key");
        let result = SecretCodec::resolve_platform_default(Some(path.clone()), true, |_| {
            run_secret_service_operation(|| Err("KEYRING_ACCESS_FAILED: locked collection".to_string()))
        });
        assert!(matches!(result, Err(error) if error == "KEYRING_ACCESS_FAILED: locked collection"));
        assert!(!path.exists());
    }

    #[test]
    fn denied_or_corrupt_platform_key_never_creates_a_fallback() {
        for allow_create in [false, true] {
            for provider_error in [
                "KEYRING_ACCESS_FAILED: permission denied",
                "KEYRING_ACCESS_FAILED: locked credential store",
                "SECRET_KEY_INVALID",
            ] {
                let directory = tempfile::tempdir().unwrap();
                let path = directory.path().join("secret.key");
                let expected = provider_error.to_string();
                let result = SecretCodec::resolve_platform_default(Some(path.clone()), allow_create, move |create| {
                    assert_eq!(create, allow_create);
                    Err(expected)
                });
                assert!(matches!(result, Err(error) if error == provider_error));
                assert!(!path.exists());
            }
        }
    }

    #[tokio::test]
    async fn secret_service_worker_panics_do_not_create_a_fallback() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("secret.key");
        let result = SecretCodec::resolve_platform_default(Some(path.clone()), true, |_| {
            run_secret_service_operation(|| panic!("secret service failed"))
        });
        assert!(matches!(result, Err(error) if error == "KEYRING_ACCESS_FAILED: secret service worker failed"));
        assert!(!path.exists());
    }

    #[test]
    fn locked_secret_service_item_is_unlocked_before_read() {
        use std::cell::{Cell, RefCell};

        let locked = Cell::new(true);
        let calls = RefCell::new(Vec::new());
        let secret = read_secret_service_item(
            || {
                calls.borrow_mut().push("is_locked");
                Ok::<_, &'static str>(locked.get())
            },
            || {
                calls.borrow_mut().push("unlock");
                locked.set(false);
                Ok::<_, &'static str>(())
            },
            || {
                calls.borrow_mut().push("read");
                Ok::<_, &'static str>(b"secret".to_vec())
            },
        )
        .unwrap();

        assert_eq!(secret, b"secret");
        assert_eq!(*calls.borrow(), ["is_locked", "unlock", "is_locked", "read"]);
    }

    #[test]
    fn unlocked_secret_service_item_is_read_without_an_unlock_prompt() {
        let unlock_called = std::cell::Cell::new(false);
        let secret = read_secret_service_item(
            || Ok::<_, &'static str>(false),
            || {
                unlock_called.set(true);
                Ok::<_, &'static str>(())
            },
            || Ok::<_, &'static str>(b"secret".to_vec()),
        )
        .unwrap();

        assert_eq!(secret, b"secret");
        assert!(!unlock_called.get());
    }

    #[test]
    fn secret_service_unlock_rejection_or_provider_failure_is_not_treated_as_missing() {
        for detail in ["prompt dismissed by user", "provider returned an error"] {
            let read_called = std::cell::Cell::new(false);
            let result = read_secret_service_item(
                || Ok::<_, &'static str>(true),
                || Err(detail),
                || {
                    read_called.set(true);
                    Ok::<_, &'static str>(Vec::new())
                },
            );

            assert_eq!(result.unwrap_err(), format!("KEYRING_ACCESS_FAILED: secret unlock failed: {detail}"));
            assert!(!read_called.get());
        }
    }

    #[test]
    fn secret_service_item_still_locked_after_unlock_is_an_access_error() {
        let read_called = std::cell::Cell::new(false);
        let result = read_secret_service_item(
            || Ok::<_, &'static str>(true),
            || Ok::<_, &'static str>(()),
            || {
                read_called.set(true);
                Ok::<_, &'static str>(Vec::new())
            },
        );

        assert_eq!(result.unwrap_err(), "KEYRING_ACCESS_FAILED: secret remained locked after unlock");
        assert!(!read_called.get());
    }

    #[cfg(all(feature = "os-keyring", target_os = "linux"))]
    #[test]
    fn linux_keyring_missing_bus_is_safe_for_sync_and_async_callers() {
        let _guard = env_lock().lock().unwrap();
        let directory = tempfile::tempdir().unwrap();
        let previous_bus = std::env::var_os("DBUS_SESSION_BUS_ADDRESS");
        std::env::set_var(
            "DBUS_SESSION_BUS_ADDRESS",
            format!("unix:path={}", directory.path().join("missing-bus").display()),
        );
        let mut results = vec![super::platform_keyring_codec(false)];
        for runtime in [
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap(),
            tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap(),
        ] {
            results.push(runtime.block_on(async { super::platform_keyring_codec(false) }));
        }
        restore_env("DBUS_SESSION_BUS_ADDRESS", previous_bus);
        for result in results {
            assert!(matches!(result, Ok(None)));
        }
    }

    #[test]
    fn roundtrip_binds_namespace_and_key() {
        let codec = SecretCodec::new([7u8; 32]);
        let envelope = codec.encrypt("connection-1", "password", "s3cret").unwrap();
        assert!(envelope.starts_with("dbxenc1."));
        assert_eq!(codec.decrypt("connection-1", "password", &envelope).unwrap(), "s3cret");
        assert!(codec.decrypt("connection-2", "password", &envelope).is_err());
        assert!(codec.decrypt("connection-1", "token", &envelope).is_err());
    }

    #[test]
    fn unicode_key_material_never_slices_inside_a_character() {
        // 64 bytes, with the second byte inside a three-byte character.
        let material = format!("{}a", "密".repeat(21));
        assert_eq!(material.len(), 64);
        let codec = SecretCodec::from_key_material(&material).unwrap();
        let encrypted = codec.encrypt("n", "k", "value").unwrap();
        assert_eq!(codec.decrypt("n", "k", &encrypted).unwrap(), "value");
    }

    #[test]
    fn tampering_is_rejected() {
        let codec = SecretCodec::new([3u8; 32]);
        let mut envelope = codec.encrypt("n", "k", "value").unwrap();
        envelope.push('x');
        assert!(codec.decrypt("n", "k", &envelope).is_err());
    }

    #[test]
    fn managed_key_is_created_idempotently_with_restricted_permissions() {
        let _guard = env_lock().lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let first = SecretCodec::resolve(SecretKeyPolicy::ManagedDataDir, dir.path(), true).unwrap();
        let second = SecretCodec::resolve(SecretKeyPolicy::ManagedDataDir, dir.path(), false).unwrap();
        assert_eq!(first.source, SecretKeySource::ManagedDataDir);
        assert_eq!(second.source, SecretKeySource::ManagedDataDir);
        let envelope = first.codec.encrypt("n", "k", "value").unwrap();
        assert_eq!(second.codec.decrypt("n", "k", &envelope).unwrap(), "value");
        assert!(managed_key_path(dir.path()).is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let key_dir = dir.path().join(".dbx");
            let key_path = managed_key_path(dir.path());
            assert_eq!(std::fs::metadata(&key_dir).unwrap().permissions().mode() & 0o777, 0o700);
            assert_eq!(std::fs::metadata(&key_path).unwrap().permissions().mode() & 0o777, 0o600);

            std::fs::set_permissions(&key_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o644)).unwrap();
            SecretCodec::resolve(SecretKeyPolicy::ManagedDataDir, dir.path(), false).unwrap();
            assert_eq!(std::fs::metadata(&key_dir).unwrap().permissions().mode() & 0o777, 0o755);
            assert_eq!(std::fs::metadata(&key_path).unwrap().permissions().mode() & 0o777, 0o644);
            SecretCodec::resolve(SecretKeyPolicy::ManagedDataDir, dir.path(), true).unwrap();
            assert_eq!(std::fs::metadata(&key_dir).unwrap().permissions().mode() & 0o777, 0o700);
            assert_eq!(std::fs::metadata(&key_path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn managed_key_creation_is_safe_for_concurrent_starters() {
        let _guard = env_lock().lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let paths = (0..8).map(|_| dir.path().to_path_buf()).collect::<Vec<_>>();
        let threads = paths
            .into_iter()
            .map(|path| {
                std::thread::spawn(move || SecretCodec::resolve(SecretKeyPolicy::ManagedDataDir, &path, true).unwrap())
            })
            .collect::<Vec<_>>();
        let resolutions = threads.into_iter().map(|thread| thread.join().unwrap()).collect::<Vec<_>>();
        let envelope = resolutions[0].codec.encrypt("n", "k", "value").unwrap();
        for resolution in resolutions {
            assert_eq!(resolution.codec.decrypt("n", "k", &envelope).unwrap(), "value");
        }
    }

    #[test]
    fn compatibility_key_still_being_written_by_a_concurrent_starter_is_retried() {
        // The shared compatibility path (`~/.config/dbx/secret.key`) is global, so
        // two starters can race: the `create_new` winner leaves an empty file on
        // disk for a moment. A reader that gives up immediately reports
        // SECRET_KEY_INVALID for a key that is fine a millisecond later.
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("secret.key");
        std::fs::write(&path, "").unwrap();
        let writer_path = path.clone();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(10));
            let material = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7u8; 32]);
            std::fs::write(&writer_path, material).unwrap();
        });

        // allow_create=false covers the read-only probe every write goes through;
        // allow_create=true covers the losing side of the create_new race.
        for allow_create in [false, true] {
            let resolved =
                SecretCodec::resolve_platform_default(Some(path.clone()), allow_create, |_| Ok(None)).unwrap();
            assert_eq!(resolved.source, SecretKeySource::ManagedDataDir);
            let expected = SecretCodec::new([7u8; 32]);
            let envelope = expected.encrypt("n", "k", "value").unwrap();
            assert_eq!(resolved.codec.decrypt("n", "k", &envelope).unwrap(), "value");
        }
        writer.join().unwrap();
    }

    #[test]
    fn exhausted_key_file_retries_keep_the_original_error_code() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("secret.key");
        std::fs::write(&path, "\n").unwrap();
        // A key file that stays corrupt must not be laundered into the generic
        // "unavailable" code: the migration preflight reports Invalid vs
        // Unavailable differently.
        assert!(matches!(read_key_file_with_retry(&path, false), Err(error) if error == "SECRET_KEY_INVALID"));
    }

    #[cfg(unix)]
    #[test]
    fn managed_key_symlink_is_rejected() {
        use std::os::unix::fs::symlink;
        let _guard = env_lock().lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real.key");
        std::fs::write(&real, base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([4u8; 32])).unwrap();
        let key_path = managed_key_path(dir.path());
        std::fs::create_dir_all(key_path.parent().unwrap()).unwrap();
        symlink(&real, &key_path).unwrap();
        assert!(matches!(
            SecretCodec::resolve(SecretKeyPolicy::ManagedDataDir, dir.path(), false),
            Err(error) if error == "KEY_FILE_UNAVAILABLE"
        ));
    }

    #[cfg(unix)]
    #[test]
    fn explicit_key_file_symlink_is_allowed() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real.key");
        let link = dir.path().join("external.key");
        std::fs::write(&real, base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([5u8; 32])).unwrap();
        symlink(&real, &link).unwrap();

        let resolved = SecretCodec::resolve_with_env(
            SecretKeyPolicy::ManagedDataDir,
            dir.path(),
            false,
            explicit_env(&[("DBX_SECRET_KEY_FILE", std::ffi::OsString::from(&link))]),
        )
        .unwrap();
        assert_eq!(resolved.source, SecretKeySource::ExplicitFile);
    }

    #[cfg(unix)]
    #[test]
    fn invalid_non_utf8_explicit_environment_key_does_not_fallback() {
        use std::os::unix::ffi::OsStringExt;
        let dir = tempfile::tempdir().unwrap();
        let invalid = std::ffi::OsString::from_vec(vec![0xff, 0xfe]);
        assert!(matches!(
            SecretCodec::resolve_with_env(
                SecretKeyPolicy::ManagedDataDir,
                dir.path(),
                true,
                explicit_env(&[("DBX_SECRET_KEY", invalid)])
            ),
            Err(error) if error == "SECRET_KEY_INVALID"
        ));
    }

    #[test]
    fn unavailable_platform_probe_does_not_create_a_fallback_key() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("secret.key");
        let result = SecretCodec::resolve_platform_default(Some(path.clone()), false, |allow_create| {
            assert!(!allow_create);
            Ok(None)
        });
        assert!(matches!(result, Err(error) if error == "KEY_PROVIDER_UNAVAILABLE"));
        assert!(!path.exists());
    }

    #[test]
    fn unavailable_platform_creation_uses_a_stable_fallback_key() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("secret.key");
        // The Linux provider reports both an absent session service and a
        // missing default collection as `Ok(None)`. Both cases are safe to
        // provision through the existing persistent compatibility path.
        let created = SecretCodec::resolve_platform_default(Some(path.clone()), true, |allow_create| {
            assert!(allow_create);
            Ok(None)
        })
        .unwrap();
        let envelope = created.codec.encrypt("connection", "password", "secret").unwrap();
        let original = std::fs::read(&path).unwrap();
        let reopened = SecretCodec::resolve_platform_default(Some(path.clone()), true, |_| {
            panic!("an existing compatibility key must take precedence over the platform provider")
        })
        .unwrap();
        assert_eq!(reopened.source, SecretKeySource::ManagedDataDir);
        assert_eq!(reopened.codec.decrypt("connection", "password", &envelope).unwrap(), "secret");
        assert_eq!(std::fs::read(path).unwrap(), original);
    }

    #[test]
    fn stale_default_collection_is_classified_by_registered_paths() {
        let default_path = "/org/freedesktop/secrets/collection/login";
        assert!(!super::collection_path_is_registered(default_path, ["/org/freedesktop/secrets/collection/other",]));
        assert!(super::collection_path_is_registered(default_path, [default_path]));
    }

    #[cfg(all(feature = "os-keyring", target_os = "linux"))]
    #[test]
    fn only_absent_secret_service_names_use_provider_fallback() {
        assert!(super::secret_service_provider_is_missing(
            "zbus error: org.freedesktop.DBus.Error.ServiceUnknown: no owner"
        ));
        assert!(super::secret_service_provider_is_missing(
            "zbus error: org.freedesktop.DBus.Error.NameHasNoOwner: no owner"
        ));
        assert!(!super::secret_service_provider_is_missing(
            "zbus error: org.freedesktop.DBus.Error.AccessDenied: permission denied"
        ));
        assert!(!super::secret_service_provider_is_missing(
            "zbus error: org.freedesktop.DBus.Error.UnknownMethod: object does not exist"
        ));
    }

    #[test]
    fn unavailable_platform_provider_does_not_replace_a_corrupt_fallback_key() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("secret.key");
        std::fs::write(&path, "\n").unwrap();
        for allow_create in [false, true] {
            let result = SecretCodec::resolve_platform_default(Some(path.clone()), allow_create, |_| Ok(None));
            assert!(matches!(result, Err(error) if error == "SECRET_KEY_INVALID"));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "\n");
        }
    }

    #[test]
    fn platform_default_falls_back_after_corrupt_compatibility_file() {
        let dir = tempfile::tempdir().unwrap();
        let compatibility_path = dir.path().join("secret.key");
        std::fs::write(&compatibility_path, "\n").unwrap();

        let resolution = SecretCodec::resolve_platform_default(Some(compatibility_path), false, |_| {
            Ok(Some(SecretCodec::new([9u8; 32])))
        })
        .unwrap();

        assert_eq!(resolution.source, SecretKeySource::PlatformStore);
        let envelope = resolution.codec.encrypt("n", "k", "value").unwrap();
        assert_eq!(resolution.codec.decrypt("n", "k", &envelope).unwrap(), "value");
    }

    #[test]
    fn explicit_sources_follow_precedence_without_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("external.key");
        let env_key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([2u8; 32]);
        let resolve = |allow_create: bool, entries: &[(&str, std::ffi::OsString)]| {
            let env = explicit_env(entries);
            SecretCodec::resolve_with_env(SecretKeyPolicy::ManagedDataDir, dir.path(), allow_create, env)
        };

        // Nothing explicit is configured, so the managed data-dir key is provisioned.
        resolve(true, &[]).unwrap();

        // A corrupt explicit file outranks a valid explicit key and must not fall back.
        std::fs::write(&file, "\n").unwrap();
        let both = [
            ("DBX_SECRET_KEY_FILE", std::ffi::OsString::from(&file)),
            ("DBX_SECRET_KEY", std::ffi::OsString::from(env_key.as_str())),
        ];
        assert!(matches!(resolve(false, &both), Err(error) if error == "SECRET_KEY_INVALID"));

        std::fs::write(&file, base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([1u8; 32])).unwrap();
        assert_eq!(resolve(false, &both).unwrap().source, SecretKeySource::ExplicitFile);

        let key_only = [("DBX_SECRET_KEY", std::ffi::OsString::from(env_key.as_str()))];
        assert_eq!(resolve(false, &key_only).unwrap().source, SecretKeySource::ExplicitEnv);
    }

    /// Environment lookup for [`SecretCodec::resolve_with_env`] that never
    /// touches the process environment, so these tests cannot change the key
    /// another test in the same binary resolves while they run.
    fn explicit_env<'a>(
        entries: &'a [(&'a str, std::ffi::OsString)],
    ) -> impl Fn(&str) -> Option<std::ffi::OsString> + 'a {
        move |name| entries.iter().find(|(key, _)| *key == name).map(|(_, value)| value.clone())
    }
}
