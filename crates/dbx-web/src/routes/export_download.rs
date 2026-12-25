use std::collections::HashMap;
use std::fmt::Write;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::http::{header, StatusCode};
use axum::response::Response;
use dbx_core::table_export::{ExportCompletion, ExportStatus, TableExportCancellation, TableExportProgress};
use futures::Stream;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use tokio_util::io::ReaderStream;
use uuid::Uuid;

use crate::error::AppError;

const PENDING_TTL: Duration = Duration::from_secs(60);
const FINISHED_TTL: Duration = Duration::from_secs(60);
const DOWNLOAD_TTL: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum ExportKind {
    Database,
    Table,
    QueryResult,
}

#[derive(Deserialize)]
pub struct DownloadGeneration {
    pub generation: Uuid,
}

#[derive(Deserialize)]
pub struct ProgressGeneration {
    pub generation: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelExportRequest {
    pub export_id: String,
    pub generation: Uuid,
}

pub(crate) async fn reject_download_head() -> (StatusCode, [(header::HeaderName, &'static str); 1]) {
    // Axum runs the GET handler for HEAD by default. A probe must leave the
    // one-time download available for the browser's subsequent GET.
    (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "GET")])
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct JobKey {
    kind: ExportKind,
    id: String,
    owner: Option<String>,
}

impl JobKey {
    fn new(kind: ExportKind, id: &str) -> Result<Self, AppError> {
        if id.is_empty() || id.len() > 256 {
            return Err(AppError::bad_request("Invalid export ID"));
        }
        Ok(Self { kind, id: id.to_owned(), owner: dbx_core::session_credentials::current_credential_owner() })
    }
}

enum JobPhase {
    Pending,
    Running,
    Ready(DownloadFile),
    Finished,
}

struct Job {
    generation: Uuid,
    phase: Mutex<JobPhase>,
    cancellation: TableExportCancellation,
    progress: watch::Sender<String>,
}

impl Job {
    fn new() -> Self {
        Self {
            generation: Uuid::new_v4(),
            phase: Mutex::new(JobPhase::Pending),
            cancellation: TableExportCancellation::default(),
            progress: watch::channel(String::new()).0,
        }
    }

    fn phase(&self) -> MutexGuard<'_, JobPhase> {
        self.phase.lock().unwrap_or_else(|error| error.into_inner())
    }
}

#[derive(Clone, Default)]
pub(crate) struct DownloadJobs(Arc<Mutex<HashMap<JobKey, Arc<Job>>>>);

impl DownloadJobs {
    fn jobs(&self) -> MutexGuard<'_, HashMap<JobKey, Arc<Job>>> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(crate) fn subscribe(
        &self,
        kind: ExportKind,
        id: &str,
        generation: Option<Uuid>,
    ) -> Result<watch::Receiver<String>, AppError> {
        let key = JobKey::new(kind, id)?;
        let mut jobs = self.jobs();
        if let Some(job) = jobs.get(&key).filter(|job| generation.is_none_or(|generation| job.generation == generation))
        {
            return Ok(job.progress.subscribe());
        }
        // A generation identifies a specific accepted export. Only legacy clients
        // without a generation can subscribe before starting a table or query export.
        if generation.is_some() {
            return Err(AppError::not_found("Export task is not available"));
        }
        let job = Arc::new(Job::new());
        let receiver = job.progress.subscribe();
        jobs.insert(key.clone(), job.clone());
        self.expire(key, &job, PENDING_TTL, |phase| matches!(phase, JobPhase::Pending));
        Ok(receiver)
    }

    pub(crate) fn start(&self, kind: ExportKind, id: &str) -> Result<RunningExport, AppError> {
        let key = JobKey::new(kind, id)?;
        let mut jobs = self.jobs();
        let job = jobs.entry(key.clone()).or_insert_with(|| Arc::new(Job::new())).clone();
        {
            let mut phase = job.phase();
            if !matches!(*phase, JobPhase::Pending) {
                return Err(AppError::conflict("A task with this export ID already exists"));
            }
            *phase = JobPhase::Running;
        }
        Ok(RunningExport { jobs: self.clone(), key, job, terminal: Mutex::new(None) })
    }

    pub(crate) fn cancel(&self, kind: ExportKind, id: &str, generation: Uuid) -> Result<bool, AppError> {
        let key = JobKey::new(kind, id)?;
        let job = self
            .jobs()
            .get(&key)
            .filter(|job| generation == job.generation)
            .cloned()
            .ok_or_else(|| AppError::not_found("Export task is not available"))?;
        let phase = job.phase();
        if matches!(*phase, JobPhase::Running) {
            job.cancellation.cancel();
            return Ok(true);
        }
        Ok(false)
    }

    pub(crate) fn claim(&self, kind: ExportKind, id: &str, generation: Uuid) -> Result<DownloadFile, AppError> {
        let key = JobKey::new(kind, id)?;
        let job = self.jobs().get(&key).filter(|job| generation == job.generation).cloned();
        if let Some(job) = job {
            let mut phase = job.phase();
            match std::mem::replace(&mut *phase, JobPhase::Finished) {
                JobPhase::Ready(file) => return Ok(file),
                other => *phase = other,
            }
        }
        Err(AppError::not_found("Export file is not available"))
    }

    fn expire(
        &self,
        key: JobKey,
        job: &Arc<Job>,
        ttl: Duration,
        has_expired: impl FnOnce(&JobPhase) -> bool + Send + 'static,
    ) {
        let jobs = Arc::downgrade(&self.0);
        let job = Arc::downgrade(job);
        tokio::spawn(async move {
            tokio::time::sleep(ttl).await;
            let Some(jobs) = jobs.upgrade() else { return };
            let mut jobs = jobs.lock().unwrap_or_else(|error| error.into_inner());
            let remove = jobs
                .get(&key)
                .is_some_and(|active| std::ptr::eq(job.as_ptr(), Arc::as_ptr(active)) && has_expired(&active.phase()));
            if remove {
                jobs.remove(&key);
            }
        });
    }
}

pub(crate) struct RunningExport {
    jobs: DownloadJobs,
    key: JobKey,
    job: Arc<Job>,
    terminal: Mutex<Option<TableExportProgress>>,
}

impl RunningExport {
    pub(crate) fn generation(&self) -> Uuid {
        self.job.generation
    }

    pub(crate) fn owner(&self) -> Option<String> {
        self.key.owner.clone()
    }

    pub(crate) fn cancellation(&self) -> TableExportCancellation {
        self.job.cancellation.clone()
    }

    pub(crate) fn progress(&self, mut progress: TableExportProgress) {
        progress.export_id.clone_from(&self.key.id);
        if matches!(progress.status, ExportStatus::Done | ExportStatus::Error | ExportStatus::Cancelled) {
            *self.terminal.lock().unwrap_or_else(|error| error.into_inner()) = Some(progress);
        } else {
            self.send(progress);
        }
    }

    fn send<T: Serialize>(&self, progress: T) {
        #[derive(Serialize)]
        struct ProgressEvent<T> {
            #[serde(flatten)]
            progress: T,
            generation: Uuid,
        }
        if let Ok(json) = serde_json::to_string(&ProgressEvent { progress, generation: self.generation() }) {
            self.job.progress.send_replace(json);
        }
    }

    pub(crate) fn database_progress(&self, mut event: dbx_core::database_export::ExportProgress) {
        event.export_id.clone_from(&self.key.id);
        self.send(event);
    }

    pub(crate) fn finish_database(self, file: DownloadFile, mut event: dbx_core::database_export::ExportProgress) {
        use dbx_core::database_export::ExportStatus as DatabaseStatus;

        if matches!(event.status, DatabaseStatus::Done) {
            if let Err(error) = file.sync() {
                event.status = DatabaseStatus::Error;
                event.error = Some(error);
            }
        }
        let mut phase = self.job.phase();
        if self.job.cancellation.is_cancelled() && matches!(event.status, DatabaseStatus::Done) {
            event.status = DatabaseStatus::Cancelled;
        }
        let ttl = if matches!(event.status, DatabaseStatus::Done) {
            *phase = JobPhase::Ready(file);
            DOWNLOAD_TTL
        } else {
            drop(file);
            *phase = JobPhase::Finished;
            FINISHED_TTL
        };
        drop(phase);
        self.database_progress(event);
        self.jobs.expire(self.key, &self.job, ttl, |_| true);
    }

    pub(crate) fn finish(self, file: DownloadFile, completion: ExportCompletion, cancelled: bool, table_name: &str) {
        let terminal = self.terminal.lock().unwrap_or_else(|error| error.into_inner()).take();
        let synced = match (&completion.result, &completion.cleanup, terminal.as_ref()) {
            (Ok(()), Ok(()), Some(event)) if matches!(event.status, ExportStatus::Done) => file.sync(),
            _ => Ok(()),
        };
        let mut phase = self.job.phase();
        let mut event = terminal.unwrap_or_else(|| TableExportProgress {
            export_id: self.key.id.clone(),
            table_name: table_name.to_owned(),
            rows_exported: 0,
            total_rows: None,
            status: ExportStatus::Error,
            error_message: Some("Export did not reach completion".to_string()),
        });
        let error = if let Err(error) = completion.cleanup {
            Some(format!("Export cleanup could not be confirmed: {error}"))
        } else if cancelled || self.job.cancellation.is_cancelled() || matches!(event.status, ExportStatus::Cancelled) {
            event.status = ExportStatus::Cancelled;
            event.error_message = Some("Export cancelled".to_string());
            None
        } else {
            completion.result.and(synced).err()
        };
        if let Some(error) = error {
            event.status = ExportStatus::Error;
            event.error_message = Some(error);
        }
        let ttl = if matches!(event.status, ExportStatus::Done) {
            *phase = JobPhase::Ready(file);
            DOWNLOAD_TTL
        } else {
            if let Err(error) = file.path.close() {
                if error.kind() != std::io::ErrorKind::NotFound {
                    event.status = ExportStatus::Error;
                    event.error_message = Some(format!(
                        "{} Temporary export cleanup failed: {error}",
                        event.error_message.unwrap_or_default()
                    ));
                }
            }
            *phase = JobPhase::Finished;
            FINISHED_TTL
        };
        drop(phase);
        self.send(event);
        self.jobs.expire(self.key, &self.job, ttl, |_| true);
    }
}

pub(crate) struct DownloadFile {
    path: tempfile::TempPath,
    filename: String,
    mime: &'static str,
}

impl DownloadFile {
    // The database writer requires a fresh path and opens it with create_new.
    pub(crate) fn for_database(
        path: std::path::PathBuf,
        filename: String,
        mime: &'static str,
    ) -> Result<Self, AppError> {
        let path = tempfile::TempPath::try_from_path(path).map_err(|error| AppError::internal(error.to_string()))?;
        Ok(Self { path, filename, mime })
    }

    pub(crate) fn new(directory: &Path, filename: String, mime: &'static str) -> Result<Self, AppError> {
        std::fs::create_dir_all(directory).map_err(|error| AppError::internal(error.to_string()))?;
        let path = tempfile::Builder::new()
            .prefix("dbx-export-")
            .tempfile_in(directory)
            .map_err(|error| AppError::internal(error.to_string()))?
            .into_temp_path();
        Ok(Self { path, filename, mime })
    }

    pub(crate) fn path(&self) -> &Path {
        self.path.as_ref()
    }

    fn sync(&self) -> Result<(), String> {
        std::fs::OpenOptions::new()
            .write(true)
            .open(self.path())
            .and_then(|file| file.sync_all())
            .map_err(|error| format!("Failed to synchronize export file: {error}"))
    }

    pub(crate) async fn serve(self) -> Result<Response, AppError> {
        let file = tokio::fs::File::open(self.path()).await.map_err(|error| AppError::internal(error.to_string()))?;
        let length = file.metadata().await.map_err(|error| AppError::internal(error.to_string()))?.len();
        let stream = DownloadStream { reader: ReaderStream::new(file), _cleanup: self.path };
        Response::builder()
            .header(header::CACHE_CONTROL, "private, no-store")
            .header(header::CONTENT_TYPE, self.mime)
            .header(header::CONTENT_DISPOSITION, attachment_content_disposition(&self.filename))
            .header(header::CONTENT_LENGTH, length.to_string())
            .body(Body::from_stream(stream))
            .map_err(|error| AppError::from(error.to_string()))
    }
}

struct DownloadStream {
    // Drop the reader first so Windows can unlink the owned temporary file.
    reader: ReaderStream<tokio::fs::File>,
    _cleanup: tempfile::TempPath,
}

impl Stream for DownloadStream {
    type Item = std::io::Result<Bytes>;

    fn poll_next(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Pin::new(&mut self.reader).poll_next(context)
    }
}

pub(crate) fn export_download_filename(requested_path: &str, fallback_base: &str, extension: &str) -> String {
    let requested_name = requested_path.rsplit(['/', '\\']).next().unwrap_or_default().trim();
    let fallback_name = format!("{fallback_base}.{extension}");
    let is_web_placeholder = requested_name.starts_with("__web_export_")
        && requested_name.to_ascii_lowercase().ends_with(&format!(".{extension}").to_ascii_lowercase());
    let source = if requested_name.is_empty() || is_web_placeholder { fallback_name.as_str() } else { requested_name };
    let mut sanitized = source
        .chars()
        .map(|character| {
            if character.is_control() || matches!(character, '"' | ';' | '/' | '\\' | '<' | '>' | ':' | '|' | '?' | '*')
            {
                '_'
            } else {
                character
            }
        })
        .collect::<String>();
    sanitized = sanitized.trim_matches([' ', '.']).to_string();
    if sanitized.is_empty() {
        sanitized = fallback_name;
    }

    let expected_suffix = format!(".{extension}");
    if !sanitized.to_ascii_lowercase().ends_with(&expected_suffix.to_ascii_lowercase()) {
        sanitized.push_str(&expected_suffix);
    }
    sanitized
}

pub(crate) fn attachment_content_disposition(file_name: &str) -> String {
    let fallback = file_name
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.' | ' ' | '(' | ')') {
                character
            } else {
                '_'
            }
        })
        .collect::<String>();
    format!("attachment; filename=\"{fallback}\"; filename*=UTF-8''{}", encode_rfc5987_value(file_name))
}

fn encode_rfc5987_value(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(byte, b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~')
        {
            encoded.push(char::from(byte));
        } else {
            write!(&mut encoded, "%{byte:02X}").expect("writing to a String cannot fail");
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::StreamExt;

    #[tokio::test]
    async fn streamed_download_removes_owned_file_on_partial_body_drop_and_open_failure() {
        let directory = tempfile::tempdir().unwrap();
        let file = DownloadFile::new(directory.path(), "staff.txt".to_string(), "text/plain; charset=utf-8").unwrap();
        let path = file.path().to_path_buf();
        let data = vec![b'x'; 256 * 1024];
        std::fs::write(&path, &data).unwrap();
        let body = file.serve().await.unwrap().into_body();
        let mut stream = body.into_data_stream();
        let first = stream.next().await.unwrap().unwrap();
        assert!(!first.is_empty() && first.len() < data.len());
        assert!(path.exists());
        drop(stream);
        assert!(!path.exists());

        let unavailable =
            DownloadFile::new(directory.path(), "staff.txt".to_string(), "text/plain; charset=utf-8").unwrap();
        let path = unavailable.path().to_path_buf();
        std::fs::remove_file(&path).unwrap();
        assert!(unavailable.serve().await.is_err());
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn failed_cursor_close_does_not_publish_a_writable_download_slot() {
        let directory = tempfile::tempdir().unwrap();
        let file = DownloadFile::new(directory.path(), "staff.txt".to_string(), "text/plain; charset=utf-8").unwrap();
        let path = file.path().to_path_buf();
        std::fs::write(&path, b"staff").unwrap();
        let jobs = DownloadJobs::default();
        let receiver = jobs.subscribe(ExportKind::Table, "id", None).unwrap();
        let job = jobs.start(ExportKind::Table, "id").unwrap();
        let generation = job.generation();
        job.progress(TableExportProgress {
            export_id: "internal".to_string(),
            table_name: "staff".to_string(),
            rows_exported: 1,
            total_rows: Some(1),
            status: ExportStatus::Done,
            error_message: None,
        });
        assert!(receiver.borrow().is_empty());
        assert!(jobs.claim(ExportKind::Table, "id", generation).is_err());
        job.finish(
            file,
            ExportCompletion { result: Ok(()), cleanup: Err("cursor close not acknowledged".to_string()) },
            false,
            "staff",
        );
        assert!(receiver.borrow().contains("cursor close not acknowledged"));
        assert!(!path.exists());
        assert!(jobs.claim(ExportKind::Table, "id", generation).is_err());
    }

    #[tokio::test]
    async fn download_cancellation_requires_the_same_owner_kind_and_generation() {
        use dbx_core::session_credentials::with_credential_owner;

        let jobs = DownloadJobs::default();
        let (table, query) = with_credential_owner(Some("owner".to_string()), async {
            (jobs.start(ExportKind::Table, "id").unwrap(), jobs.start(ExportKind::QueryResult, "id").unwrap())
        })
        .await;
        assert!(
            with_credential_owner(Some("other".to_string()), async {
                jobs.cancel(ExportKind::Table, "id", table.generation()).is_err()
            })
            .await
        );
        with_credential_owner(Some("owner".to_string()), async {
            assert!(jobs.cancel(ExportKind::Table, "id", query.generation()).is_err());
            assert!(jobs.cancel(ExportKind::Table, "id", table.generation()).unwrap());
        })
        .await;
        assert!(table.cancellation().is_cancelled());
        assert!(!query.cancellation().is_cancelled());
    }

    #[test]
    fn export_download_names_keep_the_requested_basename_and_expected_extension() {
        assert_eq!(
            export_download_filename(r"C:\\exports\\custom_question_260812161843.xlsx", "agents", "xlsx"),
            "custom_question_260812161843.xlsx"
        );
        assert_eq!(export_download_filename("__web_export_123.xlsx", "agents", "xlsx"), "agents.xlsx");
        assert_eq!(export_download_filename("../../unsafe.csv", "agents", "xlsx"), "unsafe.csv.xlsx");
        assert_eq!(export_download_filename("\r\n\".xlsx", "agents", "xlsx"), "_.xlsx");
        assert_eq!(export_download_filename("", "agents", "xlsx"), "agents.xlsx");
    }

    #[test]
    fn content_disposition_supports_unicode_without_unsafe_header_characters() {
        assert_eq!(
            attachment_content_disposition("智能体列表.xlsx"),
            "attachment; filename=\"_____.xlsx\"; filename*=UTF-8''%E6%99%BA%E8%83%BD%E4%BD%93%E5%88%97%E8%A1%A8.xlsx"
        );
    }
}
