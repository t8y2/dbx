//! The install lock covers preparation, publication and recovery. Before the
//! first replacement, journal.json records [executable, marker] as pairs of
//! (optional previous digest, staged digest). Older journals use the same shape.
//! Renaming it to verifying.json arms rollback before publishing either
//! file. Only retiring the pending directory commits the pair.
//! On restart, restore an uncommitted verifying pair even if the staged
//! probe passed. A different manual replacement must never be overwritten.
//! Startup checks hashes only. A user action may also probe a replacement.

use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};

pub(super) const EXE: &str = "dbx-mcp.exe";
pub(super) const MARKER: &str = ".dbx-mcp-version";
const PENDING: &str = ".dbx-mcp-pending";
const VERIFYING: &str = "verifying.json";
const LOCK: &str = ".dbx-mcp-install.lock";

pub(crate) struct Lock {
    file: Option<File>,
    path: PathBuf,
}

impl Drop for Lock {
    fn drop(&mut self) {
        drop(self.file.take());
        // Other Windows installers open without delete sharing.
        let _ = fs::remove_file(&self.path);
    }
}

fn check_path(path: &Path, directory: bool) -> Result<bool, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.to_string()),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err("Unexpected reparse point in MCP installation".into());
        }
    }
    if (directory && !metadata.is_dir()) || (!directory && !metadata.is_file()) {
        return Err("Unexpected path in MCP installation".into());
    }
    Ok(true)
}

// Check the application-owned subtree. A redirected user profile itself is allowed.
pub(super) fn validate_directory(bin: &Path) -> Result<(), String> {
    if let Some(parent) = bin.parent().filter(|p| p.file_name().is_some_and(|name| name == ".dbx")) {
        check_path(parent, true)?;
    }
    check_path(bin, true)?;
    Ok(())
}

pub(crate) fn acquire(bin: &Path) -> Result<Lock, String> {
    acquire_for_action(bin, &|_| None)
}

// Only a user-initiated operation may run a replacement binary. Startup
// recovery and immediate rollback never launch unverified files.
pub(crate) fn acquire_for_action(bin: &Path, probe: &dyn Fn(&Path) -> Option<String>) -> Result<Lock, String> {
    validate_directory(bin)?;
    let path = bin.join(LOCK);
    check_path(&path, false)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0).custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options
        .open(&path)
        .map_err(|e| format!("Cannot lock MCP installation. Check permissions or close other installers: {e}"))?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if file.metadata().map_err(|e| e.to_string())?.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            != 0
        {
            return Err("Refusing a redirected MCP lock".into());
        }
    }
    #[cfg(not(windows))]
    fs2::FileExt::try_lock_exclusive(&file).map_err(|e| e.to_string())?;
    let lock = Lock { file: Some(file), path };
    recover(bin, Recovery::Interrupted(probe))
        .map_err(|e| format!("MCP recovery failed; preserve {PENDING} for repair: {e}"))?;
    check_path(&bin.join(EXE), false)?;
    check_path(&bin.join(MARKER), false)?;
    Ok(lock)
}

fn fingerprint(path: &Path) -> Result<Option<String>, String> {
    if !check_path(path, false)? {
        return Ok(None);
    }
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).map_err(|e| e.to_string())?;
    Ok(Some(format!("{:x}", hash.finalize())))
}

fn retire(bin: &Path) -> std::io::Result<()> {
    let trash = tempfile::tempdir_in(bin)?;
    fs::rename(bin.join(PENDING), trash.path().join("done"))
}

enum Recovery<'a> {
    Interrupted(&'a dyn Fn(&Path) -> Option<String>),
    Rollback,
}

// The journal becomes visible before the first rename. Both backups survive
// until commit. Recovery can be repeated after interruption, and refuses to
// overwrite a subsequent manual installation.
fn recover(bin: &Path, recovery: Recovery<'_>) -> Result<(), String> {
    let pending = bin.join(PENDING);
    if !check_path(&pending, true)? {
        return Ok(());
    }
    let verifying = pending.join(VERIFYING);
    let needs_rollback = check_path(&verifying, false)?;
    let journal = if needs_rollback { verifying } else { pending.join("journal.json") };
    if !check_path(&journal, false)? {
        return Err("Missing journal".into());
    }
    let saved: [(Option<String>, String); 2] =
        serde_json::from_reader(File::open(journal).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let current = [fingerprint(&bin.join(EXE))?, fingerprint(&bin.join(MARKER))?];
    // A manual install may publish the exact staged release (PowerShell LF,
    // CMD CRLF). Both hashes were recorded after a successful staged probe.
    // Never use this shortcut for a failed final probe in the active transaction.
    let exact_pair = current.iter().zip(&saved).all(|(now, (_, staged))| now.as_ref() == Some(staged));
    if let Recovery::Interrupted(probe) = recovery {
        // A failed final probe leaves the staged pair in place if rollback
        // also fails. Only a subsequent replacement can supersede that state.
        let may_be_manual = !needs_rollback || !exact_pair || both_files_replaced(bin, &pending)?;
        if may_be_manual && current.iter().zip(&saved).all(|(now, (before, _))| now.is_some() && now != before) {
            let marker = fs::read_to_string(bin.join(MARKER)).map_err(|e| e.to_string())?;
            let version = marker.trim_end_matches(['\r', '\n']);
            let matches_staged = current[0].as_ref() == Some(&saved[0].1)
                && format!("{:x}", Sha256::digest(format!("{version}\n"))) == saved[1].1;
            if super::release::version(version).is_ok()
                && (matches_staged || probe(&bin.join(EXE)).as_deref() == Some(version))
            {
                let archive = bin.join(format!(".dbx-mcp-recovery.{}", uuid::Uuid::new_v4().simple()));
                return fs::rename(pending, archive).map_err(|e| format!("Archive superseded MCP recovery files: {e}"));
            }
        }
    }
    let mut restore = Vec::new();
    for ((name, (before, after)), current) in [EXE, MARKER].into_iter().zip(saved).zip(current) {
        if current == before {
            continue;
        }
        if current.as_ref() != Some(&after) || fingerprint(&pending.join(name))? != before {
            return Err(format!("{name} changed outside the installer or backup is damaged"));
        }
        restore.push((name, before.is_some()));
    }
    for (name, existed) in restore {
        let dest = bin.join(name);
        if existed {
            let temp = tempfile::tempdir_in(bin).map_err(|e| e.to_string())?;
            let restored = temp.path().join(name);
            fs::copy(pending.join(name), &restored).map_err(|e| e.to_string())?;
            sync_file(&restored)?;
            fs::rename(restored, dest).map_err(|e| e.to_string())?;
        } else {
            fs::remove_file(dest).map_err(|e| e.to_string())?;
        }
    }
    retire(bin).map_err(|e| e.to_string())
}

// PowerShell may publish byte-identical files. The links keep the staged
// file identities alive until retirement, without copying the executable.
// On volumes without hard links, an exact pair still requires rollback.
fn both_files_replaced(bin: &Path, pending: &Path) -> Result<bool, String> {
    for name in [EXE, MARKER] {
        let original = pending.join(format!("staged-{name}"));
        if !check_path(&original, false)?
            || same_file::is_same_file(original, bin.join(name)).map_err(|e| e.to_string())?
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn sync_file(path: &Path) -> Result<(), String> {
    OpenOptions::new()
        .write(true)
        .open(path)
        .and_then(|f| f.sync_all())
        .map_err(|e| format!("Sync MCP installation files: {e}"))
}

pub(super) fn reconcile_marker(bin: &Path, version: &str) -> Result<(), String> {
    let marker = bin.join(MARKER);
    if fs::read_to_string(&marker).is_ok_and(|s| s.trim_end_matches(['\r', '\n']) == version) {
        return Ok(());
    }
    let repair = || -> std::io::Result<()> {
        use std::io::Write;
        let mut temp = tempfile::NamedTempFile::new_in(bin)?;
        writeln!(temp, "{version}")?;
        temp.as_file().sync_all()?;
        temp.persist(marker)?;
        Ok(())
    };
    repair().map_err(|e| format!("Repair MCP version marker for {version}: {e}"))
}

fn prepare(bin: &Path, stage: &Path) -> Result<(), String> {
    let backup = stage.join("backup");
    fs::create_dir(&backup).map_err(|e| e.to_string())?;
    let mut saved = Vec::new();
    for name in [EXE, MARKER] {
        let dest = bin.join(name);
        let old = fingerprint(&dest)?;
        if old.is_some() {
            fs::copy(&dest, backup.join(name)).map_err(|e| format!("Backup {name}: {e}"))?;
            sync_file(&backup.join(name))?;
        }
        sync_file(&stage.join(name))?;
        let _ = fs::hard_link(stage.join(name), backup.join(format!("staged-{name}")));
        saved.push((old, fingerprint(&stage.join(name))?.ok_or("Missing staged file")?));
    }
    let file = File::create(backup.join("journal.json")).map_err(|e| e.to_string())?;
    serde_json::to_writer(&file, &saved).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    fs::rename(backup, bin.join(PENDING)).map_err(|e| e.to_string())
}

fn publish_pair(bin: &Path, stage: &Path) -> Result<(), String> {
    // Arm recovery before either rename can make the staged files visible.
    let pending = bin.join(PENDING);
    fs::rename(pending.join("journal.json"), pending.join(VERIFYING))
        .map_err(|e| format!("Record final verification: {e}"))?;
    for name in [EXE, MARKER] {
        fs::rename(stage.join(name), bin.join(name))
            .map_err(|e| format!("Replace {name}: {e}. Close MCP clients and check write permissions."))?;
    }
    Ok(())
}

pub(super) fn publish(bin: &Path, stage: &Path, verify: impl Fn(&Path) -> Result<(), String>) -> Result<(), String> {
    verify(&stage.join(EXE))?;
    prepare(bin, stage)?;
    let commit = || {
        publish_pair(bin, stage)?;
        verify(&bin.join(EXE))?;
        retire(bin).map_err(|e| format!("Finalize installation: {e}"))
    };
    commit().map_err(|e| match recover(bin, Recovery::Rollback) {
        Ok(()) => format!("{e} Previous installation state restored."),
        Err(rollback) => {
            format!("{e} Rollback failed: {rollback}. Keep {PENDING} and retry after closing MCP clients.")
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_final_probe_retries_rollback_after_backup_becomes_available() {
        for manual in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let bin = dir.path();
            let stage = tempfile::tempdir_in(bin).unwrap();
            for (path, version) in [(bin, "1.0.0"), (stage.path(), "1.0.1")] {
                fs::write(path.join(EXE), version).unwrap();
                fs::write(path.join(MARKER), format!("{version}\n")).unwrap();
            }
            let backup = bin.join(PENDING).join(EXE);
            let unavailable = bin.join("unavailable");
            let error = publish(bin, stage.path(), |path| {
                if path == bin.join(EXE) {
                    fs::rename(&backup, &unavailable).unwrap();
                    return Err("final probe failed".into());
                }
                Ok(())
            })
            .unwrap_err();
            assert!(error.contains("Rollback failed"), "{error}");
            assert!(super::super::recover_if_needed(bin).is_err());
            fs::rename(unavailable, backup).unwrap();
            if manual {
                fs::write(bin.join(EXE), "1.0.2").unwrap();
                fs::write(bin.join(MARKER), "1.0.2\r\n").unwrap();
                assert!(super::super::recover_if_needed(bin).is_err());
                drop(acquire_for_action(bin, &|path| fs::read_to_string(path).ok()).unwrap());
            }
            super::super::recover_if_needed(bin).unwrap();
            let expected = if manual { "1.0.2" } else { "1.0.0" };
            assert_eq!(fs::read_to_string(bin.join(EXE)).unwrap(), expected);
            assert_eq!(fs::read_to_string(bin.join(MARKER)).unwrap().trim(), expected);
            assert!(!bin.join(PENDING).exists());
        }
    }

    #[test]
    fn interrupted_after_publication_before_final_probe_restores_previous_state() {
        for previous_version in [None, Some("1.0.0")] {
            let directory = tempfile::tempdir().unwrap();
            let bin = directory.path();
            let stage = tempfile::tempdir_in(bin).unwrap();
            if let Some(version) = previous_version {
                fs::write(bin.join(EXE), version).unwrap();
                fs::write(bin.join(MARKER), format!("{version}\n")).unwrap();
            }
            fs::write(stage.path().join(EXE), "1.0.1").unwrap();
            fs::write(stage.path().join(MARKER), "1.0.1\n").unwrap();

            prepare(bin, stage.path()).unwrap();
            publish_pair(bin, stage.path()).unwrap();
            super::super::recover_if_needed(bin).unwrap();

            if let Some(version) = previous_version {
                assert_eq!(fs::read_to_string(bin.join(EXE)).unwrap(), version);
                assert_eq!(fs::read_to_string(bin.join(MARKER)).unwrap(), format!("{version}\n"));
            } else {
                assert!(!bin.join(EXE).exists());
                assert!(!bin.join(MARKER).exists());
            }
            assert!(!bin.join(PENDING).exists());
        }
    }

    #[test]
    fn same_release_manual_replacement_supersedes_failed_verification() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path();
        let stage = tempfile::tempdir_in(bin).unwrap();
        fs::write(stage.path().join(EXE), "1.0.1").unwrap();
        fs::write(stage.path().join(MARKER), "1.0.1\n").unwrap();
        prepare(bin, stage.path()).unwrap();
        publish_pair(bin, stage.path()).unwrap();
        let pending = bin.join(PENDING);
        assert!(!both_files_replaced(bin, &pending).unwrap());
        for name in [EXE, MARKER] {
            fs::copy(bin.join(name), stage.path().join(name)).unwrap();
            fs::rename(stage.path().join(name), bin.join(name)).unwrap();
        }
        super::super::recover_if_needed(bin).unwrap();
        assert_eq!(fs::read(bin.join(EXE)).unwrap(), b"1.0.1");
        assert_eq!(fs::read(bin.join(MARKER)).unwrap(), b"1.0.1\n");
        assert!(!pending.exists());
    }

    #[cfg(windows)]
    #[test]
    fn failed_first_install_recovers_after_windows_releases_executable() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path();
        let stage = tempfile::tempdir_in(bin).unwrap();
        fs::write(stage.path().join(EXE), "1.0.1").unwrap();
        fs::write(stage.path().join(MARKER), "1.0.1\n").unwrap();
        let holder = std::cell::RefCell::new(None);
        let error = publish(bin, stage.path(), |path| {
            if path == bin.join(EXE) {
                holder.replace(Some(OpenOptions::new().read(true).share_mode(1).open(path).unwrap()));
                return Err("final probe failed".into());
            }
            Ok(())
        })
        .unwrap_err();
        assert!(error.contains("Rollback failed"), "{error}");
        drop(holder);
        super::super::recover_if_needed(bin).unwrap();
        for name in [EXE, MARKER, PENDING] {
            assert!(!bin.join(name).exists());
        }
    }

    #[test]
    fn same_release_manual_repair_survives_startup_with_cmd_and_powershell_markers() {
        for old in [None, Some("0.4.9")] {
            for marker in ["0.4.10\n", "0.4.10\r\n"] {
                let dir = tempfile::tempdir().unwrap();
                let bin = dir.path();
                if let Some(old) = old {
                    fs::write(bin.join(EXE), old).unwrap();
                    fs::write(bin.join(MARKER), old).unwrap();
                }
                let stage = tempfile::tempdir_in(bin).unwrap();
                fs::write(stage.path().join(EXE), "0.4.10").unwrap();
                fs::write(stage.path().join(MARKER), "0.4.10\n").unwrap();
                prepare(bin, stage.path()).unwrap();
                // The desktop exited before publishing, then a script installed the same release.
                fs::write(bin.join(EXE), "0.4.10").unwrap();
                fs::write(bin.join(MARKER), marker).unwrap();
                super::super::recover_if_needed(bin).unwrap();
                assert_eq!(fs::read(bin.join(EXE)).unwrap(), b"0.4.10");
                assert_eq!(fs::read_to_string(bin.join(MARKER)).unwrap(), marker);
                assert!(!bin.join(PENDING).exists());
                assert!(acquire(bin).is_ok());
            }
        }
    }

    #[test]
    fn verified_cmd_upgrade_supersedes_an_interrupted_native_transaction() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path();
        let stage = tempfile::tempdir_in(bin).unwrap();
        for name in [EXE, MARKER] {
            fs::write(bin.join(name), "0.4.9").unwrap();
            fs::write(stage.path().join(name), "0.4.10").unwrap();
        }
        prepare(bin, stage.path()).unwrap();
        fs::rename(stage.path().join(EXE), bin.join(EXE)).unwrap();
        fs::write(bin.join(EXE), "0.4.11").unwrap();
        fs::write(bin.join(MARKER), "0.4.12\r\n").unwrap();
        let probe = |path: &Path| fs::read_to_string(path).ok();
        assert!(acquire_for_action(bin, &probe).is_err());
        fs::write(bin.join(MARKER), "0.4.11\r\n").unwrap();
        assert!(acquire(bin).is_err());
        drop(acquire_for_action(bin, &probe).unwrap());
        assert!(acquire(bin).is_ok());
        assert_eq!(fs::read(bin.join(EXE)).unwrap(), b"0.4.11");
        assert_eq!(fs::read(bin.join(MARKER)).unwrap(), b"0.4.11\r\n");
        assert!(!bin.join(PENDING).exists());
        let archive = fs::read_dir(bin)
            .unwrap()
            .flatten()
            .find(|e| e.file_name().to_string_lossy().starts_with(".dbx-mcp-recovery."))
            .unwrap()
            .path();
        assert_eq!(fs::read(archive.join(EXE)).unwrap(), b"0.4.9");
        assert!(archive.join("journal.json").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_redirected_paths_before_touching_the_target() {
        let dir = tempfile::tempdir().unwrap();
        let other = dir.path().join("other");
        fs::write(&other, "untouched").unwrap();
        for name in [LOCK, EXE, MARKER, PENDING] {
            let path = dir.path().join(name);
            std::os::unix::fs::symlink(&other, &path).unwrap();
            assert!(acquire(dir.path()).is_err());
            fs::remove_file(path).unwrap();
            assert_eq!(fs::read(&other).unwrap(), b"untouched");
        }
    }

    #[test]
    fn interrupted_between_renames_recovers_without_overwriting_manual_updates() {
        for modified in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let bin = root.path();
            let stage = tempfile::tempdir_in(bin).unwrap();
            for name in [EXE, MARKER] {
                fs::write(bin.join(name), "old").unwrap();
                fs::write(stage.path().join(name), "new").unwrap();
            }
            prepare(bin, stage.path()).unwrap();
            fs::rename(stage.path().join(EXE), bin.join(EXE)).unwrap();
            if modified {
                fs::write(bin.join(EXE), "external").unwrap();
                assert!(super::super::recover_if_needed(bin).is_err());
                assert_eq!(fs::read(bin.join(EXE)).unwrap(), b"external");
            } else {
                super::super::recover_if_needed(bin).unwrap();
                assert_eq!(fs::read(bin.join(EXE)).unwrap(), b"old");
                assert!(!bin.join(PENDING).exists());
            }
            assert_eq!(fs::read(bin.join(MARKER)).unwrap(), b"old");
        }
    }
}
