use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

use flate2::{read::MultiGzDecoder, write::GzEncoder, Compression};

use super::{
    archive::MAX_DOCUMENT,
    extended_json,
    metadata::{self, CollectionMetadata},
    MongoDumpFormat, PreparedCollection,
};

pub(super) fn reader(path: &Path, gzip: bool) -> Result<Box<dyn Read>, String> {
    regular_file(path)?;
    let reader = BufReader::new(File::open(path).map_err(|e| e.to_string())?);
    if gzip {
        Ok(Box::new(BufReader::with_capacity(64 * 1024, MultiGzDecoder::new(reader))))
    } else {
        Ok(Box::new(reader))
    }
}

fn reject_link(path: &Path) -> Result<std::fs::Metadata, String> {
    let metadata = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    let is_link = metadata.file_type().is_symlink();
    #[cfg(windows)]
    let is_link = {
        use std::os::windows::fs::MetadataExt;
        is_link || metadata.file_attributes() & 0x400 != 0
    };
    if is_link {
        return Err(format!("Dump sources cannot contain links: {}", path.display()));
    }
    Ok(metadata)
}

pub(super) fn regular_file(path: &Path) -> Result<(), String> {
    if !reject_link(path)?.is_file() {
        return Err(format!("Not a regular dump file: {}", path.display()));
    }
    Ok(())
}

pub(super) fn check_parents(root: &Path, file: &Path) -> Result<(), String> {
    let mut parent = file.parent().ok_or("Invalid dump file path")?;
    while parent.starts_with(root) {
        if !reject_link(parent)?.is_dir() {
            return Err("Invalid dump directory layout".into());
        }
        if parent == root {
            return Ok(());
        }
        parent = parent.parent().ok_or("Invalid dump file path")?;
    }
    Err("Dump file is outside the selected directory".into())
}

pub(super) fn copy_stream(
    reader: &mut dyn Read,
    writer: &mut dyn Write,
    check: &mut impl FnMut() -> Result<(), String>,
) -> Result<(), String> {
    let mut buffer = [0; 64 * 1024];
    loop {
        check()?;
        let length = reader.read(&mut buffer).map_err(|e| e.to_string())?;
        if length == 0 {
            break;
        }
        writer.write_all(&buffer[..length]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(super) fn write_file(
    path: &Path,
    gzip: bool,
    write: impl FnOnce(&mut dyn Write) -> Result<(), String>,
) -> Result<(), String> {
    let mut file = BufWriter::new(File::create(path).map_err(|e| e.to_string())?);
    write_payload(&mut file, gzip, write)?;
    file.flush().map_err(|e| e.to_string())
}

fn write_payload(
    output: &mut dyn Write,
    gzip: bool,
    write: impl FnOnce(&mut dyn Write) -> Result<(), String>,
) -> Result<(), String> {
    if gzip {
        let mut writer = GzEncoder::new(output, Compression::default());
        write(&mut writer)?;
        writer.try_finish().map_err(|e| e.to_string())
    } else {
        write(output)
    }
}

#[derive(Default)]
struct Files {
    data: Option<(PathBuf, u64)>,
    metadata: Option<PathBuf>,
}

fn classify(filename: &str, format: MongoDumpFormat) -> Option<(&str, bool, bool)> {
    let plain = filename.strip_suffix(".gz").unwrap_or(filename);
    let (base, metadata) = if let Some(base) = plain.strip_suffix(".metadata.json") {
        (base, true)
    } else {
        (plain.strip_suffix(format.directory_extension())?, false)
    };
    Some((base, metadata, plain.len() != filename.len()))
}

fn database_name(name: &str, format: MongoDumpFormat) -> Result<String, String> {
    let database = if format == MongoDumpFormat::ExtendedJsonDirectory {
        metadata::unescape_collection(name)?
    } else {
        name.to_owned()
    };
    metadata::validate_database(&database)?;
    Ok(database)
}

fn insert_file(files: &mut Files, path: PathBuf, size: u64, is_metadata: bool) -> Result<(), String> {
    let duplicate =
        if is_metadata { files.metadata.replace(path).is_some() } else { files.data.replace((path, size)).is_some() };
    if duplicate {
        return Err("Duplicate dump filename".into());
    }
    Ok(())
}

fn collect(
    path: &Path,
    depth: usize,
    format: MongoDumpFormat,
    gzip: bool,
    groups: &mut BTreeMap<(String, String), Files>,
) -> Result<(), String> {
    if depth > 3 || !reject_link(path)?.is_dir() {
        return Err("Invalid dump directory layout".into());
    }
    let database =
        path.file_name().and_then(|name| name.to_str()).ok_or_else(|| "Invalid database directory name".to_string())?;
    let mut subdirectories = Vec::new();
    let mut has_data = false;
    for entry in std::fs::read_dir(path).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let info = reject_link(&path)?;
        if info.is_dir() {
            subdirectories.push(path);
            continue;
        }
        if !info.is_file() {
            return Err("Unsupported dump directory entry".into());
        }
        let filename = entry.file_name().to_str().ok_or_else(|| "Invalid dump filename".to_string())?.to_string();
        let Some((base, metadata_file, compressed)) = classify(&filename, format) else { continue };
        if compressed != gzip {
            return Err(format!("Gzip option does not match dump file {filename}"));
        }
        has_data = true;
        let group = groups.entry((database_name(database, format)?, base.into())).or_default();
        insert_file(group, path, info.len(), metadata_file)?;
        if groups.len() > 100_000 {
            return Err("Too many dump collections".into());
        }
    }
    if has_data && !subdirectories.is_empty() {
        return Err(
            "Mixed database files and directories; select a single database directory or a dump root without oplog"
                .into(),
        );
    }
    for directory in subdirectories {
        collect(&directory, depth + 1, format, gzip, groups)?;
    }
    Ok(())
}

pub(super) fn inspect(
    path: &Path,
    format: MongoDumpFormat,
    gzip: bool,
    manifest: Option<&[super::MongoDumpFile]>,
) -> Result<Vec<PreparedCollection>, String> {
    let mut groups = BTreeMap::new();
    if let Some(manifest) = manifest {
        let mut seen = std::collections::HashSet::new();
        for file in manifest {
            let relative = super::source::relative_path(&file.path)?;
            if !seen.insert(file.path.clone()) {
                return Err("Duplicate dump manifest path".into());
            }
            let database = relative
                .parent()
                .and_then(Path::file_name)
                .and_then(|s| s.to_str())
                .ok_or("Directory uploads require database-relative paths")?;
            let filename = relative.file_name().unwrap().to_str().ok_or("Invalid dump filename")?;
            let Some((base, is_metadata, compressed)) = classify(filename, format) else { continue };
            if compressed != gzip {
                return Err(format!("Gzip option does not match dump file {filename}"));
            }
            let group = groups.entry((database_name(database, format)?, base.to_string())).or_default();
            insert_file(group, path.join(relative), file.size_bytes, is_metadata)?;
        }
    } else {
        collect(path, 0, format, gzip, &mut groups)?;
    }
    let extended_json = format == MongoDumpFormat::ExtendedJsonDirectory;
    let mut entries = Vec::new();
    let mut namespaces = std::collections::HashSet::new();
    let mut metadata_bytes = 0usize;
    for ((database, basename), files) in groups {
        // Truncated official filenames may end mid-escape; collectionName is authoritative.
        let fallback =
            if extended_json { String::new() } else { metadata::unescape_collection(&basename).unwrap_or_default() };
        let metadata = if let Some(path) = &files.metadata {
            let mut json = String::new();
            reader(path, gzip)?.take(MAX_DOCUMENT as u64 + 1).read_to_string(&mut json).map_err(|e| e.to_string())?;
            if json.len() > MAX_DOCUMENT {
                return Err("Collection metadata exceeds 16 MiB".into());
            }
            metadata_bytes = metadata_bytes.saturating_add(json.len());
            if metadata_bytes > 128 * 1024 * 1024 {
                return Err("Dump metadata exceeds 128 MiB".into());
            }
            if json.trim().is_empty() && !extended_json {
                CollectionMetadata::empty(&fallback)
            } else {
                CollectionMetadata::from_json(&json, &fallback)?
            }
        } else if extended_json {
            return Err(format!("Missing collection metadata for {basename}"));
        } else {
            CollectionMetadata::empty(&fallback)
        };
        metadata.validate()?;
        if !namespaces.insert((database.clone(), metadata.collection_name.clone())) {
            return Err("Duplicate dump namespace".into());
        }
        let mut entry = PreparedCollection {
            database,
            metadata,
            path: None,
            documents: 0,
            size_bytes: 0,
            metadata_path: files.metadata,
        };
        match files.data {
            Some((path, size)) => {
                if entry.metadata.is_view() {
                    return Err("View dump unexpectedly contains collection data".into());
                }
                entry.size_bytes = size;
                entry.path = Some(path);
            }
            None if !entry.metadata.is_view() => {
                return Err(format!(
                    "Missing {} file for {}",
                    format.directory_extension(),
                    entry.metadata.collection_name
                ))
            }
            None => {}
        }
        entries.push(entry);
    }
    Ok(entries)
}

pub(super) fn publish_files(
    root: &Path,
    database: &str,
    entries: &[PreparedCollection],
    format: MongoDumpFormat,
    gzip: bool,
    check: impl FnMut() -> Result<(), String>,
) -> Result<(), String> {
    let database_dir = if format == MongoDumpFormat::ExtendedJsonDirectory {
        root.join(metadata::escaped_collection(database))
    } else {
        root.join(database)
    };
    std::fs::create_dir_all(&database_dir).map_err(|e| e.to_string())?;
    publish(Output::Directory(&database_dir), entries, format, gzip, check)
}

pub(super) fn publish_zip(
    path: &Path,
    database: &str,
    entries: &[PreparedCollection],
    gzip: bool,
    check: impl FnMut() -> Result<(), String>,
) -> Result<(), String> {
    let mut zip = zip::ZipWriter::new(BufWriter::new(File::create(path).map_err(|e| e.to_string())?));
    let prefix = format!("{}/", metadata::escaped_collection(database));
    zip.add_directory(&prefix, zip::write::SimpleFileOptions::default()).map_err(|e| e.to_string())?;
    publish(Output::Zip(&mut zip, &prefix), entries, MongoDumpFormat::ExtendedJsonDirectory, gzip, check)?;
    zip.finish().map_err(|e| e.to_string())?.flush().map_err(|e| e.to_string())
}

enum Output<'a> {
    Directory(&'a Path),
    Zip(&'a mut zip::ZipWriter<BufWriter<File>>, &'a str),
}

impl Output<'_> {
    fn put(
        &mut self,
        filename: &str,
        gzip: bool,
        large_file: bool,
        write: impl FnOnce(&mut dyn Write) -> Result<(), String>,
    ) -> Result<(), String> {
        match self {
            Self::Directory(dir) => write_file(&dir.join(filename), gzip, write),
            Self::Zip(zip, prefix) => {
                let method = if gzip { zip::CompressionMethod::Stored } else { zip::CompressionMethod::Deflated };
                let options =
                    zip::write::SimpleFileOptions::default().compression_method(method).large_file(large_file);
                zip.start_file(format!("{prefix}{filename}"), options).map_err(|e| e.to_string())?;
                write_payload(zip, gzip, write)
            }
        }
    }
}

fn publish(
    mut output: Output<'_>,
    entries: &[PreparedCollection],
    format: MongoDumpFormat,
    gzip: bool,
    mut check: impl FnMut() -> Result<(), String>,
) -> Result<(), String> {
    let extended_json = format == MongoDumpFormat::ExtendedJsonDirectory;
    let mut names = std::collections::HashSet::new();
    let suffix = if gzip { ".gz" } else { "" };
    for (index, entry) in entries.iter().enumerate() {
        check()?;
        let mut basename = metadata::escaped_collection(&entry.metadata.collection_name);
        let filesystem_key =
            if extended_json || cfg!(windows) { basename.to_ascii_lowercase() } else { basename.clone() };
        if !names.insert(filesystem_key) {
            if !extended_json {
                return Err("Collection names collide on this filesystem; use archive format".into());
            }
            // A valid escaped name never contains %24 (collection names cannot contain '$').
            // Truncated names can contain it after a 208-byte prefix, not at the beginning.
            basename = format!("%24{index}");
        }
        output.put(&format!("{basename}.metadata.json{suffix}"), gzip, false, |writer| {
            let json = if extended_json { entry.metadata.to_extended_json()? } else { entry.metadata.to_json()? };
            writer.write_all(json.as_bytes()).map_err(|e| e.to_string())
        })?;
        if let Some(path) = &entry.path {
            output.put(&format!("{basename}{}{suffix}", format.directory_extension()), gzip, true, |writer| {
                let mut input = reader(path, false)?;
                if extended_json {
                    extended_json::encode(&mut *input, writer, &mut check)
                } else {
                    copy_stream(&mut *input, writer, &mut check)
                }
            })?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn regular_file_accepts_files_and_rejects_directories() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("records.bson");
        std::fs::write(&file, []).unwrap();
        regular_file(&file).unwrap();
        assert!(regular_file(root.path()).unwrap_err().contains("Not a regular dump file"));
    }

    #[cfg(unix)]
    #[test]
    fn reject_link_rejects_file_and_directory_symlinks() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("records.bson");
        std::fs::write(&file, []).unwrap();
        for (name, target) in [("file-link", file.as_path()), ("directory-link", root.path())] {
            let link = root.path().join(name);
            std::os::unix::fs::symlink(target, &link).unwrap();
            assert!(reject_link(&link).unwrap_err().contains("Dump sources cannot contain links"));
        }
    }
}
