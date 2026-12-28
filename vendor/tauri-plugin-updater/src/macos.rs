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
    // A helper executable alone does not make a launchable application.
    let info_path = path.join("Contents/Info.plist");
    if !info_path.symlink_metadata()?.is_file() {
        return Err(Error::InvalidUpdaterFormat);
    }
    let info = plist::Value::from_file(info_path).map_err(|_| Error::InvalidUpdaterFormat)?;
    let executable = info
        .as_dictionary()
        .and_then(|dict| dict.get("CFBundleExecutable"))
        .and_then(plist::Value::as_string)
        .filter(|name| !name.trim().is_empty() && Path::new(name).file_name() == Some(OsStr::new(name)))
        .ok_or(Error::InvalidUpdaterFormat)?;
    let metadata = path.join("Contents/MacOS").join(executable).symlink_metadata()?;
    // tar extracts as the updating user. Group/other execute bits do not
    // grant that owner permission to launch the replacement.
    if !metadata.is_file() || metadata.len() == 0 || metadata.permissions().mode() & 0o100 == 0 {
        return Err(Error::InvalidUpdaterFormat);
    }
    Ok(path)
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
    // directory before moving the old app. Pin that directory as the shell's
    // cwd so cleanup and permission changes operate on the same directory.
    Ok(format!(
        r#"set -e
app={app}
work=$(/usr/bin/mktemp -d "${{app%/*}}/.tauri-update-XXXXXXXX")
cd -P "$work" || {{ /bin/rmdir "$work"; exit 1; }}
move_into_place() (
    # If another directory appears during mv, it can succeed by nesting
    # the bundle. Verify that the destination is the exact directory moved.
    [ ! -e "$app" ] && [ ! -L "$app" ] && [ ! -L "$1" ] &&
        cd -P "./$1" && /bin/mv "../$1" "$app" && [ ! -L "$app" ] && [ . -ef "$app" ]
)
rollback() {{
    trap '' HUP INT TERM
    set +e
    if [ -e previous.app ] || [ -L previous.app ]; then
        move_into_place previous.app
        if [ -e previous.app ] || [ -L previous.app ]; then
            # Allow traversal without granting listing or write access.
            /bin/chmod 0711 .
            printf 'Could not restore the previous app. Recover it from %s\n' "$work/previous.app" >&2
        elif [ -d "$app/previous.app" ]; then
            printf 'Could not restore the previous app. Recover it from %s\n' "$app/previous.app" >&2
        fi
    fi
    /bin/rm -rf new
    cd -P .. && /bin/rmdir "$work" 2>/dev/null
    exit 1
}}
trap rollback 0
trap 'exit 1' HUP INT TERM
/bin/mv {staged} new
/bin/mv "$app" previous.app
# Once the final rename succeeds, cleanup cannot undo or fail the install.
trap '' HUP INT TERM
move_into_place new || exit 1
trap - 0
/bin/rm -rf previous.app || :
cd -P .. && /bin/rmdir "$work" || :"#,
        app = quote(app)?,
        staged = quote(staged)?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const INFO: &[u8] =
        br#"<plist version="1.0"><dict><key>CFBundleExecutable</key><string>DBX</string></dict></plist>"#;

    fn package(mode: u32, info: Option<&[u8]>) -> Vec<u8> {
        let writer = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut tar = tar::Builder::new(writer);
        let mut append = |path: &str, mode: u32, data: &[u8]| {
            let mut header = tar::Header::new_gnu();
            header.set_mode(mode);
            header.set_size(data.len() as u64);
            header.set_cksum();
            tar.append_data(&mut header, path, data).unwrap();
        };
        append("DBX.app/Contents/MacOS/DBX", mode, b"new");
        if let Some(info) = info {
            append("DBX.app/Contents/Info.plist", 0o644, info);
        }
        tar.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    fn rejects_incomplete_bundles_before_moving_the_installed_app() {
        let dir = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
        let app = dir.path().join("DBX.app");
        fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        let executable = app.join("Contents/MacOS/DBX");
        let plist = app.join("Contents/Info.plist");
        fs::write(&executable, b"old").unwrap();
        fs::write(&plist, INFO).unwrap();
        let wrong_name =
            br#"<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Other</string></dict></plist>"#;
        let nested_name =
            br#"<plist version="1.0"><dict><key>CFBundleExecutable</key><string>./DBX</string></dict></plist>"#;
        for info in [
            None,
            Some(b"".as_slice()),
            Some(b"   "),
            Some(b"<plist>"),
            Some(b"<plist><dict/></plist>"),
            Some(wrong_name),
            Some(nested_name),
        ] {
            let result = install(&app, &package(0o755, info), |_| panic!("invalid bundle requested authorization"));
            assert!(result.is_err(), "unexpectedly accepted {info:?}");
            assert_eq!(fs::read(&executable).unwrap(), b"old");
            assert_eq!(fs::read(&plist).unwrap(), INFO);
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        }
    }

    #[test]
    fn stages_beside_a_renamed_app_and_only_replaces_it_after_unpacking() {
        let dir = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
        let app = dir.path().join("DBX Beta.app");
        fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        let executable = app.join("Contents/MacOS/DBX");
        fs::write(&executable, b"old").unwrap();
        let unexpected_auth = |_| panic!("writable parent should not need authorization");
        let valid = package(0o755, Some(INFO));
        let non_executable = package(0o644, Some(INFO));
        let owner_cannot_execute = package(0o655, Some(INFO));
        for bad in [non_executable.as_slice(), owner_cannot_execute.as_slice(), &valid[..valid.len() - 8]] {
            assert!(install(&app, bad, unexpected_auth).is_err());
            assert_eq!(fs::read(&executable).unwrap(), b"old");
        }
        install(&app, &valid, unexpected_auth).unwrap();
        assert_eq!(fs::read(&executable).unwrap(), b"new");
        let mut binary = Vec::new();
        plist::Value::from_reader(io::Cursor::new(INFO)).unwrap().to_writer_binary(&mut binary).unwrap();
        install(&app, &package(0o755, Some(&binary)), unexpected_auth).unwrap();
        assert_eq!(fs::read(app.join("Contents/Info.plist")).unwrap(), binary);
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

    // Interpose only the failing commands. All other moves run on real directories.
    fn inject_failure(app: &Path, fault: &str) -> std::process::Output {
        fs::create_dir(app).unwrap();
        fs::write(app.join("version"), b"old").unwrap();
        let temp = tempfile::tempdir().unwrap();
        let staged = temp.path().join("staged.app");
        fs::create_dir(&staged).unwrap();
        fs::write(staged.join("version"), b"new").unwrap();
        let script = authorized_move(app, &staged).unwrap().replace("/bin/mv ", "move_step ");
        let script = if fault == "cleanup" { script.replace("/bin/rm ", "false ") } else { script };
        let wrapper = r#"
move_step() {
    case "$fault:${1##*/}" in
        interrupt:staged.app|signal:DBX.app) /bin/mv "$@"; kill -TERM $$; return ;;
        replace:new|restore:new|restore:previous*|late_restore:new) return 1 ;;
        occupied:DBX.app) /bin/mv "$@"; /bin/mkdir "$app"; printf other > "$app/version"; return ;;
        late_install:new|late_restore:previous.app) /bin/mkdir "$app"; printf other > "$app/version" ;;
    esac
    /bin/mv "$@"
}
"#;
        std::process::Command::new("/bin/sh")
            .env("fault", fault)
            .args(["-c", &format!("{wrapper}\n{script}")])
            .output()
            .unwrap()
    }

    #[test]
    fn interruption_or_failed_replacement_restores_the_app_and_cleans_staging() {
        for fault in ["interrupt", "signal", "replace"] {
            let dir = tempfile::tempdir().unwrap();
            let app = dir.path().join("DBX.app");
            let result = inject_failure(&app, fault);
            assert!(!result.status.success(), "{fault}");
            assert_eq!(fs::read(app.join("version")).unwrap(), b"old", "{fault}");
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1, "{fault}");
        }
    }

    #[test]
    fn rollback_failure_reports_a_traversable_backup_without_overwriting_another_app() {
        for fault in ["restore", "occupied", "late_install", "late_restore"] {
            let dir = tempfile::tempdir().unwrap();
            let app = dir.path().join("DBX.app");
            let result = inject_failure(&app, fault);
            assert!(!result.status.success());
            if fault != "restore" {
                assert_eq!(fs::read(app.join("version")).unwrap(), b"other");
            } else {
                assert!(!app.exists());
            }
            let work = if fault == "late_restore" {
                app.clone()
            } else {
                fs::read_dir(dir.path()).unwrap().map(|entry| entry.unwrap().path()).find(|p| p != &app).unwrap()
            };
            let backup = work.join("previous.app");
            assert!(String::from_utf8_lossy(&result.stderr).contains(backup.to_str().unwrap()));
            if fault != "late_restore" {
                assert_eq!(fs::metadata(&work).unwrap().permissions().mode() & 0o777, 0o711);
                assert_eq!(fs::read_dir(work).unwrap().count(), 1);
            }
            assert_eq!(fs::read(backup.join("version")).unwrap(), b"old");
        }
    }

    #[test]
    fn old_bundle_cleanup_failure_does_not_fail_a_completed_install() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("DBX.app");
        let result = inject_failure(&app, "cleanup");
        assert!(result.status.success());
        assert_eq!(fs::read(app.join("version")).unwrap(), b"new");
    }
}
