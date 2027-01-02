// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

use std::{
    ffi::OsStr,
    fs, io,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

use crate::{Error, Result};

/// Verify the complete archive before changing the installed application.
pub(super) fn unpack(work: &Path, bytes: &[u8]) -> Result<PathBuf> {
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
    fn accepts_xml_and_binary_plists_without_assuming_the_installed_name() {
        let mut binary = Vec::new();
        plist::Value::from_reader(io::Cursor::new(INFO)).unwrap().to_writer_binary(&mut binary).unwrap();
        for info in [INFO, binary.as_slice()] {
            let work = tempfile::tempdir().unwrap();
            let path = unpack(work.path(), &package(0o755, Some(info))).unwrap();
            assert_eq!(path.file_name().unwrap(), "DBX.app");
            assert_eq!(fs::read(path.join("Contents/MacOS/DBX")).unwrap(), b"new");
        }
    }

    #[test]
    fn rejects_incomplete_or_inconsistent_bundle_metadata() {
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
            let work = tempfile::tempdir().unwrap();
            assert!(unpack(work.path(), &package(0o755, info)).is_err(), "unexpectedly accepted {info:?}");
        }
    }

    #[test]
    fn rejects_unlaunchable_or_truncated_payloads_before_replacement() {
        let mut truncated = package(0o755, Some(INFO));
        truncated.truncate(truncated.len() - 8);
        for invalid in [package(0o644, Some(INFO)), package(0o655, Some(INFO)), truncated] {
            let work = tempfile::tempdir().unwrap();
            assert!(unpack(work.path(), &invalid).is_err());
        }
    }
}
