use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};
use std::io::{Cursor, Read};

pub(super) const INPUT: usize = 64 << 20;
const EXPANDED: usize = 128 << 20;
const BINARY: usize = 64 << 20;
const ENTRIES: usize = 4096;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn bounded(mut r: impl Read, limit: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    r.by_ref().take(limit as u64 + 1).read_to_end(&mut out).map_err(err)?;
    if out.len() > limit {
        return Err("size limit exceeded".into());
    }
    Ok(out)
}

fn input(data: &[u8]) -> Result<(), String> {
    if data.len() > INPUT {
        Err("input limit exceeded".into())
    } else {
        Ok(())
    }
}

fn safe_name(name: &[u8]) -> Result<(), String> {
    let s = std::str::from_utf8(name).map_err(err)?;
    let s = s.strip_suffix('/').unwrap_or(s);
    if s.is_empty() || s.contains(['\\', ':', '\0']) || s.split('/').any(|p| p.is_empty() || p == "." || p == "..") {
        return Err("unsafe archive path".into());
    }
    Ok(())
}

fn select(found: &mut Option<Vec<u8>>, reader: impl Read) -> Result<(), String> {
    if found.is_some() {
        return Err("duplicate binary".into());
    }
    let bytes = bounded(reader, BINARY)?;
    if bytes.is_empty() {
        return Err("empty binary".into());
    }
    *found = Some(bytes);
    Ok(())
}

pub(super) fn npm_tgz(data: &[u8]) -> Result<Vec<u8>, String> {
    input(data)?;
    // Bound the entire tar stream, including skipped files and extensions.
    let tar = bounded(GzDecoder::new(data), EXPANDED)?;
    let mut archive = tar::Archive::new(Cursor::new(tar));
    let mut found = None;
    for (i, entry) in archive.entries().map_err(err)?.enumerate() {
        if i >= ENTRIES {
            return Err("entry limit exceeded".into());
        }
        let mut entry = entry.map_err(err)?;
        let name = entry.path_bytes().into_owned();
        safe_name(&name)?;
        let kind = entry.header().entry_type();
        if !kind.is_file() && !kind.is_dir() {
            return Err("unsupported tar entry type".into());
        }
        if name == b"package/bin/dbx-mcp.exe" {
            if !kind.is_file() {
                return Err("binary is not a regular file".into());
            }
            select(&mut found, &mut entry)?;
        }
    }
    found.ok_or_else(|| "binary missing".into())
}

pub(super) fn github_zip(data: &[u8]) -> Result<Vec<u8>, String> {
    input(data)?;
    let mut archive = zip::ZipArchive::new(Cursor::new(data)).map_err(err)?;
    if archive.len() > ENTRIES {
        return Err("entry limit exceeded".into());
    }
    let mut total = 0u64;
    let mut found = None;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(err)?;
        safe_name(entry.name_raw())?;
        total = total.checked_add(entry.size()).ok_or("size overflow")?;
        if total > EXPANDED as u64 {
            return Err("expanded size limit exceeded".into());
        }
        let kind = entry.unix_mode().unwrap_or(0) & 0o170000;
        if !matches!(kind, 0 | 0o100000 | 0o040000) {
            return Err("unsupported ZIP entry type".into());
        }
        if entry.name_raw() == b"dbx-mcp.exe" {
            if entry.is_dir() || kind == 0o040000 {
                return Err("binary is not a regular file".into());
            }
            select(&mut found, &mut entry)?;
        }
    }
    found.ok_or_else(|| "binary missing".into())
}

// SHA256SUMS: exactly 64 hex digits, space, space-or-*, exact asset.
// Returns the decoded digest, not the executable.
pub(super) fn checksum(data: &[u8], asset: &str) -> Result<Vec<u8>, String> {
    if data.len() > (1 << 20) {
        return Err("checksum file too large".into());
    }
    safe_name(asset.as_bytes())?;
    let text = std::str::from_utf8(data).map_err(err)?;
    let mut found = None;
    for line in text.lines() {
        let b = line.as_bytes();
        if b.len() < 66 || b[64] != b' ' || !matches!(b[65], b' ' | b'*') || &b[66..] != asset.as_bytes() {
            continue;
        }
        if found.is_some() || !b[..64].iter().all(u8::is_ascii_hexdigit) {
            return Err("duplicate or malformed checksum".into());
        }
        let mut digest = Vec::with_capacity(32);
        for pair in b[..64].as_chunks::<2>().0 {
            let hex = std::str::from_utf8(pair).map_err(err)?;
            digest.push(u8::from_str_radix(hex, 16).map_err(err)?);
        }
        found = Some(digest);
    }
    found.ok_or_else(|| "checksum missing".into())
}

pub(super) fn verify_sha256(data: &[u8], expected: &[u8]) -> Result<(), String> {
    if &Sha256::digest(data)[..] != expected {
        return Err("SHA256 mismatch".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn tgz(names: &[&str]) -> Vec<u8> {
        let mut tar = tar::Builder::new(Vec::new());
        for name in names {
            let mut h = tar::Header::new_gnu();
            h.set_size(2);
            h.set_mode(0o755);
            h.set_cksum();
            tar.append_data(&mut h, name, &b"MZ"[..]).unwrap();
        }
        let raw = tar.into_inner().unwrap();
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(&raw).unwrap();
        gz.finish().unwrap()
    }

    #[test]
    fn tar_selection() {
        let p = "package/bin/dbx-mcp.exe";
        assert_eq!(npm_tgz(&tgz(&[p])).unwrap(), b"MZ");
        assert!(npm_tgz(&tgz(&[p, p])).is_err());
        assert!(npm_tgz(&tgz(&["other"])).is_err());
        assert!(npm_tgz(b"broken").is_err());
    }

    #[test]
    fn zip_selection() {
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        w.start_file("dbx-mcp.exe", zip::write::SimpleFileOptions::default()).unwrap();
        w.write_all(b"MZ").unwrap();
        let bytes = w.finish().unwrap().into_inner();
        assert_eq!(github_zip(&bytes).unwrap(), b"MZ");
        assert!(github_zip(b"broken").is_err());
    }

    #[test]
    fn checksums_and_limits() {
        let line = format!("{} *asset.zip\r\n", "ab".repeat(32));
        assert_eq!(checksum(line.as_bytes(), "asset.zip").unwrap(), vec![0xab; 32]);
        assert!(checksum(line.as_bytes(), "set.zip").is_err());
        assert!(checksum(line.repeat(2).as_bytes(), "asset.zip").is_err());
        assert!(bounded(&b"123"[..], 2).is_err());
        for path in ["../x", "/x", "C:/x", "a\\b", "a//b"] {
            assert!(safe_name(path.as_bytes()).is_err());
        }
        verify_sha256(b"x", &Sha256::digest(b"x")).unwrap();
        assert!(verify_sha256(b"y", &Sha256::digest(b"x")).is_err());
    }
}
