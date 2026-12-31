//! The buckets of GridFS and their files.

use std::collections::HashSet;
use std::io::Write;
use std::path::Path;

use dbx_core::connection::AppState;
use dbx_core::document_ops::{self as documents, MongoGridFsBucketInfo, MongoGridFsFileInfo};
use dbx_core::query::connection_readonly_name;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::export_tables::StagedFile;
use crate::mongo_script;
use crate::session::{Session, Target};

#[derive(Deserialize)]
pub(crate) struct Buckets {
    #[serde(flatten)]
    target: Target,
    filter: String,
    sort: String,
}

#[derive(Deserialize)]
pub(crate) struct Files {
    #[serde(flatten)]
    target: Target,
    #[serde(flatten)]
    query: Value,
    bucket: String,
}

/// What the script makes of the conditions.
#[derive(Deserialize)]
struct Conditions {
    problem: Option<String>,
    filter: Option<String>,
    sort: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Action {
    Create,
    Delete,
}

#[derive(Deserialize)]
pub(crate) struct BucketChange {
    #[serde(flatten)]
    target: Target,
    bucket: String,
    action: Action,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileUpload {
    #[serde(flatten)]
    target: Target,
    bucket: String,
    path: String,
    content_type: String,
}

#[derive(Deserialize)]
pub(crate) struct FileRemoval {
    #[serde(flatten)]
    target: Target,
    bucket: String,
    id: String,
}

#[derive(Deserialize)]
pub(crate) struct FileDownload {
    #[serde(flatten)]
    target: Target,
    bucket: String,
    files: Vec<StoredFile>,
    path: String,
    /// The files go into an archive, also when it is one.
    archive: bool,
}

#[derive(Deserialize)]
struct StoredFile {
    id: String,
    name: String,
}

async fn writable(state: &AppState, connection_id: &str) -> Result<(), String> {
    match connection_readonly_name(state, connection_id).await {
        Some(name) => Err(format!("Read-only mode: connection '{name}' has read-only protection enabled.")),
        None => Ok(()),
    }
}

fn conditions(function: &'static str, query: &Value) -> Result<Conditions, String> {
    let conditions: Conditions = mongo_script::call(function, query)?;
    match conditions.problem {
        Some(problem) => Err(problem),
        None => Ok(conditions),
    }
}

impl Session {
    pub(crate) fn mongo_buckets(&self, request: Buckets) -> Result<Vec<MongoGridFsBucketInfo>, String> {
        let sort = conditions("bucketsQuery", &json!({ "sort": request.sort }))?.sort;
        self.run(move |state| async move {
            let Target { connection_id, database, .. } = request.target;
            let filter = Some(request.filter.trim()).filter(|filter| !filter.is_empty());
            documents::list_gridfs_buckets_core(&state, &connection_id, &database, filter, sort.as_deref()).await
        })
    }

    pub(crate) fn change_mongo_bucket(&self, change: BucketChange) -> Result<(), String> {
        self.mongo_names.forget();
        self.run(move |state| async move {
            let BucketChange { target: Target { connection_id: id, database, .. }, bucket, action } = change;
            writable(&state, &id).await?;
            match action {
                Action::Create => documents::create_gridfs_bucket_core(&state, &id, &database, &bucket).await,
                Action::Delete => documents::delete_gridfs_bucket_core(&state, &id, &database, &bucket).await,
            }
        })
    }

    pub(crate) fn mongo_bucket_files(&self, mut request: Files) -> Result<Vec<MongoGridFsFileInfo>, String> {
        request.query["bucket"] = json!(request.bucket);
        let Conditions { filter, sort, .. } = conditions("filesQuery", &request.query)?;
        self.run(move |state| async move {
            let Target { connection_id: id, database, .. } = request.target;
            let (filter, sort) = (filter.as_deref(), sort.as_deref());
            documents::list_gridfs_files_core(&state, &id, &database, &request.bucket, filter, sort).await
        })
    }

    /// Store a file, whose ID is what the task reports.
    pub(crate) fn upload_mongo_file(&self, upload: FileUpload) -> Result<String, String> {
        self.start(|state, task| async move {
            let FileUpload { target: Target { connection_id, database, .. }, bucket, path, content_type } = upload;
            writable(&state, &connection_id).await?;
            let data = std::fs::read(&path).map_err(|error| format!("Failed to read {path}: {error}"))?;
            let name = Path::new(&path).file_name().unwrap_or_default().to_string_lossy();
            let kind = Some(content_type.as_str()).filter(|kind| !kind.is_empty());
            let store =
                documents::upload_gridfs_file_core(&state, &connection_id, &database, &bucket, &name, &data, kind);
            let id = store.await?;
            task.report(&json!({ "id": id }));
            Ok(())
        })
    }

    pub(crate) fn delete_mongo_file(&self, removal: FileRemoval) -> Result<(), String> {
        self.run(move |state| async move {
            let FileRemoval { target: Target { connection_id, database, .. }, bucket, id } = removal;
            writable(&state, &connection_id).await?;
            documents::delete_gridfs_file_core(&state, &connection_id, &database, &bucket, &id).await
        })
    }

    /// Write files of a bucket to a file, several as an archive.
    pub(crate) fn download_mongo_files(&self, download: FileDownload) -> Result<String, String> {
        self.start(move |state, task| async move {
            let FileDownload { target: Target { connection_id, database, .. }, bucket, files, path, archive } =
                download;
            let stage = StagedFile::new(&path)?;
            let written = |error: std::io::Error| format!("Failed to write {path}: {error}");
            let file = std::fs::File::create(stage.path()?).map_err(written)?;
            // One that is dropped still writes the end of an archive.
            let mut zip = archive.then(|| zip::ZipWriter::new(&file));
            let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            let mut names = HashSet::new();
            for (done, StoredFile { id, name }) in files.iter().enumerate() {
                if task.cancellation.is_cancelled() {
                    return Err("cancelled".into());
                }
                let data = documents::download_gridfs_file_core(&state, &connection_id, &database, &bucket, id).await?;
                match &mut zip {
                    Some(zip) => {
                        zip.start_file(entry_name(name, id, &mut names), options).map_err(|error| error.to_string())?;
                        zip.write_all(&data).map_err(written)?;
                    }
                    None => (&file).write_all(&data).map_err(written)?,
                }
                task.report(&json!({ "done": done + 1, "total": files.len() }));
            }
            if let Some(zip) = zip {
                zip.finish().map_err(|error| error.to_string())?;
            }
            stage.commit()
        })
    }
}

/// The name a file has in an archive, as buildGridFsDownloadArchive of the web client gives
/// it: safe on every system, and unlike those that are `taken`.
fn entry_name(name: &str, id: &str, taken: &mut HashSet<String>) -> String {
    let first = |text: &str, length: usize| text.chars().take(length).collect::<String>();
    let fallback = || Some(safe_stem(id)).filter(|stem| !stem.is_empty()).unwrap_or_else(|| "gridfs-file".into());
    let name = name.trim().replace(['\\', '/'], "-");
    let base = if name.is_empty() {
        format!("{}.bin", fallback())
    } else {
        let (stem, extension) = match name.rsplit_once('.') {
            Some((stem, extension)) if !stem.is_empty() && !extension.is_empty() => (stem, extension),
            _ => (name.as_str(), ""),
        };
        let stem = Some(safe_stem(stem)).filter(|stem| !stem.is_empty()).unwrap_or_else(fallback);
        let plain: String =
            extension.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')).take(16).collect();
        first(&if plain.is_empty() { stem } else { format!("{stem}.{plain}") }, 180)
    };
    let mut candidate = base.clone();
    for number in 2.. {
        if taken.insert(candidate.to_lowercase()) {
            break;
        }
        let (stem, extension) = match base.rfind('.') {
            Some(dot) if dot > 0 && dot + 1 < base.len() => base.split_at(dot),
            _ => (base.as_str(), ""),
        };
        let length = 179_usize.saturating_sub(extension.chars().count() + number.to_string().len()).max(1);
        candidate = format!("{}-{number}{extension}", first(stem, length));
    }
    candidate
}

/// A name without what a path may not have.
fn safe_stem(text: &str) -> String {
    let mut stem = String::new();
    for c in text.trim().chars() {
        let c = if c.is_control() || c.is_whitespace() || r#"<>:"/\|?*"#.contains(c) { '-' } else { c };
        if c != '-' || !stem.ends_with('-') {
            stem.push(c);
        }
    }
    stem.trim_matches(['-', '.']).chars().take(160).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_of_an_archive_have_names_of_their_own() {
        let mut taken = HashSet::new();
        let mut name = |name, id| entry_name(name, id, &mut taken);
        assert_eq!(name("notes.txt", "1"), "notes.txt");
        assert_eq!(name("Notes.TXT", "2"), "Notes-2.TXT");
        assert_eq!(name("notes.txt", "3"), "notes-3.txt");
        assert_eq!(name("../a/b: c?.tar.gz", "4"), "a-b-c-.tar.gz");
        assert_eq!(name("  ", r#"{"$oid":"5"}"#), "{-$oid-5-}.bin");
        assert_eq!(name("", "///"), "gridfs-file.bin");
        assert_eq!(name(".profile", "6"), "profile");
        assert_eq!(name(&"x".repeat(300), "7").len(), 160);
    }

    #[test]
    fn conditions_are_read_as_the_web_client_does() {
        let query = |filter: &str, sort: &str| {
            let request = json!({ "bucket": "fs", "filter": filter, "sort": sort, "rules": null });
            mongo_script::call::<Value>("filesQuery", &request).unwrap()
        };
        let plain = query("", "");
        assert_eq!(plain["preview"], r#"db.getCollection("fs.files").find({})"#);
        let found = query("{length: {$gt: 5}}", "{filename: -1}");
        assert_eq!(found["filter"], r#"{"length":{"$gt":5}}"#);
        assert_eq!(found["sortedBy"], json!({ "column": "filename", "descending": true }));
        assert!(query("{length", "")["problem"].is_string());
        assert_eq!(
            conditions("bucketsQuery", &json!({ "sort": "{fileCount: \"desc\"}" })).unwrap().sort.unwrap(),
            r#"{"fileCount":-1}"#
        );
        assert!(conditions("bucketsQuery", &json!({ "sort": "{size: 1}" })).is_err());
    }
}
