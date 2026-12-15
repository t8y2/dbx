use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

use tempfile::{NamedTempFile, TempDir, TempPath};
use zip::write::SimpleFileOptions;

use super::database_export_files::{object_kind, ExportFileRole, PlannedExportFile};

pub(super) enum ObjectExportDestination<'a> {
    Directory(&'a Path),
    Zip(&'a Path),
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ObjectExportFinishError {
    Cancelled { published: usize },
    Failed { published: usize, message: String },
}

struct StagedEntry {
    path: String,
    staged: Option<TempPath>,
}

type ObjectFileKey = (String, String, Option<String>, ExportFileRole);

pub(super) struct ObjectExportWriter {
    // Temp paths and the current handle must drop before the directory on Windows.
    current: Option<BufWriter<File>>,
    restore_mysql_checks: bool,
    post_data: Option<usize>,
    entries: Vec<StagedEntry>,
    #[cfg(test)]
    index: HashMap<String, usize>,
    object_paths: HashMap<ObjectFileKey, usize>,
    staging: TempDir,
    selected_root: PathBuf,
    root: PathBuf,
    zip: Option<PathBuf>,
}

impl ObjectExportWriter {
    pub(super) fn new(destination: ObjectExportDestination<'_>, plan: &[PlannedExportFile]) -> Result<Self, String> {
        let (selected_root, zip_name) = match destination {
            ObjectExportDestination::Directory(path) => (path, None),
            ObjectExportDestination::Zip(path) => (
                path.parent().filter(|parent| !parent.as_os_str().is_empty()).unwrap_or_else(|| Path::new(".")),
                Some(path.file_name().ok_or("The export ZIP needs a file name")?),
            ),
        };
        let root = fs::canonicalize(selected_root)
            .map_err(|error| format!("Export directory is unavailable: {}: {error}", selected_root.display()))?;
        if !root.is_dir() {
            return Err(format!("Export destination is not a directory: {}", selected_root.display()));
        }
        let zip = zip_name.map(|name| root.join(name));
        if let Some(path) = &zip {
            require_absent(path)?;
        }
        let mut entries = Vec::with_capacity(plan.len());
        let mut index = HashMap::with_capacity(plan.len());
        let mut object_paths = HashMap::new();
        let mut post_data = None;
        for file in plan {
            validate_relative_path(&file.path)?;
            if zip.is_none() {
                require_absent(&directory_file(&root, &file.path, false)?)?;
            }
            if index.insert(file.path.clone(), entries.len()).is_some() {
                return Err(format!("Duplicate export path: {}", file.path));
            }
            if file.role == ExportFileRole::PostData {
                post_data = Some(entries.len());
            }
            for object in &file.objects {
                object_paths.insert(
                    (
                        object.object_type.clone(),
                        object.name.clone(),
                        normalized_signature(object.signature.as_deref()),
                        file.role,
                    ),
                    entries.len(),
                );
            }
            entries.push(StagedEntry { path: file.path.clone(), staged: None });
        }
        let staging = tempfile::Builder::new()
            .prefix(".dbx-object-export-")
            .tempdir_in(&root)
            .map_err(|error| format!("Failed to stage export in {}: {error}", root.display()))?;
        Ok(Self {
            current: None,
            restore_mysql_checks: false,
            post_data,
            entries,
            #[cfg(test)]
            index,
            object_paths,
            staging,
            selected_root: selected_root.to_owned(),
            root,
            zip,
        })
    }

    pub(super) fn select_object(
        &mut self,
        kind: &str,
        name: &str,
        signature: Option<&str>,
        role: ExportFileRole,
    ) -> Result<(), String> {
        let key = (object_kind(kind)?, name.to_owned(), normalized_signature(signature), role);
        let index =
            self.object_paths.get(&key).copied().ok_or_else(|| format!("No planned export file for {kind} {name}"))?;
        self.select_entry(index)
    }

    #[cfg(test)]
    pub(super) fn select_file(&mut self, path: &str) -> Result<(), String> {
        let index = *self.index.get(path).ok_or_else(|| format!("Unplanned export file: {path}"))?;
        self.select_entry(index)
    }

    pub(super) fn select_post_data(&mut self) -> Result<(), String> {
        if let Some(index) = self.post_data {
            self.select_entry(index)?;
            writeln!(self, "-- Restore after all tables, data and routines.")
                .map_err(|error| format!("Failed to write post-data script: {error}"))?;
        }
        Ok(())
    }

    pub(super) fn begin_mysql_table_file(&mut self) -> Result<(), String> {
        writeln!(self, "SET @DBX_OLD_FOREIGN_KEY_CHECKS = @@SESSION.FOREIGN_KEY_CHECKS;\nSET FOREIGN_KEY_CHECKS = 0;")
            .map_err(|error| format!("Failed to write MySQL table header: {error}"))?;
        self.restore_mysql_checks = true;
        Ok(())
    }

    // Close at file boundaries, including skipped tables in lenient mode.
    fn close_entry(&mut self) -> Result<(), String> {
        if self.restore_mysql_checks {
            writeln!(self, "\nSET FOREIGN_KEY_CHECKS = @DBX_OLD_FOREIGN_KEY_CHECKS;")
                .map_err(|error| format!("Failed to write MySQL table footer: {error}"))?;
            self.restore_mysql_checks = false;
        }
        self.flush().map_err(|error| format!("Failed to flush export file: {error}"))?;
        self.current = None;
        Ok(())
    }

    fn select_entry(&mut self, index: usize) -> Result<(), String> {
        self.close_entry()?;
        let entry = &mut self.entries[index];
        let file = if let Some(staged) = &entry.staged {
            OpenOptions::new().append(true).open(staged)
        } else {
            NamedTempFile::new_in(self.staging.path()).map(|temporary| {
                let (file, path) = temporary.into_parts();
                entry.staged = Some(path);
                file
            })
        }
        .map_err(|error| format!("Failed to open staged export file {}: {error}", entry.path))?;
        self.current = Some(BufWriter::new(file));
        Ok(())
    }

    pub(super) fn finish(
        mut self,
        cancelled: impl Fn() -> bool,
        verify_destination: impl Fn(&Path) -> Result<(), String>,
    ) -> Result<(), ObjectExportFinishError> {
        let failed = |message| ObjectExportFinishError::Failed { published: 0, message };
        self.close_entry().map_err(failed)?;
        if cancelled() {
            return Err(ObjectExportFinishError::Cancelled { published: 0 });
        }
        if let Some(entry) = self.entries.iter().find(|entry| entry.staged.is_none()) {
            return Err(failed(format!("No output was generated for {}", entry.path)));
        }
        let check_destination = || {
            if fs::canonicalize(&self.selected_root).ok().as_ref() != Some(&self.root) {
                return Err("Export directory changed while the export was running".into());
            }
            verify_destination(&self.root)
        };
        check_destination().map_err(failed)?;
        if let Some(destination) = &self.zip {
            let mut staged = NamedTempFile::new_in(self.staging.path())
                .map_err(|error| failed(format!("Failed to stage ZIP: {error}")))?;
            {
                let mut zip = zip::ZipWriter::new(BufWriter::new(staged.as_file_mut()));
                let options =
                    SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated).large_file(true);
                let mut buffer = [0; 64 * 1024];
                for entry in &self.entries {
                    zip.start_file(&entry.path, options)
                        .map_err(|error| failed(format!("Failed to add {} to ZIP: {error}", entry.path)))?;
                    let mut input = File::open(entry.staged.as_ref().expect("checked staged entries"))
                        .map_err(|error| failed(format!("Failed to read {}: {error}", entry.path)))?;
                    loop {
                        if cancelled() {
                            return Err(ObjectExportFinishError::Cancelled { published: 0 });
                        }
                        let read = input
                            .read(&mut buffer)
                            .map_err(|error| failed(format!("Failed to read {}: {error}", entry.path)))?;
                        if read == 0 {
                            break;
                        }
                        zip.write_all(&buffer[..read])
                            .map_err(|error| failed(format!("Failed to write {} to ZIP: {error}", entry.path)))?;
                    }
                }
                zip.finish()
                    .map_err(|error| failed(format!("Failed to finalize export ZIP: {error}")))?
                    .flush()
                    .map_err(|error| failed(format!("Failed to flush export ZIP: {error}")))?;
            }
            if cancelled() {
                return Err(ObjectExportFinishError::Cancelled { published: 0 });
            }
            check_destination().map_err(failed)?;
            staged
                .into_temp_path()
                .persist_noclobber(destination)
                .map_err(|error| failed(format!("Failed to publish {}: {}", destination.display(), error.error)))?;
            return Ok(());
        }

        // Recheck the whole directory plan before publishing any of its files.
        for entry in &self.entries {
            require_absent(&directory_file(&self.root, &entry.path, false).map_err(failed)?).map_err(failed)?;
        }
        for (published, entry) in self.entries.iter_mut().enumerate() {
            if cancelled() {
                return Err(ObjectExportFinishError::Cancelled { published });
            }
            let failed = |message| ObjectExportFinishError::Failed { published, message };
            check_destination().map_err(failed)?;
            let destination = directory_file(&self.root, &entry.path, true).map_err(failed)?;
            entry
                .staged
                .take()
                .expect("checked staged entries")
                .persist_noclobber(&destination)
                .map_err(|error| failed(format!("Failed to publish {}: {}", destination.display(), error.error)))?;
        }
        Ok(())
    }
}

fn normalized_signature(signature: Option<&str>) -> Option<String> {
    signature.map(str::trim).filter(|signature| !signature.is_empty()).map(str::to_owned)
}

impl Write for ObjectExportWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.current.as_mut().ok_or_else(|| io::Error::other("No object export file is selected"))?.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        match self.current.as_mut() {
            Some(current) => current.flush(),
            None => Ok(()),
        }
    }
}

fn validate_relative_path(path: &str) -> Result<(), String> {
    if path.contains(['\\', ':']) || path.split('/').any(|part| part.is_empty() || part == "." || part == "..") {
        return Err(format!("Unsafe object export path: {path}"));
    }
    Ok(())
}

fn require_absent(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(format!("Export destination already exists: {}", path.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Cannot check export destination {}: {error}", path.display())),
    }
}

fn directory_file(root: &Path, relative: &str, create: bool) -> Result<PathBuf, String> {
    let mut directory = root.to_owned();
    let mut parts = relative.split('/').peekable();
    while let Some(part) = parts.next() {
        directory.push(part);
        if parts.peek().is_none() {
            break;
        }
        if create {
            match fs::create_dir(&directory) {
                Ok(()) => (),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                Err(error) => return Err(format!("Failed to create {}: {error}", directory.display())),
            }
        }
        match fs::symlink_metadata(&directory) {
            Ok(metadata) if metadata.is_dir() && !is_redirect(&metadata) => (),
            Err(error) if !create && error.kind() == io::ErrorKind::NotFound => return Ok(root.join(relative)),
            Ok(_) => return Err(format!("Export path is not a regular directory: {}", directory.display())),
            Err(error) => return Err(format!("Cannot check export directory {}: {error}", directory.display())),
        }
    }
    Ok(directory)
}

#[cfg(windows)]
fn is_redirect(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
}

#[cfg(not(windows))]
fn is_redirect(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data::database_export::DatabaseExportSelectedObject;
    use crate::data::database_export_files::{plan_export_files, ExportFileOptions, ExportFileRole};

    fn plan(paths: &[&str]) -> Vec<PlannedExportFile> {
        paths
            .iter()
            .map(|path| PlannedExportFile { path: (*path).into(), role: ExportFileRole::Definition, objects: vec![] })
            .collect()
    }

    #[test]
    fn selects_the_planned_file_by_exact_object_identity_and_role() {
        let root = tempfile::tempdir().unwrap();
        let object = DatabaseExportSelectedObject {
            object_type: "FUNCTION".into(),
            name: "Mixed".into(),
            signature: Some("integer".into()),
        };
        let path = "APP/FUNCTION/APP.Mixed~integer-schema.sql";
        let files = [PlannedExportFile { path: path.into(), role: ExportFileRole::Definition, objects: vec![object] }];
        let mut writer = ObjectExportWriter::new(ObjectExportDestination::Directory(root.path()), &files).unwrap();
        assert!(writer.select_object("FUNCTION", "MIXED", Some("integer"), ExportFileRole::Definition).is_err());
        assert!(writer.select_object("FUNCTION", "Mixed", Some("text"), ExportFileRole::Definition).is_err());
        assert!(writer.select_object("FUNCTION", "Mixed", Some("integer"), ExportFileRole::Data).is_err());
        writer.select_object("FUNCTION", "Mixed", Some(" integer "), ExportFileRole::Definition).unwrap();
        writer.write_all(b"function source").unwrap();
        writer.finish(|| false, |_| Ok(())).unwrap();
        assert_eq!(fs::read_to_string(root.path().join(path)).unwrap(), "function source");
    }

    #[test]
    fn directory_and_zip_use_the_same_planned_paths_and_combined_package() {
        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("objects");
        fs::create_dir(&output).unwrap();
        let archive = directory.path().join("objects.zip");
        let sources = [("PACKAGE", "P", "spec"), ("TABLE", "T", "table"), ("PACKAGE BODY", "P", "+body")];
        let objects = sources
            .iter()
            .map(|(kind, name, _)| DatabaseExportSelectedObject {
                object_type: (*kind).into(),
                name: (*name).into(),
                signature: None,
            })
            .collect::<Vec<_>>();
        let files = plan_export_files(
            "APP",
            &objects,
            ExportFileOptions {
                include_structure: true,
                include_data: false,
                include_objects: true,
                omit_source_schema: false,
                merge_package_body: true,
            },
        )
        .unwrap();
        let paths = ["APP/PACKAGE/APP.P.sql", "APP/TABLE/APP.T-schema.sql"];
        assert_eq!(files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), paths);

        for destination in [ObjectExportDestination::Directory(&output), ObjectExportDestination::Zip(&archive)] {
            let mut writer = ObjectExportWriter::new(destination, &files).unwrap();
            for (kind, name, sql) in sources {
                writer.select_object(kind, name, None, ExportFileRole::Definition).unwrap();
                writer.write_all(sql.as_bytes()).unwrap();
            }
            assert!(!archive.exists());
            writer.finish(|| false, |_| Ok(())).unwrap();
        }

        let mut zip = zip::ZipArchive::new(File::open(archive).unwrap()).unwrap();
        assert_eq!(zip.file_names().collect::<Vec<_>>(), paths);
        for (path, expected) in paths.into_iter().zip(["spec+body", "table"]) {
            let mut text = String::new();
            zip.by_name(path).unwrap().read_to_string(&mut text).unwrap();
            assert_eq!(text, expected);
            assert_eq!(fs::read_to_string(output.join(path)).unwrap(), expected);
        }
    }

    #[test]
    fn directory_preserves_existing_files_and_never_publishes_a_conflicting_batch() {
        let directory = tempfile::tempdir().unwrap();
        let paths = ["APP/TABLE/T.sql", "APP/TABLE/U.sql"];
        let mut writer =
            ObjectExportWriter::new(ObjectExportDestination::Directory(directory.path()), &plan(&paths)).unwrap();
        for path in paths {
            writer.select_file(path).unwrap();
            writer.write_all(b"new").unwrap();
        }
        let existing = directory.path().join(paths[1]);
        fs::create_dir_all(existing.parent().unwrap()).unwrap();
        fs::write(&existing, "prior").unwrap();
        assert!(matches!(
            writer.finish(|| false, |_| Ok(())),
            Err(ObjectExportFinishError::Failed { published: 0, .. })
        ));
        assert_eq!(fs::read_to_string(existing).unwrap(), "prior");
        assert!(!directory.path().join(paths[0]).exists());
    }

    #[test]
    fn directory_reports_how_many_files_were_published_when_interrupted() {
        let directory = tempfile::tempdir().unwrap();
        let paths = ["APP/TABLE/T.sql", "APP/TABLE/U.sql"];
        let mut writer =
            ObjectExportWriter::new(ObjectExportDestination::Directory(directory.path()), &plan(&paths)).unwrap();
        for path in paths {
            writer.select_file(path).unwrap();
            writer.write_all(b"new").unwrap();
        }
        let first = directory.path().join(paths[0]);
        assert_eq!(
            writer.finish(|| first.exists(), |_| Ok(())),
            Err(ObjectExportFinishError::Cancelled { published: 1 })
        );
        assert_eq!(fs::read_to_string(first).unwrap(), "new");
        assert!(!directory.path().join(paths[1]).exists());
    }

    #[test]
    fn cancelled_zip_and_missing_entry_leave_no_final_artifact() {
        let directory = tempfile::tempdir().unwrap();
        let archive = directory.path().join("objects.zip");
        let path = "APP/TABLE/T.sql";
        let mut writer = ObjectExportWriter::new(ObjectExportDestination::Zip(&archive), &plan(&[path])).unwrap();
        writer.select_file(path).unwrap();
        let checks = std::cell::Cell::new(0);
        assert_eq!(
            writer.finish(
                || {
                    checks.set(checks.get() + 1);
                    checks.get() > 1
                },
                |_| Ok(())
            ),
            Err(ObjectExportFinishError::Cancelled { published: 0 })
        );
        assert!(!archive.exists());
        let writer = ObjectExportWriter::new(ObjectExportDestination::Zip(&archive), &plan(&[path])).unwrap();
        assert!(matches!(
            writer.finish(|| false, |_| Ok(())),
            Err(ObjectExportFinishError::Failed { published: 0, .. })
        ));
        assert!(!archive.exists());
    }
}
