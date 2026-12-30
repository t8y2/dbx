use super::*;
use crate::connection::jdbc::{self, MavenResolveOutput, MavenResolvedArtifact};
use std::fs;
use std::path::PathBuf;

const COORDINATE: &str = "example:driver:1";

// Use the real writers, including local bundle IDs and the resolver's classpath order.
fn prepare(root: &Path) -> PathBuf {
    prepare_jars(root, &["z-driver.jar", "a-helper.jar"])
}

fn prepare_jars(root: &Path, names: &[&str]) -> PathBuf {
    let mut sources = Vec::new();
    let mut artifacts = Vec::new();
    for &name in names {
        let file = root.join(name);
        fs::write(&file, name).unwrap();
        sources.push(file.to_str().unwrap().to_owned());
        artifacts.push(MavenResolvedArtifact {
            group_id: "example".into(),
            artifact_id: name.into(),
            version: "1".into(),
            classifier: String::new(),
            extension: "jar".into(),
            file: file.to_str().unwrap().to_owned(),
        });
    }
    let resolved =
        MavenResolveOutput { coordinate: COORDINATE.into(), scope: "runtime".into(), repositories: vec![], artifacts };
    let plugins = root.join("A");
    jdbc::install_jdbc_maven_bundle(&plugins, COORDINATE, &resolved).unwrap();
    jdbc::install_jdbc_local_bundle(&plugins, &sources).unwrap();
    jdbc::import_jdbc_drivers(&plugins, &sources[..1]).unwrap();
    plugins
}

#[test]
fn case_collisions_are_renamed_before_publishing_local_and_maven_bundles() {
    let temp = tempfile::tempdir().unwrap();
    let root = prepare_jars(temp.path(), &["driver.jar", "DRIVER-1.JAR", "Driver.jar"]);
    let expected = ["driver.jar", "DRIVER-1.JAR", "Driver-2.jar"];
    let local = list_local_bundles(&root).unwrap().pop().unwrap();
    let maven = list_maven_bundles(&root).unwrap().pop().unwrap();
    assert_eq!(local.artifacts.iter().map(|a| a.file_name.as_str()).collect::<Vec<_>>(), expected);
    assert_eq!(maven.artifacts.iter().map(|a| a.file_name.as_str()).collect::<Vec<_>>(), expected);
    assert_eq!(list_drivers(&root).unwrap().len(), 7);
}

#[test]
fn moved_bundles_use_only_the_current_store_in_manifest_order() {
    let temp = tempfile::tempdir().unwrap();
    let a = prepare(temp.path());
    let b = temp.path().join("新盘 B");
    let original = jdbc::list_jdbc_local_bundles(&a).unwrap().pop().unwrap();
    let local = Path::new("jdbc/drivers/local").join(&original.id);
    let maven = Path::new("jdbc/drivers/maven").join(jdbc::maven_bundle_id(COORDINATE));
    let manifests = [local.clone(), maven.clone()].map(|dir| {
        let path = dir.join("manifest.json");
        let bytes = fs::read(a.join(&path)).unwrap();
        (path, bytes)
    });
    fs::rename(&a, &b).unwrap();
    fs::write(b.join(&local).join("jars/jdbcx-driver-orphan.jar"), b"not listed").unwrap();
    for old_present in [false, true] {
        if old_present {
            for dir in [&local, &maven] {
                let old = a.join(dir).join("jars");
                fs::create_dir_all(&old).unwrap();
                fs::write(old.join("z-driver.jar"), b"different").unwrap();
            }
        }
        let l = list_local_bundles(&b).unwrap().pop().unwrap();
        let m = list_maven_bundles(&b).unwrap().pop().unwrap();
        assert_eq!(l.id, original.id);
        assert_eq!(m.coordinate, COORDINATE);
        assert_eq!(Path::new(&l.path), b.join(&local));
        assert_eq!(Path::new(&m.path), b.join(&maven));
        for (dir, paths) in [
            (&local, l.artifacts.into_iter().map(|a| a.path).collect::<Vec<_>>()),
            (&maven, m.artifacts.into_iter().map(|a| a.path).collect::<Vec<_>>()),
        ] {
            assert_eq!(paths.len(), 2);
            for (path, name) in paths.iter().zip(["z-driver.jar", "a-helper.jar"]) {
                assert_eq!(Path::new(path), b.join(dir).join("jars").join(name));
                assert_eq!(fs::read_to_string(path).unwrap(), name);
            }
        }
        let files = list_drivers(&b).unwrap();
        assert_eq!(files.len(), 5);
        assert!(files.iter().all(|f| Path::new(&f.path).starts_with(&b)));
        assert_eq!(files.iter().filter(|f| f.bundle_id.is_none()).count(), 1);
        for id in [&l.id, &m.id] {
            let names: Vec<_> =
                files.iter().filter(|f| f.bundle_id.as_ref() == Some(id)).map(|f| f.name.as_str()).collect();
            assert_eq!(names, ["z-driver.jar", "a-helper.jar"]);
        }
        for (path, bytes) in &manifests {
            assert_eq!(&fs::read(b.join(path)).unwrap(), bytes);
        }
        // The original API used by Web has not opted in to desktop relocation.
        assert_eq!(jdbc::list_jdbc_local_bundles(&b).unwrap()[0].path, original.path);
    }
}

#[test]
fn unchanged_bundle_keeps_existing_paths_and_skips_content_hashing() {
    let temp = tempfile::tempdir().unwrap();
    let a = prepare(temp.path());
    let original = jdbc::list_jdbc_maven_bundles(&a).unwrap();
    let artifact = &original[0].artifacts[0];
    fs::write(&artifact.path, vec![0; artifact.size as usize]).unwrap();
    assert_eq!(serde_json::to_value(list_maven_bundles(&a).unwrap()).unwrap(), serde_json::to_value(original).unwrap());
    assert_eq!(list_drivers(&a).unwrap().len(), 5);
}

#[test]
fn failed_relocation_cannot_resurface_via_the_jdbcx_file_list() {
    let temp = tempfile::tempdir().unwrap();
    let a = prepare(temp.path());
    let b = temp.path().join("B");
    fs::rename(a, &b).unwrap();
    let maven = b.join("jdbc/drivers/maven").join(jdbc::maven_bundle_id(COORDINATE));
    let manifest = maven.join("manifest.json");
    let original: serde_json::Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    let assert_isolated = || {
        assert!(list_maven_bundles(&b).unwrap().is_empty());
        assert_eq!(list_local_bundles(&b).unwrap().len(), 1);
        let files = list_drivers(&b).unwrap();
        assert_eq!(files.len(), 3);
        assert!(files.iter().all(|f| !Path::new(&f.path).starts_with(&maven)));
    };
    fs::write(&manifest, b"invalid").unwrap();
    assert_isolated();
    for name in ["../outside.jar", r"..\outside.jar", "/outside.jar", r"C:\outside.jar", "z-driver.jar", "Z-DRIVER.JAR"]
    {
        let mut bad = original.clone();
        bad["artifacts"][1]["file_name"] = name.into();
        fs::write(&manifest, bad.to_string()).unwrap();
        assert_isolated();
    }
    for (field, value) in [
        ("/id", "elsewhere".into()),
        ("/artifacts/0/size", 0.into()),
        ("/artifacts", serde_json::json!([])),
        ("/artifacts/0/extension", "zip".into()),
    ] {
        let mut data = original.clone();
        *data.pointer_mut(field).unwrap() = value;
        fs::write(&manifest, data.to_string()).unwrap();
        assert_isolated();
    }
    fs::write(&manifest, original.to_string()).unwrap();
    let helper = maven.join("jars/a-helper.jar");
    fs::write(&helper, b"b-helper.jar").unwrap(); // same size, different digest
    assert_isolated();
    fs::rename(helper, b.join("absent.jar")).unwrap();
    assert_isolated();
}

#[test]
fn one_stale_artifact_verifies_the_whole_bundle_without_breaking_its_neighbor() {
    let temp = tempfile::tempdir().unwrap();
    let root = prepare(temp.path());
    let bundle = list_local_bundles(&root).unwrap().pop().unwrap();
    let dir = Path::new(&bundle.path);
    let manifest = dir.join("manifest.json");
    let mut data = serde_json::to_value(&bundle).unwrap();
    data["artifacts"][1]["path"] = "old/not-the-filename.jar".into();
    fs::write(&manifest, data.to_string()).unwrap();
    assert_eq!(list_local_bundles(&root).unwrap()[0].artifacts[1].path, bundle.artifacts[1].path);
    fs::write(&bundle.artifacts[0].path, b"x-driver.jar").unwrap();
    jdbc::install_jdbc_local_bundle(&root, &[temp.path().join("a-helper.jar").to_string_lossy().into_owned()]).unwrap();
    let valid = list_local_bundles(&root).unwrap();
    assert_eq!(valid.len(), 1);
    assert_ne!(valid[0].id, bundle.id);
    assert!(list_drivers(&root).unwrap().iter().all(|f| f.bundle_id.as_ref() != Some(&bundle.id)));
}

#[cfg(windows)]
#[test]
fn portable_store_uses_the_prepared_windows_data_path() {
    let temp = tempfile::tempdir().unwrap();
    let old = prepare(temp.path());
    let moved = temp.path().join("另一个目录 B");
    fs::rename(old, &moved).unwrap();
    // DataDirResolution::prepare canonicalizes the data directory on startup.
    let current = moved.canonicalize().unwrap();
    let bundle = list_maven_bundles(&current).unwrap().pop().unwrap();
    assert!(Path::new(&bundle.path).starts_with(&current));
    for jar in bundle.artifacts {
        assert_eq!(
            Path::new(&jar.path),
            moved.join("jdbc/drivers/maven/example_driver_1/jars").join(jar.file_name).canonicalize().unwrap()
        );
    }
}

#[cfg(unix)]
#[test]
fn standalone_listing_skips_links_and_jar_named_directories() {
    let temp = tempfile::tempdir().unwrap();
    let root = prepare(temp.path());
    let drivers = jdbc_drivers_dir(&root);
    std::os::unix::fs::symlink(temp.path().join("a-helper.jar"), drivers.join("linked.jar")).unwrap();
    fs::create_dir(drivers.join("directory.jar")).unwrap();
    let files = list_drivers(&root).unwrap();
    let standalone: Vec<_> = files.iter().filter(|f| f.bundle_id.is_none()).map(|f| f.name.as_str()).collect();
    assert_eq!(standalone, ["z-driver.jar"]);
}

#[cfg(unix)]
#[test]
fn linked_manifest_jar_and_container_are_not_followed() {
    use std::os::unix::fs::symlink;
    for suffix in ["manifest.json", "jars/z-driver.jar", "jars", "", "../.."] {
        let temp = tempfile::tempdir().unwrap();
        let a = prepare(temp.path());
        let bundle = list_local_bundles(&a).unwrap().pop().unwrap();
        let path = Path::new(&bundle.path).join(suffix).canonicalize().unwrap();
        let outside = temp.path().join("outside");
        fs::rename(&path, &outside).unwrap();
        symlink(outside, &path).unwrap();
        assert!(list_local_bundles(&a).unwrap().is_empty());
        assert!(list_drivers(&a).unwrap().iter().all(|f| f.bundle_id.as_ref() != Some(&bundle.id)));
    }
}
