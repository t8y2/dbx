//! Read a desktop driver store in place. A portable copy may have a different drive letter;
//! neither the original store nor the user's saved connection paths belong to this reader.
use super::{
    file_sha256, is_safe_bundle_id, jdbc_drivers_dir, list_driver_files, JdbcDriverInfo, JdbcLocalBundleInfo,
    JdbcMavenBundleInfo,
};
use serde::de::DeserializeOwned;
use std::collections::HashSet;
use std::fs;
use std::path::Path;

#[cfg(test)]
mod tests;

pub fn list_local_bundles(root: &Path) -> Result<Vec<JdbcLocalBundleInfo>, String> {
    let mut bundles = read_bundles(root, "local", |dir, bundle: &mut JdbcLocalBundleInfo| {
        let jars = bundle.artifacts.iter_mut().map(|a| Jar {
            name: &a.file_name,
            path: &mut a.path,
            size: a.size,
            sha256: &a.sha256,
        });
        resolve_paths(dir, &bundle.id, &mut bundle.path, jars)
    })?;
    bundles.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(bundles)
}

pub fn list_maven_bundles(root: &Path) -> Result<Vec<JdbcMavenBundleInfo>, String> {
    let mut bundles = read_bundles(root, "maven", |dir, bundle: &mut JdbcMavenBundleInfo| {
        if bundle.artifacts.iter().any(|a| !a.extension.eq_ignore_ascii_case("jar")) {
            return Err("non-JAR artifact".into());
        }
        let jars = bundle.artifacts.iter_mut().map(|a| Jar {
            name: &a.file_name,
            path: &mut a.path,
            size: a.size,
            sha256: &a.sha256,
        });
        resolve_paths(dir, &bundle.id, &mut bundle.path, jars)?;
        // Validate catalog membership only after resolving a portable store's current paths.
        if !super::compatibility::bundle_is_complete(&super::jdbc_maven_drivers_dir(root), bundle)? {
            return Err("incomplete JDBC compatibility runtime".into());
        }
        Ok(())
    })?;
    bundles.sort_by(|a, b| a.coordinate.cmp(&b.coordinate));
    Ok(bundles)
}

pub fn list_drivers(root: &Path) -> Result<Vec<JdbcDriverInfo>, String> {
    if !store_exists(root) {
        return Ok(vec![]);
    }
    // JDBCX can derive a runtime from the file list alone. Never expose orphaned JARs
    // from rejected bundles (or extra files dropped into an otherwise valid bundle).
    let mut drivers = list_driver_files(&jdbc_drivers_dir(root), false)?;
    let mut append = |id: &str, name, path, size| {
        drivers.push(JdbcDriverInfo { name, path, size, bundle_id: Some(id.to_owned()) });
    };
    // Standalone files are already sorted. Preserve classpath order within each bundle.
    for bundle in list_local_bundles(root)? {
        for jar in bundle.artifacts {
            append(&bundle.id, jar.file_name, jar.path, jar.size);
        }
    }
    for bundle in list_maven_bundles(root)? {
        for jar in bundle.artifacts {
            append(&bundle.id, jar.file_name, jar.path, jar.size);
        }
    }
    Ok(drivers)
}

// The selected plugin root is the trust boundary. Check every component below it
// before opening the next one, including Windows directory junctions.
pub(super) fn checked_metadata(path: &Path) -> Result<fs::Metadata, String> {
    let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err("unexpected reparse point".into());
        }
    }
    if metadata.is_symlink() {
        return Err("unexpected symbolic link".into());
    }
    Ok(metadata)
}

fn store_exists(root: &Path) -> bool {
    checked_metadata(&root.join("jdbc")).is_ok_and(|m| m.is_dir())
        && checked_metadata(&jdbc_drivers_dir(root)).is_ok_and(|m| m.is_dir())
}

fn read_manifest<B: DeserializeOwned>(dir: &Path) -> Result<B, String> {
    if !checked_metadata(dir)?.is_dir() {
        return Err("expected a bundle directory".into());
    }
    let manifest = dir.join("manifest.json");
    let meta = checked_metadata(&manifest)?;
    if !meta.is_file() || meta.len() > 4 * 1024 * 1024 {
        return Err("invalid manifest file".into());
    }
    let bytes = fs::read(manifest).map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|_| "invalid manifest JSON".into())
}

fn read_bundles<B: DeserializeOwned>(
    root: &Path,
    kind: &str,
    resolve: impl Fn(&Path, &mut B) -> Result<(), String>,
) -> Result<Vec<B>, String> {
    let parent = jdbc_drivers_dir(root).join(kind);
    if !store_exists(root) || !checked_metadata(&parent).is_ok_and(|m| m.is_dir()) {
        return Ok(vec![]);
    }
    let mut bundles = Vec::new();
    for entry in fs::read_dir(parent).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_type().is_ok_and(|ty| ty.is_file()) {
            continue;
        }
        let dir = entry.path();
        match read_manifest(&dir).and_then(|mut bundle| {
            resolve(&dir, &mut bundle)?;
            Ok(bundle)
        }) {
            Ok(bundle) => bundles.push(bundle),
            Err(reason) => log::warn!(
                "[jdbc] Skipping {kind} bundle {:?}: {reason}. Restore the complete bundle or reimport it.",
                entry.file_name()
            ),
        }
    }
    Ok(bundles)
}

struct Jar<'a> {
    name: &'a str,
    path: &'a mut String,
    size: u64,
    sha256: &'a str,
}

fn resolve_paths<'a>(
    dir: &Path,
    id: &str,
    path: &mut String,
    jars: impl Iterator<Item = Jar<'a>>,
) -> Result<(), String> {
    if !is_safe_bundle_id(id) || dir.file_name().and_then(|s| s.to_str()) != Some(id) {
        return Err("bundle ID does not match directory".into());
    }
    let jar_dir = dir.join("jars");
    if !checked_metadata(&jar_dir)?.is_dir() {
        return Err("invalid JAR directory".into());
    }
    let current = dir.to_str().ok_or("invalid bundle path")?;
    let mut moved = *path != current;
    let mut names = HashSet::new();
    let mut artifacts = Vec::new();
    for jar in jars {
        let name = jar.name;
        super::validate_bundle_jar_name(name)?;
        if !names.insert(name.to_lowercase()) {
            return Err("duplicate JAR name".into());
        }
        let target = jar_dir.join(name);
        let meta = checked_metadata(&target)?;
        if !meta.is_file() || meta.len() != jar.size {
            return Err("invalid JAR file or size mismatch".into());
        }
        // Never stat the old path: it can still be live on a different drive.
        moved |= target.to_str() != Some(jar.path.as_str());
        artifacts.push((jar, target));
    }
    if artifacts.is_empty() {
        return Err("empty bundle".into());
    }
    if moved {
        for (jar, target) in artifacts {
            if !file_sha256(&target)?.eq_ignore_ascii_case(jar.sha256) {
                return Err("JAR checksum mismatch".into());
            }
            *jar.path = target.to_str().ok_or("invalid JAR path")?.to_owned();
        }
        *path = current.to_owned();
    }
    Ok(())
}
