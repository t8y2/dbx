use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256, Sha512};
use std::io::{Cursor, Write};

fn npm_fixture() -> (Vec<u8>, Vec<u8>) {
    let mut tar = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_size(7);
    header.set_mode(0o755);
    header.set_cksum();
    tar.append_data(&mut header, "package/bin/dbx-mcp.exe", &b"0.4.155"[..]).unwrap();
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gzip.write_all(&tar.into_inner().unwrap()).unwrap();
    let bytes = gzip.finish().unwrap();
    let integrity = format!("sha512-{}", STANDARD.encode(Sha512::digest(&bytes)));
    let meta = serde_json::json!({"name":"@dbx-app/mcp-win32-x64","version":"0.4.155","dist":{"integrity":integrity}});
    (meta.to_string().into_bytes(), bytes)
}

fn probe(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok().filter(|v| release::version(v).is_ok())
}

#[test]
fn pins_target_across_mirror_and_validates_the_published_binary() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("用户 & (test!) ^ %PATH%");
    fs::create_dir(&bin).unwrap();
    fs::write(bin.join(EXE), "0.4.154").unwrap();
    fs::write(bin.join(MARKER), "0.4.999\r\n").unwrap();
    let (meta, archive) = npm_fixture();
    let get = |url: &str, _| {
        assert!(url.contains("0.4.155"));
        if url.starts_with("https://registry.npmjs.org/") {
            return Err("timeout".into());
        }
        assert!(url.starts_with("https://registry.npmmirror.com/"));
        Ok(if url.ends_with(".tgz") { archive.clone() } else { meta.clone() })
    };
    install_in(&bin, "win32-x64", Some("0.4.155"), &get, probe).unwrap();
    assert_eq!(probe(&bin.join(EXE)).unwrap(), "0.4.155");
    assert_eq!(fs::read_to_string(bin.join(MARKER)).unwrap(), "0.4.155\n");
    assert_eq!(fs::read_dir(&bin).unwrap().count(), 2);
}

#[test]
fn legacy_marker_prevents_downgrades_and_invalid_targets_never_reach_transport() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path();
    fs::write(bin.join(EXE), "legacy").unwrap();
    fs::write(bin.join(MARKER), "0.4.156\r\n").unwrap();
    let get = |_: &str, _| panic!("unexpected download");
    for bad in ["latest", "0.4.155-rc.1", "0.4.155+build", "0.4.155/../x", "0.4.155 & echo x"] {
        assert!(install_in(bin, "win32-x64", Some(bad), &get, probe).is_err());
    }
    let error = install_in(bin, "win32-x64", Some("0.4.155"), &get, probe).unwrap_err();
    assert!(error.contains("refusing to downgrade"));
    assert_eq!(fs::read(bin.join(EXE)).unwrap(), b"legacy");
    assert_eq!(fs::read(bin.join(MARKER)).unwrap(), b"0.4.156\r\n");
    fs::remove_file(bin.join(MARKER)).unwrap();
    assert!(install_in(bin, "win32-x64", Some("0.4.155"), &get, probe).is_err());
}

#[test]
fn no_target_uses_highest_stable_tag_and_correct_arm64_asset() {
    let dir = tempfile::tempdir().unwrap();
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    zip.start_file(EXE, zip::write::SimpleFileOptions::default()).unwrap();
    zip.write_all(b"0.4.155").unwrap();
    let archive = zip.finish().unwrap().into_inner();
    let get = |url: &str, _| {
        if url.contains("registry.") {
            return Err("offline".into());
        }
        if url.contains("/matching-refs/") {
            return Ok(br#"[{"ref":"refs/tags/packages-v0.4.157"},{"ref":"refs/tags/packages-v0.4.156"},{"ref":"refs/tags/packages-v0.4.99"},{"ref":"refs/tags/packages-v0.4.155"},{"ref":"refs/tags/packages-v1.0.0-rc.1"}]"#.to_vec());
        }
        if url.ends_with("/releases/tags/packages-v0.4.157") {
            return Err("HTTP 404".into());
        }
        if url.ends_with("/releases/tags/packages-v0.4.156") {
            return Ok(
                br#"{"tag_name":"packages-v0.4.156","assets":[{"name":"SHA256SUMS","state":"uploaded"}]}"#.to_vec()
            );
        }
        if url.ends_with("/releases/tags/packages-v0.4.155") {
            return Ok(br#"{"tag_name":"packages-v0.4.155","assets":[{"name":"SHA256SUMS","state":"uploaded"},{"name":"dbx-mcp-win32-arm64.zip","state":"uploaded"}]}"#.to_vec());
        }
        assert!(url.contains("/packages-v0.4.155/"));
        if url.ends_with("SHA256SUMS") {
            return Ok(format!("{:x}  dbx-mcp-win32-arm64.zip\n", Sha256::digest(&archive)).into_bytes());
        }
        assert!(url.ends_with("/dbx-mcp-win32-arm64.zip"));
        Ok(archive.clone())
    };
    install_in(dir.path(), "win32-arm64", None, &get, probe).unwrap();
    assert_eq!(probe(&dir.path().join(EXE)).unwrap(), "0.4.155");
}

#[test]
fn integrity_errors_stop_fallback_and_never_replace_the_existing_binary() {
    let (meta, _) = npm_fixture();
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join(EXE), "0.4.154").unwrap();
    let get = |url: &str, _| {
        assert!(url.starts_with("https://registry.npmjs.org/"));
        Ok(if url.ends_with(".tgz") { vec![1] } else { meta.clone() })
    };
    let err = install_in(dir.path(), "win32-x64", Some("0.4.155"), &get, probe).unwrap_err();
    assert!(err.contains("SHA512"));
    assert_eq!(fs::read(dir.path().join(EXE)).unwrap(), b"0.4.154");
    assert!(!dir.path().join(MARKER).exists());
}

#[test]
fn bad_staged_or_final_versions_restore_both_files_or_a_clean_first_install() {
    let (meta, archive) = npm_fixture();
    let get = |url: &str, _| Ok(if url.ends_with(".tgz") { archive.clone() } else { meta.clone() });
    for before in [None, Some("0.4.154")] {
        for fail_staged in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let bin = dir.path();
            if let Some(old) = before {
                fs::write(bin.join(EXE), old).unwrap();
                fs::write(bin.join(MARKER), "0.4.154\r\n").unwrap();
            }
            let err = install_in(bin, "win32-x64", Some("0.4.155"), &get, |path| {
                let v = probe(path)?;
                if v == "0.4.155" && (path != bin.join(EXE)) == fail_staged {
                    Some("0.4.153".into())
                } else {
                    Some(v)
                }
            })
            .unwrap_err();
            assert!(err.contains("version mismatch"));
            assert_eq!(probe(&bin.join(EXE)).as_deref(), before);
            assert_eq!(fs::read_to_string(bin.join(MARKER)).ok().as_deref(), before.map(|_| "0.4.154\r\n"));
            assert!(!bin.join(".dbx-mcp-pending").exists());
        }
    }
}

#[test]
fn respects_shared_installer_lock() {
    let dir = tempfile::tempdir().unwrap();
    let lock = acquire(dir.path()).unwrap();
    assert!(acquire(dir.path()).is_err());
    assert!(dir.path().join(".dbx-mcp-install.lock").exists());
    drop(lock);
    assert!(acquire(dir.path()).is_ok());
}

#[test]
fn a_marker_alone_is_never_proof_of_a_working_version() {
    let (meta, archive) = npm_fixture();
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path();
    fs::write(bin.join(EXE), "broken").unwrap();
    fs::write(bin.join(MARKER), "0.4.155\r\n").unwrap();
    let get = |url: &str, _| Ok(if url.ends_with(".tgz") { archive.clone() } else { meta.clone() });
    install_in(bin, "win32-x64", Some("0.4.155"), &get, |p| fs::read_to_string(p).ok()).unwrap();
    assert_eq!(probe(&bin.join(EXE)).unwrap(), "0.4.155");
    install_in(bin, "win32-x64", Some("0.4.155"), &|_, _| panic!("no download on rerun"), probe).unwrap();
}

#[test]
fn offline_or_disagreeing_registries_leave_the_old_installation_alone() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path();
    fs::write(bin.join(EXE), "0.4.154").unwrap();
    let (meta, _) = npm_fixture();
    let get = |url: &str, _| {
        if url.ends_with(".tgz") {
            return Err("timeout".into());
        }
        if url.contains("npmmirror") {
            let mut altered: serde_json::Value = serde_json::from_slice(&meta).unwrap();
            altered["dist"]["integrity"] = format!("sha512-{}", STANDARD.encode([0u8; 64])).into();
            return Ok(altered.to_string().into_bytes());
        }
        assert!(url.contains("registry.npmjs.org"));
        Ok(meta.clone())
    };
    assert!(install_in(bin, "win32-x64", Some("0.4.155"), &get, probe).unwrap_err().contains("disagree"));
    assert!(install_in(bin, "win32-x64", None, &|_, _| Err("offline".into()), probe).unwrap_err().contains("offline"));
    assert_eq!(probe(&bin.join(EXE)).unwrap(), "0.4.154");
}

#[cfg(windows)]
#[test]
fn locked_cmd_marker_rolls_back_the_already_replaced_executable() {
    use std::os::windows::fs::OpenOptionsExt;
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path();
    fs::write(bin.join(EXE), "0.4.154").unwrap();
    fs::write(bin.join(MARKER), "0.4.154\r\n").unwrap();
    let _holder = fs::OpenOptions::new().read(true).share_mode(1).open(bin.join(MARKER)).unwrap();
    let (meta, archive) = npm_fixture();
    let get = |url: &str, _| Ok(if url.ends_with(".tgz") { archive.clone() } else { meta.clone() });
    let error = install_in(bin, "win32-x64", Some("0.4.155"), &get, probe).unwrap_err();
    assert!(error.contains("Previous installation state restored"), "{error}");
    assert_eq!(probe(&bin.join(EXE)).unwrap(), "0.4.154");
    assert_eq!(fs::read(bin.join(MARKER)).unwrap(), b"0.4.154\r\n");
}

#[test]
fn portal_responses_allow_mirrors_but_package_identity_mismatches_do_not() {
    let (meta, archive) = npm_fixture();
    let target = release::version("0.4.155").unwrap();
    for response in ["<html>login</html>", r#"{"error":"offline"}"#] {
        let get = |url: &str, _| {
            if url.contains("registry.npmjs.org") {
                return Ok(response.as_bytes().to_vec());
            }
            assert!(url.starts_with("https://registry.npmmirror.com/"));
            Ok(if url.ends_with(".tgz") { archive.clone() } else { meta.clone() })
        };
        assert_eq!(release::binary("win32-x64", &target, &get).unwrap(), b"0.4.155");
    }
    let get = |url: &str, _| {
        assert!(url.contains("registry.npmjs.org"));
        Ok(br#"{"name":"wrong","version":"0.4.155"}"#.to_vec())
    };
    assert!(release::binary("win32-x64", &target, &get).unwrap_err().contains("unexpected package"));
}

#[test]
fn same_version_repairs_missing_or_stale_markers_without_downloading() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path();
    fs::write(bin.join(EXE), "1.0.1").unwrap();
    for marker in [None, Some("1.0.0"), Some("1.0.1\r\n")] {
        if let Some(value) = marker {
            fs::write(bin.join(MARKER), value).unwrap();
        }
        install_in(bin, "win32-x64", Some("1.0.1"), &|_, _| panic!("unexpected download"), probe).unwrap();
        let expected = if marker == Some("1.0.1\r\n") { "1.0.1\r\n" } else { "1.0.1\n" };
        assert_eq!(fs::read_to_string(bin.join(MARKER)).unwrap(), expected);
        assert_eq!(probe(&bin.join(EXE)).as_deref(), Some("1.0.1"));
    }
}
