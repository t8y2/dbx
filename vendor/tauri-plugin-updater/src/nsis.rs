// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

use std::ffi::{OsStr, OsString};
use std::io;

// /D consumes the rest of the NSIS command line, including spaces. It must
// follow /ARGS and must not be quoted. Tauri canonicalizes the running binary
// on startup, so convert Windows verbatim paths back to ordinary paths.
pub(crate) fn update_parameters(args: OsString, directory: &OsStr, installer: &OsStr) -> io::Result<OsString> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "Invalid NSIS update directory");
    let path = directory.to_str().ok_or_else(invalid)?;
    let unc;
    let path = if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        unc = format!(r"\\{rest}");
        &unc
    } else {
        path.strip_prefix(r"\\?\").unwrap_or(path)
    };
    let bytes = path.as_bytes();
    // NSIS rejects drive and share roots before .onInit and silently falls
    // back to InstallDir. Require a nonempty directory beneath either root.
    let drive = bytes.first().is_some_and(u8::is_ascii_alphabetic)
        && bytes.get(1..3) == Some(b":\\")
        && bytes.get(3).is_some_and(|&c| c != b'\\');
    let share = path.strip_prefix(r"\\").is_some_and(|rest| {
        let mut parts = rest.split('\\');
        parts.next().is_some_and(|s| !s.is_empty() && s != "." && s != "?")
            && parts.next().is_some_and(|s| !s.is_empty())
            && parts.next().is_some_and(|s| !s.is_empty())
    });
    if !(drive || share) || path.contains(['"', '/', '\0']) || path.split('\\').any(|part| part.ends_with([' ', '.'])) {
        return Err(invalid());
    }
    // NSIS removes /D from $CMDLINE. Put the marker first so the installer
    // can distinguish our explicit destination from legacy /ARGS values.
    let mut parameters = OsString::from("/DBX_KEEP_DIR ");
    parameters.push(args);
    parameters.push(" /D=");
    parameters.push(path);
    // The bundled NSIS runtime uses a 1024-character command line buffer.
    // Never launch with a potentially truncated destination.
    if installer.to_string_lossy().encode_utf16().count() + parameters.to_string_lossy().encode_utf16().count() + 4
        > 1024
    {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "NSIS update command line is too long"));
    }
    Ok(parameters)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn running_directory_is_last_even_after_restart_arguments() {
        let args = r#"/P /UPDATE /ARGS "D:\some file.sql" /NS"#;
        for (input, expected) in [
            (r"D:\DBX", r"D:\DBX"),
            (r"\\?\E:\应用 软件\DBX", r"E:\应用 软件\DBX"),
            (r"\\?\UNC\server\share\DBX", r"\\server\share\DBX"),
            (r"\\server\share\DBX", r"\\server\share\DBX"),
        ] {
            let actual = update_parameters(args.into(), OsStr::new(input), OsStr::new("setup.exe")).unwrap();
            assert_eq!(actual, OsString::from(format!("/DBX_KEEP_DIR {args} /D={expected}")));
        }
    }

    #[test]
    fn refuses_invalid_or_truncated_destination() {
        for path in [
            "",
            "relative",
            r"C:dbx",
            r"D:\",
            r"\\?\D:\",
            r"D:\\DBX",
            r"\\server\share",
            r"\\server\share\",
            r"\\?\UNC\server\share",
            r"\\server\share\\DBX",
            r"\\.\disk",
            r"\\?\Volume{123}\dbx",
            r"D:\bad.",
            r"\\?\D:\app.\dbx",
            r"\\?\D:\app \dbx",
            "D:\\wrong\0path",
        ] {
            assert!(
                update_parameters("/UPDATE".into(), OsStr::new(path), OsStr::new("setup.exe")).is_err(),
                "{path:?}"
            );
        }
        let args = format!("/UPDATE /ARGS {}", "😀".repeat(500));
        assert!(update_parameters(args.into(), OsStr::new(r"D:\DBX"), OsStr::new("setup.exe")).is_err());
    }
}
