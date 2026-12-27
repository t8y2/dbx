// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

use std::{
    ffi::OsStr,
    fs, io,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

use tempfile::TempDir;

use crate::{Error, Result};

/// Keep both renames on the install volume. If the parent is protected, only
/// unpack in the system temporary directory and let the authorized move stage
/// the bundle beside the destination before touching the installed app.
pub(super) fn install(app: &Path, bytes: &[u8], authorize: impl FnOnce(String) -> Result<()>) -> Result<()> {
    if !app.is_absolute() || app.extension() != Some(OsStr::new("app")) || !app.join("Contents/MacOS").is_dir() {
        return Err(Error::FailedToDetermineExtractPath);
    }
    let parent = app.parent().ok_or(Error::FailedToDetermineExtractPath)?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".tauri-update-").permissions(fs::Permissions::from_mode(0o700));
    let (work, protected) = match builder.tempdir_in(parent) {
        Ok(dir) => (dir, false),
        Err(err) if err.kind() == io::ErrorKind::PermissionDenied => (builder.tempdir()?, true),
        Err(err) => return Err(err.into()),
    };
    let staged = unpack(work.path(), bytes)?;
    if !protected {
        let backup = work.path().join("previous");
        match fs::rename(app, &backup) {
            Ok(()) => return finish_install(work, &backup, &staged, app),
            Err(err) if err.kind() == io::ErrorKind::PermissionDenied => (),
            Err(err) => return Err(err.into()),
        }
    }

    let command = authorized_move(app, &staged)?;
    let escaped = command.replace('\\', "\\\\").replace('"', "\\\"");
    authorize(format!("do shell script \"{escaped}\" with administrator privileges"))
}

fn unpack(work: &Path, bytes: &[u8]) -> Result<PathBuf> {
    let payload = work.join("payload");
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes));
    archive.unpack(&payload)?;
    // tar may stop at the zero blocks before the gzip checksum is read.
    io::copy(&mut archive.into_inner(), &mut io::sink())?;
    // The installed .app may have been renamed by the user.
    let mut entries = fs::read_dir(payload)?;
    let entry = entries.next().ok_or(Error::InvalidUpdaterFormat)??;
    let path = entry.path();
    if entries.next().is_some()
        || !entry.file_type()?.is_dir()
        || path.extension() != Some(OsStr::new("app"))
        || !path.join("Contents").symlink_metadata()?.is_dir()
        || !path.join("Contents/MacOS").symlink_metadata()?.is_dir()
    {
        return Err(Error::InvalidUpdaterFormat);
    }
    for file in fs::read_dir(path.join("Contents/MacOS"))? {
        let metadata = file?.metadata()?;
        if metadata.is_file() && metadata.len() > 0 && metadata.permissions().mode() & 0o111 != 0 {
            return Ok(path);
        }
    }
    Err(Error::InvalidUpdaterFormat)
}

fn finish_install(work: TempDir, backup: &Path, staged: &Path, app: &Path) -> Result<()> {
    if let Err(install_error) = fs::rename(staged, app) {
        if let Err(restore_error) = fs::rename(backup, app) {
            // Never drop the last copy of the old app.
            let _ = work.keep();
            return Err(io::Error::new(
                install_error.kind(),
                format!("{install_error}; could not restore {}: {restore_error}", backup.display()),
            )
            .into());
        }
        return Err(install_error.into());
    }
    Ok(())
}

fn authorized_move(app: &Path, staged: &Path) -> Result<String> {
    fn quote(path: &Path) -> Result<String> {
        let s = path.to_str().ok_or(Error::FailedToDetermineExtractPath)?;
        Ok(format!("'{}'", s.replace('\'', "'\\''")))
    }
    // mv can cross filesystems by copying. Finish that copy in a private
    // directory before moving the old app. Keep the backup if rollback fails.
    Ok(format!(
        r#"set -e
app={app}
work=$(/usr/bin/mktemp -d "${{app%/*}}/.tauri-update-XXXXXXXX")
if ! /bin/mv {staged} "$work/new" || ! /bin/mv "$app" "$work/previous"; then
    /bin/rm -rf "$work/new"
    /bin/rmdir "$work"
    exit 1
fi
[ ! -e "$app" ] && [ ! -L "$app" ] || exit 1
if ! /bin/mv "$work/new" "$app"; then
    [ ! -e "$app" ] && [ ! -L "$app" ] || exit 1
    /bin/mv "$work/previous" "$app"
    /bin/rm -rf "$work"
    exit 1
fi
/bin/rm -rf "$work""#,
        app = quote(app)?,
        staged = quote(staged)?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn package(mode: u32) -> Vec<u8> {
        let writer = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut tar = tar::Builder::new(writer);
        let mut header = tar::Header::new_gnu();
        header.set_mode(mode);
        header.set_size(3);
        header.set_cksum();
        tar.append_data(&mut header, "DBX.app/Contents/MacOS/DBX", &b"new"[..]).unwrap();
        tar.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    fn stages_beside_a_renamed_app_and_only_replaces_it_after_unpacking() {
        let dir = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
        let app = dir.path().join("DBX Beta.app");
        fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        let executable = app.join("Contents/MacOS/DBX");
        fs::write(&executable, b"old").unwrap();
        let unexpected_auth = |_| panic!("writable parent should not need authorization");
        let valid = package(0o755);
        for bad in [&package(0o644)[..], &valid[..valid.len() - 8]] {
            assert!(install(&app, bad, unexpected_auth).is_err());
            assert_eq!(fs::read(&executable).unwrap(), b"old");
        }
        install(&app, &valid, unexpected_auth).unwrap();
        assert_eq!(fs::read(&executable).unwrap(), b"new");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_failed_move_restores_the_app_or_keeps_the_backup() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("DBX.app");
        for blocked in [false, true] {
            let work = tempfile::tempdir_in(dir.path()).unwrap();
            let backup = work.path().join("previous");
            fs::create_dir(&backup).unwrap();
            fs::write(backup.join("version"), b"old").unwrap();
            if blocked {
                fs::write(app.join("version"), b"other").unwrap();
            }
            let missing = work.path().join("missing");
            assert!(finish_install(work, &backup, &missing, &app).is_err());
            assert_eq!(fs::read(app.join("version")).unwrap(), if blocked { &b"other"[..] } else { b"old" });
            assert_eq!(backup.exists(), blocked);
        }
    }

    #[test]
    fn authorized_move_stages_before_replacing_and_quotes_paths() {
        let dir = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
        let app = dir.path().join("DBX's \"test\" $app.app");
        fs::create_dir(&app).unwrap();
        fs::write(app.join("version"), b"old").unwrap();
        let temp = tempfile::tempdir().unwrap();
        let staged = temp.path().join("DBX's new.app");
        let script = authorized_move(&app, &staged).unwrap();
        let run = || std::process::Command::new("/bin/sh").args(["-c", &script]).output().unwrap().status.success();
        assert!(!run());
        assert_eq!(fs::read(app.join("version")).unwrap(), b"old");
        fs::create_dir(&staged).unwrap();
        fs::write(staged.join("version"), b"new").unwrap();
        assert!(run());
        assert_eq!(fs::read(app.join("version")).unwrap(), b"new");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
