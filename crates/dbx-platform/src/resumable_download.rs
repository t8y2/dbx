//! Chunked HTTP download with persistent resume support for large update packages.
//!
//! A fresh download probes the asset with a bounded `Range` request. When the server supports byte
//! ranges, the package is split into fixed-size parts downloaded in parallel through separate
//! requests. Every part is a separate file whose length is the resume offset, and a small state
//! file records the URL, total size and validators so a later attempt (including after an app
//! restart) can continue from the bytes already on disk.
//!
//! Responses that ignore `Range` (plain `200`) fall back to the previous single-connection stream.
//! Resumed bytes are reused only when the strong `ETag` / `Last-Modified` validator still matches;
//! otherwise the partial data is discarded and the download restarts cleanly. The caller still has
//! to verify the release signature on the assembled bytes before trusting them.

use crate::fs_retry::{retry_transient_lock, TRANSIENT_LOCK_RETRY_DELAYS};
use reqwest::header::{HeaderMap, ACCEPT_ENCODING, CONTENT_RANGE, DATE, ETAG, IF_RANGE, LAST_MODIFIED, RANGE};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    sync::{mpsc, watch, Semaphore},
    task::JoinSet,
};

// Earlier states did not establish that Last-Modified was a strong validator.
const RESUME_SCHEMA_VERSION: u32 = 2;
const RESUME_STATE_FILE: &str = "state.json";
const MAX_STATE_BYTES: u64 = 64 * 1024;
const PART_ATTEMPTS: usize = 4;
const PART_MAX_REQUESTS: usize = 32;
const RETRY_BASE_DELAY: Duration = Duration::from_millis(500);

/// Configuration for one resumable download attempt.
#[derive(Clone, Copy, Debug)]
pub struct ResumableDownloadConfig<'a> {
    pub url: &'a str,
    pub label: &'a str,
    pub max_bytes: u64,
    pub resume_dir: &'a Path,
    /// Identifies the logical asset (version, channel, installation kind). A different asset
    /// discards any resume data left by an earlier release.
    pub resume_key: &'a str,
    pub chunk_size: u64,
    pub parallelism: usize,
    pub stall_timeout: Duration,
}

/// Failure returned by [`resumable_download_bytes`].
#[derive(Debug)]
pub enum ResumableDownloadError {
    Canceled,
    RateLimited { retry_after: Option<String>, reset: Option<String> },
    Other(String),
}

impl std::fmt::Display for ResumableDownloadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Canceled => f.write_str("Download canceled by user."),
            Self::RateLimited { .. } => f.write_str("HTTP 429 Too Many Requests"),
            Self::Other(message) => f.write_str(message),
        }
    }
}

impl From<String> for ResumableDownloadError {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ResumeState {
    schema_version: u32,
    asset_key: String,
    url: String,
    total: u64,
    chunk_size: u64,
    chunk_count: u64,
    strong_etag: Option<String>,
    last_modified: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ContentRange {
    start: u64,
    end: u64,
    total: u64,
}

#[derive(Debug)]
enum DownloadFailure {
    Canceled,
    RateLimited {
        retry_after: Option<String>,
        reset: Option<String>,
    },
    Fatal(String),
    /// The persisted partial no longer matches the remote resource, or a server unexpectedly
    /// stopped honoring ranges. The caller discards the partial and retries once from scratch.
    Restart,
}

impl DownloadFailure {
    fn into_error(self) -> ResumableDownloadError {
        match self {
            Self::Canceled => ResumableDownloadError::Canceled,
            Self::RateLimited { retry_after, reset } => ResumableDownloadError::RateLimited { retry_after, reset },
            Self::Fatal(message) => ResumableDownloadError::Other(message),
            Self::Restart => {
                ResumableDownloadError::Other("Update asset changed or rejected range requests while resuming.".into())
            }
        }
    }
}

enum StepError {
    Canceled,
    TimedOut(String),
}

fn part_length(total: u64, chunk_size: u64, index: u64) -> u64 {
    let start = index.saturating_mul(chunk_size);
    if start >= total {
        0
    } else {
        (total - start).min(chunk_size)
    }
}

fn part_path(dir: &Path, index: u64) -> PathBuf {
    dir.join(format!("part-{index:06}"))
}

fn parse_content_range(headers: &HeaderMap) -> Option<ContentRange> {
    let value = headers.get(CONTENT_RANGE)?.to_str().ok()?.trim();
    let rest = value.strip_prefix("bytes ")?;
    let (range, total) = rest.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start = start.parse::<u64>().ok()?;
    let end = end.parse::<u64>().ok()?;
    let total = total.parse::<u64>().ok()?;
    if start > end || end >= total {
        return None;
    }
    Some(ContentRange { start, end, total })
}

fn strong_etag(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(ETAG)?.to_str().ok()?;
    let opaque = value.strip_prefix('"')?.strip_suffix('"')?;
    opaque.bytes().all(|byte| byte == b'!' || (b'#'..=b'~').contains(&byte)).then(|| value.to_string())
}

fn last_modified(headers: &HeaderMap) -> Option<String> {
    // RFC 9110 §§8.8.2.2 and 13.1.5: never substitute a date for a weak
    // entity tag. Allow a minute for skew between origin and intermediary clocks.
    if headers.contains_key(ETAG) {
        return None;
    }
    let modified = headers.get(LAST_MODIFIED)?.to_str().ok()?;
    let date = httpdate::parse_http_date(headers.get(DATE)?.to_str().ok()?).ok()?;
    let age = date.duration_since(httpdate::parse_http_date(modified).ok()?).ok()?;
    (age >= Duration::from_secs(60)).then(|| modified.to_owned())
}

fn header_string(headers: &HeaderMap, name: &str) -> Option<String> {
    headers.get(name)?.to_str().ok().map(str::to_string)
}

fn rate_limited(headers: &HeaderMap) -> DownloadFailure {
    DownloadFailure::RateLimited {
        retry_after: header_string(headers, "retry-after"),
        reset: header_string(headers, "x-ratelimit-reset"),
    }
}

fn is_canceled(cancel: &watch::Receiver<bool>) -> bool {
    *cancel.borrow()
}

async fn wait_canceled(cancel: &mut watch::Receiver<bool>) {
    if is_canceled(cancel) {
        return;
    }
    while cancel.changed().await.is_ok() {
        if is_canceled(cancel) {
            return;
        }
    }
    std::future::pending::<()>().await;
}

async fn wait_step<T>(
    step: impl std::future::Future<Output = T>,
    cancel: &mut watch::Receiver<bool>,
    timeout: Duration,
    timeout_message: String,
) -> Result<T, StepError> {
    tokio::select! {
        biased;
        _ = wait_canceled(cancel) => Err(StepError::Canceled),
        result = tokio::time::timeout(timeout, step) => {
            result.map_err(|_| StepError::TimedOut(timeout_message))
        }
    }
}

async fn sleep_or_cancel(duration: Duration, cancel: &mut watch::Receiver<bool>) -> Result<(), DownloadFailure> {
    tokio::select! {
        biased;
        _ = wait_canceled(cancel) => Err(DownloadFailure::Canceled),
        _ = tokio::time::sleep(duration) => Ok(()),
    }
}

fn retry_delay(attempt: usize) -> Duration {
    let multiplier = 1_u32 << attempt.saturating_sub(1).min(4) as u32;
    RETRY_BASE_DELAY.saturating_mul(multiplier)
}

fn resume_url_identity(url: &str) -> &str {
    let end = url.find(['?', '#']).unwrap_or(url.len());
    &url[..end]
}

fn remove_resume_dir(dir: &Path) -> std::io::Result<()> {
    retry_transient_lock(&TRANSIENT_LOCK_RETRY_DELAYS, || match fs::symlink_metadata(dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => fs::remove_file(dir),
        Ok(_) => fs::remove_dir_all(dir),
    })
}

fn clear_resume_dir(dir: &Path) -> Result<(), ResumableDownloadError> {
    remove_resume_dir(dir).map_err(|error| {
        ResumableDownloadError::Other(format!("Failed to clear update resume data ({}): {error}", dir.display()))
    })
}

async fn clear_resume_dir_async(dir: &Path) -> Result<(), ResumableDownloadError> {
    let dir = dir.to_path_buf();
    tokio::task::spawn_blocking(move || clear_resume_dir(&dir))
        .await
        .map_err(|error| ResumableDownloadError::Other(format!("Failed to clear update resume data: {error}")))?
}

async fn cleanup_after_success(dir: &Path) {
    let dir = dir.to_path_buf();
    let display = dir.clone();
    match tokio::task::spawn_blocking(move || remove_resume_dir(&dir)).await {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            eprintln!("[DBX downloader] failed to clear update resume data ({}): {error}", display.display())
        }
        Err(error) => eprintln!(
            "[DBX downloader] failed to clear update resume data ({}): task failed: {error}",
            display.display()
        ),
    }
}

async fn create_resume_dir_async(dir: &Path) -> Result<(), ResumableDownloadError> {
    let display = dir.to_path_buf();
    let dir = dir.to_path_buf();
    tokio::task::spawn_blocking(move || fs::create_dir_all(&dir))
        .await
        .map_err(|error| ResumableDownloadError::Other(format!("Failed to create update resume directory: {error}")))?
        .map_err(|error| {
            ResumableDownloadError::Other(format!(
                "Failed to create update resume directory ({}): {error}",
                display.display()
            ))
        })
}

async fn open_part_append_async(path: &Path) -> std::io::Result<tokio::fs::File> {
    tokio::fs::OpenOptions::new().create(true).append(true).open(path).await
}

async fn create_new_part_async(path: &Path) -> std::io::Result<tokio::fs::File> {
    tokio::fs::OpenOptions::new().create(true).truncate(true).write(true).open(path).await
}

fn write_state(dir: &Path, state: &ResumeState) -> Result<(), ResumableDownloadError> {
    let data = serde_json::to_vec(state)
        .map_err(|error| ResumableDownloadError::Other(format!("Failed to serialize update resume state: {error}")))?;
    let tmp = dir.join(format!("{RESUME_STATE_FILE}.tmp"));
    let state_path = dir.join(RESUME_STATE_FILE);
    fs::write(&tmp, data).and_then(|_| fs::rename(&tmp, &state_path)).map_err(|error| {
        let _ = fs::remove_file(&tmp);
        ResumableDownloadError::Other(format!(
            "Failed to write update resume state ({}): {error}",
            state_path.display()
        ))
    })
}

async fn write_state_async(dir: PathBuf, state: ResumeState) -> Result<(), ResumableDownloadError> {
    tokio::task::spawn_blocking(move || write_state(&dir, &state))
        .await
        .map_err(|error| ResumableDownloadError::Other(format!("Failed to write update resume state: {error}")))?
}

fn load_state(dir: &Path) -> Option<ResumeState> {
    let state_path = dir.join(RESUME_STATE_FILE);
    let metadata = fs::symlink_metadata(&state_path).ok()?;
    if !metadata.file_type().is_file() || metadata.len() > MAX_STATE_BYTES {
        return None;
    }
    let bytes = fs::read(&state_path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Loads a resumable state and validates it against the current request and the part files on
/// disk. Invalid or stale state is removed so the caller starts from zero. URLs are compared by
/// their path identity so a rotated signed query does not discard resumable bytes.
fn load_resume_state(
    resume_dir: &Path,
    resume_key: &str,
    url: &str,
    chunk_size: u64,
    max_bytes: u64,
) -> Result<Option<(ResumeState, Vec<u64>)>, ResumableDownloadError> {
    let state_path = resume_dir.join(RESUME_STATE_FILE);
    match fs::symlink_metadata(&state_path) {
        Ok(metadata) if !metadata.file_type().is_file() || metadata.len() > MAX_STATE_BYTES => {
            clear_resume_dir(resume_dir)?;
            return Ok(None);
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(ResumableDownloadError::Other(format!(
                "Failed to inspect update resume state ({}): {error}",
                state_path.display()
            )))
        }
    }
    let Some(mut state) = load_state(resume_dir) else {
        clear_resume_dir(resume_dir)?;
        return Ok(None);
    };
    // Trying a fallback mirror while offline must not destroy the previous
    // mirror's checkpoint. Only replace it once the new source responds.
    if state.asset_key == resume_key && resume_url_identity(&state.url) != resume_url_identity(url) {
        return Ok(None);
    }
    let valid = state.schema_version == RESUME_SCHEMA_VERSION
        && state.asset_key == resume_key
        && state.chunk_size == chunk_size
        && state.chunk_size > 0
        && state.total > 0
        && state.total <= max_bytes
        && state.chunk_count == state.total.div_ceil(state.chunk_size)
        && (state.strong_etag.is_some() || state.last_modified.is_some());
    if !valid {
        clear_resume_dir(resume_dir)?;
        return Ok(None);
    }
    // Keep the latest signed URL from the current request; the persisted URL may carry an
    // expired query signature while the asset path, length and validators are unchanged.
    state.url = url.to_string();

    let mut lengths = vec![0_u64; state.chunk_count as usize];
    let entries = match fs::read_dir(resume_dir) {
        Ok(entries) => entries,
        Err(error) => {
            return Err(ResumableDownloadError::Other(format!(
                "Failed to read update resume directory ({}): {error}",
                resume_dir.display()
            )))
        }
    };
    let mut invalid = false;
    for entry in entries {
        let Ok(entry) = entry else {
            invalid = true;
            break;
        };
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            invalid = true;
            break;
        };
        if name == RESUME_STATE_FILE {
            continue;
        }
        let Some(index_text) = name.strip_prefix("part-") else {
            invalid = true;
            break;
        };
        let Ok(index) = index_text.parse::<u64>() else {
            invalid = true;
            break;
        };
        if index >= state.chunk_count || !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            invalid = true;
            break;
        }
        let Ok(metadata) = entry.metadata() else {
            invalid = true;
            break;
        };
        let expected = part_length(state.total, state.chunk_size, index);
        if metadata.len() > expected {
            invalid = true;
            break;
        }
        lengths[index as usize] = metadata.len();
    }
    if invalid {
        clear_resume_dir(resume_dir)?;
        return Ok(None);
    }
    Ok(Some((state, lengths)))
}

async fn load_resume_state_async(
    resume_dir: PathBuf,
    resume_key: String,
    url: String,
    chunk_size: u64,
    max_bytes: u64,
) -> Result<Option<(ResumeState, Vec<u64>)>, ResumableDownloadError> {
    tokio::task::spawn_blocking(move || load_resume_state(&resume_dir, &resume_key, &url, chunk_size, max_bytes))
        .await
        .map_err(|error| ResumableDownloadError::Other(format!("Failed to load update resume state: {error}")))?
}

fn assemble_parts(dir: &Path, state: &ResumeState) -> Result<Vec<u8>, String> {
    let total = usize::try_from(state.total)
        .map_err(|_| format!("Update package is too large to assemble in memory: {} bytes", state.total))?;
    let mut bytes = Vec::with_capacity(total);
    for index in 0..state.chunk_count {
        let path = part_path(dir, index);
        let expected = part_length(state.total, state.chunk_size, index);
        let metadata = fs::symlink_metadata(&path)
            .map_err(|error| format!("Failed to inspect update part ({}): {error}", path.display()))?;
        if !metadata.file_type().is_file() || metadata.len() != expected {
            return Err(format!("Update part has an unexpected size: {}", path.display()));
        }
        let mut file =
            File::open(&path).map_err(|error| format!("Failed to open update part ({}): {error}", path.display()))?;
        let mut part = vec![0_u8; expected as usize];
        file.read_exact(&mut part)
            .map_err(|error| format!("Failed to read update part ({}): {error}", path.display()))?;
        bytes.extend_from_slice(&part);
    }
    if bytes.len() as u64 != state.total {
        return Err("Update package size does not match the resume state.".into());
    }
    Ok(bytes)
}

async fn assemble_parts_async(dir: PathBuf, state: ResumeState) -> Result<Vec<u8>, String> {
    tokio::task::spawn_blocking(move || assemble_parts(&dir, &state))
        .await
        .map_err(|error| format!("Failed to assemble update package: {error}"))?
}

fn read_part_lengths(dir: &Path, state: &ResumeState) -> Result<Vec<u64>, DownloadFailure> {
    let mut lengths = vec![0_u64; state.chunk_count as usize];
    for index in 0..state.chunk_count {
        let path = part_path(dir, index);
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.file_type().is_file() => {
                let expected = part_length(state.total, state.chunk_size, index);
                if metadata.len() > expected {
                    return Err(DownloadFailure::Restart);
                }
                lengths[index as usize] = metadata.len();
            }
            Ok(_) => return Err(DownloadFailure::Restart),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(DownloadFailure::Fatal(format!(
                    "Failed to inspect update part ({}): {error}",
                    path.display()
                )))
            }
        }
    }
    Ok(lengths)
}

async fn read_part_lengths_async(dir: &Path, state: &ResumeState) -> Result<Vec<u64>, DownloadFailure> {
    let dir = dir.to_path_buf();
    let state = state.clone();
    tokio::task::spawn_blocking(move || read_part_lengths(&dir, &state))
        .await
        .map_err(|error| DownloadFailure::Fatal(format!("Failed to inspect update parts: {error}")))?
}

// Tokio file writes can still be pending after write_all. Publish progress
// and observe offsets only once the write (including any error) has finished.
async fn write_part_chunk(file: &mut (impl tokio::io::AsyncWrite + Unpin), chunk: &[u8]) -> std::io::Result<()> {
    file.write_all(chunk).await?;
    file.flush().await
}

async fn download_part(
    client: reqwest::Client,
    url: String,
    label: String,
    state: ResumeState,
    index: u64,
    part_path: PathBuf,
    mut cancel: watch::Receiver<bool>,
    semaphore: Arc<Semaphore>,
    progress: mpsc::UnboundedSender<u64>,
    stall_timeout: Duration,
) -> Result<(), DownloadFailure> {
    let expected = part_length(state.total, state.chunk_size, index);
    let part_start = index.saturating_mul(state.chunk_size);
    let part_end = part_start + expected - 1;
    let mut file = open_part_append_async(&part_path).await.map_err(|error| {
        DownloadFailure::Fatal(format!("Failed to open update part ({}): {error}", part_path.display()))
    })?;
    let mut last_error = String::new();
    let mut attempt = 1_usize;
    let mut requests = 0_usize;

    while attempt <= PART_ATTEMPTS && requests < PART_MAX_REQUESTS {
        requests += 1;
        if is_canceled(&cancel) {
            return Err(DownloadFailure::Canceled);
        }
        let have = file
            .metadata()
            .await
            .map_err(|error| DownloadFailure::Fatal(format!("Failed to inspect update part: {error}")))?
            .len();
        if have == expected {
            return Ok(());
        }
        if have > expected {
            return Err(DownloadFailure::Restart);
        }
        let permit = tokio::select! {
            biased;
            _ = wait_canceled(&mut cancel) => return Err(DownloadFailure::Canceled),
            permit = Arc::clone(&semaphore).acquire_owned() => permit.map_err(|error| {
                DownloadFailure::Fatal(format!("Update download worker stopped: {error}"))
            })?,
        };
        let request_start = part_start + have;
        let mut request = client
            .get(&url)
            .header(RANGE, format!("bytes={request_start}-{part_end}"))
            .header(ACCEPT_ENCODING, "identity");
        if let Some(etag) = &state.strong_etag {
            request = request.header(IF_RANGE, etag);
        } else if let Some(modified) = &state.last_modified {
            request = request.header(IF_RANGE, modified);
        }
        let mut response = match wait_step(
            request.send(),
            &mut cancel,
            stall_timeout,
            format!("Connection stalled while downloading {label}"),
        )
        .await
        {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => {
                last_error = format!("Failed to download {label}: {error}");
                drop(permit);
                if attempt < PART_ATTEMPTS {
                    sleep_or_cancel(retry_delay(attempt), &mut cancel).await?;
                    attempt += 1;
                    continue;
                }
                break;
            }
            Err(StepError::Canceled) => return Err(DownloadFailure::Canceled),
            Err(StepError::TimedOut(message)) => {
                last_error = message;
                drop(permit);
                if attempt < PART_ATTEMPTS {
                    sleep_or_cancel(retry_delay(attempt), &mut cancel).await?;
                    attempt += 1;
                    continue;
                }
                break;
            }
        };

        let status = response.status();
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(rate_limited(response.headers()));
        }
        if status == reqwest::StatusCode::PARTIAL_CONTENT {
            // Continue below.
        } else if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE || status == reqwest::StatusCode::OK {
            // The resource changed under a conditional range, or the server stopped honoring ranges.
            return Err(DownloadFailure::Restart);
        } else if status == reqwest::StatusCode::REQUEST_TIMEOUT || status.is_server_error() {
            last_error = format!("Failed to download {label}: HTTP {status}");
            drop(permit);
            if attempt < PART_ATTEMPTS {
                sleep_or_cancel(retry_delay(attempt), &mut cancel).await?;
                attempt += 1;
                continue;
            }
            break;
        } else {
            return Err(DownloadFailure::Fatal(format!("Failed to download {label}: HTTP {status}")));
        }

        let Some(range) = parse_content_range(response.headers()) else {
            return Err(DownloadFailure::Restart);
        };
        if range.start != request_start || range.total != state.total || range.end < range.start || range.end > part_end
        {
            return Err(DownloadFailure::Restart);
        }
        if let Some(saved) = &state.strong_etag {
            if strong_etag(response.headers()).as_deref() != Some(saved.as_str()) {
                return Err(DownloadFailure::Restart);
            }
        } else if let Some(saved) = &state.last_modified {
            if last_modified(response.headers()).as_deref() != Some(saved.as_str()) {
                return Err(DownloadFailure::Restart);
            }
        }
        let response_len = range.end - range.start + 1;
        if response.content_length().is_some_and(|length| length != response_len) {
            return Err(DownloadFailure::Restart);
        }

        let mut received = 0_u64;
        let mut stream_error = None;
        loop {
            let chunk = match wait_step(
                response.chunk(),
                &mut cancel,
                stall_timeout,
                format!("Download stalled: no data received from {label}"),
            )
            .await
            {
                Ok(Ok(Some(chunk))) => chunk,
                Ok(Ok(None)) => break,
                Ok(Err(error)) => {
                    stream_error = Some(format!("Failed while downloading {label}: {error}"));
                    break;
                }
                Err(StepError::Canceled) => return Err(DownloadFailure::Canceled),
                Err(StepError::TimedOut(message)) => {
                    stream_error = Some(message);
                    break;
                }
            };
            if received.saturating_add(chunk.len() as u64) > response_len {
                return Err(DownloadFailure::Restart);
            }
            write_part_chunk(&mut file, &chunk).await.map_err(|error| {
                DownloadFailure::Fatal(format!("Failed to write update part ({}): {error}", part_path.display()))
            })?;
            received += chunk.len() as u64;
            let _ = progress.send(chunk.len() as u64);
        }
        let have_after = file
            .metadata()
            .await
            .map_err(|error| DownloadFailure::Fatal(format!("Failed to inspect update part: {error}")))?
            .len();
        if have_after == expected {
            return Ok(());
        }
        let short_range_progress = stream_error.is_none() && range.end < part_end && have_after > have;
        last_error = stream_error
            .unwrap_or_else(|| format!("Update download from {label} ended early ({have_after}/{expected} bytes)."));
        drop(permit);
        if short_range_progress {
            // A server capped this Range response below the requested part end. The bytes made
            // progress, so continue from the new offset without burning an attempt.
            continue;
        }
        if attempt < PART_ATTEMPTS {
            sleep_or_cancel(retry_delay(attempt), &mut cancel).await?;
            attempt += 1;
        } else {
            break;
        }
    }
    Err(DownloadFailure::Fatal(format!("{last_error} (part {index} failed after {requests} request(s))")))
}

async fn execute_chunks(
    client: &reqwest::Client,
    config: &ResumableDownloadConfig<'_>,
    state: &ResumeState,
    part_lengths: Vec<u64>,
    mut cancel: watch::Receiver<bool>,
    on_progress: &mut impl FnMut(u64, Option<u64>),
) -> Result<Vec<u8>, DownloadFailure> {
    let initial_downloaded: u64 = part_lengths.iter().sum();
    let pending: Vec<u64> = (0..state.chunk_count)
        .filter(|index| part_lengths[*index as usize] < part_length(state.total, state.chunk_size, *index))
        .collect();
    if pending.is_empty() {
        let bytes = assemble_parts_async(config.resume_dir.to_path_buf(), state.clone())
            .await
            .map_err(DownloadFailure::Fatal)?;
        cleanup_after_success(config.resume_dir).await;
        on_progress(bytes.len() as u64, Some(state.total));
        return Ok(bytes);
    }

    on_progress(initial_downloaded, Some(state.total));
    let semaphore = Arc::new(Semaphore::new(config.parallelism.max(1)));
    let (progress_tx, mut progress_rx) = mpsc::unbounded_channel::<u64>();
    let mut tasks = JoinSet::new();
    let (stop_workers, worker_cancel) = watch::channel(false);
    for index in &pending {
        let progress = progress_tx.clone();
        let semaphore = Arc::clone(&semaphore);
        let cancel = worker_cancel.clone();
        let client = client.clone();
        let url = state.url.clone();
        let label = config.label.to_string();
        let state = state.clone();
        let path = part_path(config.resume_dir, *index);
        let stall_timeout = config.stall_timeout;
        let index = *index;
        tasks.spawn(async move {
            download_part(client, url, label, state, index, path, cancel, semaphore, progress, stall_timeout).await
        });
    }
    drop(progress_tx);

    let mut downloaded = initial_downloaded;
    let mut completed = 0_usize;
    let mut progress_open = true;
    let mut failed = None;
    while completed < pending.len() {
        tokio::select! {
            biased;
            _ = wait_canceled(&mut cancel) => {
                failed = Some(DownloadFailure::Canceled);
                break;
            }
            delta = progress_rx.recv(), if progress_open => {
                match delta {
                    Some(delta) => {
                        downloaded = downloaded.saturating_add(delta);
                        on_progress(downloaded, Some(state.total));
                    }
                    None => progress_open = false,
                }
            }
            joined = tasks.join_next() => {
                match joined {
                    Some(Ok(Ok(()))) => completed += 1,
                    Some(Ok(Err(failure))) => {
                        failed = Some(failure);
                        break;
                    }
                    Some(Err(error)) => {
                        failed = Some(DownloadFailure::Fatal(format!(
                            "Update download task failed: {error}"
                        )));
                        break;
                    }
                    None => {
                        failed = Some(DownloadFailure::Fatal(
                            "Update download tasks ended unexpectedly.".into(),
                        ));
                        break;
                    }
                }
            }
        }
    }
    if let Some(failure) = failed {
        // Do not abort a worker in the middle of a file write. Cancel network
        // waits, then let every writer finish before another attempt uses the directory.
        stop_workers.send_replace(true);
        while tasks.join_next().await.is_some() {}
        return Err(failure);
    }
    while let Ok(delta) = progress_rx.try_recv() {
        downloaded = downloaded.saturating_add(delta);
        on_progress(downloaded, Some(state.total));
    }
    let bytes = match assemble_parts_async(config.resume_dir.to_path_buf(), state.clone()).await {
        Ok(bytes) => bytes,
        Err(_) => return Err(DownloadFailure::Restart),
    };
    cleanup_after_success(config.resume_dir).await;
    on_progress(bytes.len() as u64, Some(bytes.len() as u64));
    Ok(bytes)
}

async fn stream_full_response(
    mut response: reqwest::Response,
    config: &ResumableDownloadConfig<'_>,
    cancel: &mut watch::Receiver<bool>,
    on_progress: &mut impl FnMut(u64, Option<u64>),
) -> Result<Vec<u8>, ResumableDownloadError> {
    let total = response.content_length();
    if total.is_some_and(|total| total > config.max_bytes) {
        return Err(ResumableDownloadError::Other(format!(
            "Update asset exceeds the {} byte limit.",
            config.max_bytes
        )));
    }
    on_progress(0, total);
    let mut bytes = Vec::with_capacity(total.unwrap_or(0).min(config.max_bytes) as usize);
    loop {
        let chunk = match wait_step(
            response.chunk(),
            cancel,
            config.stall_timeout,
            format!("Download stalled: no data received from {}", config.label),
        )
        .await
        {
            Ok(Ok(Some(chunk))) => chunk,
            Ok(Ok(None)) => break,
            Ok(Err(error)) => {
                return Err(ResumableDownloadError::Other(format!(
                    "Failed while downloading {}: {error}",
                    config.label
                )))
            }
            Err(StepError::Canceled) => return Err(ResumableDownloadError::Canceled),
            Err(StepError::TimedOut(message)) => return Err(ResumableDownloadError::Other(message)),
        };
        if bytes.len().saturating_add(chunk.len()) > config.max_bytes as usize {
            return Err(ResumableDownloadError::Other(format!(
                "Update asset exceeds the {} byte limit.",
                config.max_bytes
            )));
        }
        bytes.extend_from_slice(&chunk);
        on_progress(bytes.len() as u64, total);
    }
    let final_total = total.unwrap_or(bytes.len() as u64);
    on_progress(bytes.len() as u64, Some(final_total));
    Ok(bytes)
}

/// Downloads an update asset with parallel byte ranges and persistent resume support.
///
/// Progress is reported as `(downloaded, total)` including bytes restored from the resume state.
/// A server without range support falls back to a single streamed request.
pub async fn resumable_download_bytes(
    client: &reqwest::Client,
    config: ResumableDownloadConfig<'_>,
    mut cancel: watch::Receiver<bool>,
    mut on_progress: impl FnMut(u64, Option<u64>),
) -> Result<Vec<u8>, ResumableDownloadError> {
    if config.chunk_size == 0 || config.max_bytes == 0 {
        return Err(ResumableDownloadError::Other("Invalid update download configuration.".into()));
    }
    let mut restarted = false;
    let mut request_full = false;
    loop {
        if is_canceled(&cancel) {
            return Err(ResumableDownloadError::Canceled);
        }

        let loaded = load_resume_state_async(
            config.resume_dir.to_path_buf(),
            config.resume_key.to_string(),
            config.url.to_string(),
            config.chunk_size,
            config.max_bytes,
        )
        .await?;
        if let Some((state, lengths)) = loaded {
            let all_complete = (0..state.chunk_count)
                .all(|index| lengths[index as usize] == part_length(state.total, state.chunk_size, index));
            if all_complete {
                match assemble_parts_async(config.resume_dir.to_path_buf(), state.clone()).await {
                    Ok(bytes) => {
                        cleanup_after_success(config.resume_dir).await;
                        on_progress(bytes.len() as u64, Some(state.total));
                        return Ok(bytes);
                    }
                    Err(_) => {
                        clear_resume_dir_async(config.resume_dir).await?;
                        if restarted {
                            return Err(ResumableDownloadError::Other(
                                "Failed to assemble the resumed update package.".into(),
                            ));
                        }
                        restarted = true;
                        continue;
                    }
                }
            }
            let downloaded: u64 = lengths.iter().sum();
            on_progress(downloaded, Some(state.total));
            match execute_chunks(client, &config, &state, lengths, cancel.clone(), &mut on_progress).await {
                Ok(bytes) => return Ok(bytes),
                Err(DownloadFailure::Restart) => {
                    clear_resume_dir_async(config.resume_dir).await?;
                    if restarted {
                        return Err(DownloadFailure::Restart.into_error());
                    }
                    restarted = true;
                    continue;
                }
                Err(failure) => return Err(failure.into_error()),
            }
        }

        let initial_range_end = config.chunk_size - 1;
        let mut request = client.get(config.url).header(ACCEPT_ENCODING, "identity");
        if !request_full {
            request = request.header(RANGE, format!("bytes=0-{initial_range_end}"));
        }
        let mut response = match wait_step(
            request.send(),
            &mut cancel,
            config.stall_timeout,
            format!("Connection stalled while connecting to {}", config.url),
        )
        .await
        {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => {
                return Err(ResumableDownloadError::Other(format!("Failed to request {}: {error}", config.url)))
            }
            Err(StepError::Canceled) => return Err(ResumableDownloadError::Canceled),
            Err(StepError::TimedOut(message)) => return Err(ResumableDownloadError::Other(message)),
        };
        let status = response.status();
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(ResumableDownloadError::RateLimited {
                retry_after: header_string(response.headers(), "retry-after"),
                reset: header_string(response.headers(), "x-ratelimit-reset"),
            });
        }
        if status == reqwest::StatusCode::OK {
            // Range is not supported (or was ignored). Keep the previous single-stream behavior.
            let bytes = stream_full_response(response, &config, &mut cancel, &mut on_progress).await?;
            cleanup_after_success(config.resume_dir).await;
            return Ok(bytes);
        }
        if request_full || status != reqwest::StatusCode::PARTIAL_CONTENT {
            return Err(ResumableDownloadError::Other(format!("Failed to download {}: HTTP {status}", config.label)));
        }

        let Some(range) = parse_content_range(response.headers()) else {
            return Err(ResumableDownloadError::Other(format!(
                "Failed to download {}: invalid Content-Range for range request",
                config.label
            )));
        };
        if range.start != 0 || range.total == 0 || range.total > config.max_bytes {
            return Err(ResumableDownloadError::Other(format!(
                "Failed to download {}: invalid Content-Range for range request",
                config.label
            )));
        }
        let initial_expected_end = part_length(range.total, config.chunk_size, 0) - 1;
        if range.end > initial_expected_end {
            return Err(ResumableDownloadError::Other(format!(
                "Failed to download {}: server returned more bytes than requested",
                config.label
            )));
        }
        let state = ResumeState {
            schema_version: RESUME_SCHEMA_VERSION,
            asset_key: config.resume_key.to_string(),
            url: config.url.to_string(),
            total: range.total,
            chunk_size: config.chunk_size,
            chunk_count: range.total.div_ceil(config.chunk_size),
            strong_etag: strong_etag(response.headers()),
            last_modified: last_modified(response.headers()),
        };
        // RFC 9110 §15.3.7.3: separate responses can only be combined
        // with a shared strong validator, even within a single attempt.
        if state.strong_etag.is_none() && state.last_modified.is_none() {
            request_full = true;
            continue;
        }
        clear_resume_dir_async(config.resume_dir).await?;
        create_resume_dir_async(config.resume_dir).await?;
        write_state_async(config.resume_dir.to_path_buf(), state.clone()).await?;

        let part_path = part_path(config.resume_dir, 0);
        let mut file = create_new_part_async(&part_path).await.map_err(|error| {
            ResumableDownloadError::Other(format!("Failed to create update part ({}): {error}", part_path.display()))
        })?;
        let response_len = range.end - range.start + 1;
        let mut received = 0_u64;
        loop {
            let chunk = match wait_step(
                response.chunk(),
                &mut cancel,
                config.stall_timeout,
                format!("Download stalled: no data received from {}", config.label),
            )
            .await
            {
                Ok(Ok(Some(chunk))) => chunk,
                Ok(Ok(None)) => break,
                // The retry loop below resumes this part from the bytes already written.
                Ok(Err(_)) => break,
                Err(StepError::Canceled) => return Err(ResumableDownloadError::Canceled),
                Err(StepError::TimedOut(_)) => break,
            };
            if received.saturating_add(chunk.len() as u64) > response_len {
                return Err(ResumableDownloadError::Other(format!(
                    "Failed to download {}: server returned more bytes than requested",
                    config.label
                )));
            }
            write_part_chunk(&mut file, &chunk).await.map_err(|error| {
                ResumableDownloadError::Other(format!("Failed to write update part ({}): {error}", part_path.display()))
            })?;
            received += chunk.len() as u64;
            on_progress(received, Some(state.total));
        }
        drop(file);

        let lengths = read_part_lengths_async(config.resume_dir, &state).await.map_err(DownloadFailure::into_error)?;
        match execute_chunks(client, &config, &state, lengths, cancel.clone(), &mut on_progress).await {
            Ok(bytes) => return Ok(bytes),
            Err(DownloadFailure::Restart) => {
                clear_resume_dir_async(config.resume_dir).await?;
                if restarted {
                    return Err(DownloadFailure::Restart.into_error());
                }
                restarted = true;
                continue;
            }
            Err(failure) => return Err(failure.into_error()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        clear_resume_dir, resumable_download_bytes, write_state, ResumableDownloadConfig, ResumableDownloadError,
        ResumeState, RESUME_SCHEMA_VERSION,
    };
    use std::{
        fs,
        io::{Read, Write},
        net::{Shutdown, TcpListener, TcpStream},
        path::{Path, PathBuf},
        sync::mpsc,
        thread,
        time::{Duration, Instant},
    };
    use tokio::sync::watch;

    const STALL: Duration = Duration::from_secs(2);

    fn temp_resume_dir(name: &str) -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT_ID: AtomicU64 = AtomicU64::new(0);
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("dbx-resume-test-{name}-{}-{nanos}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn config<'a>(
        url: &'a str,
        dir: &'a Path,
        key: &'a str,
        max_bytes: u64,
        chunk_size: u64,
    ) -> ResumableDownloadConfig<'a> {
        ResumableDownloadConfig {
            url,
            label: "test package",
            max_bytes,
            resume_dir: dir,
            resume_key: key,
            chunk_size,
            parallelism: 2,
            stall_timeout: STALL,
        }
    }

    fn read_request(stream: &mut TcpStream) -> String {
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut request = Vec::new();
        let mut buffer = [0_u8; 1024];
        while !request.windows(4).any(|window| window == b"\r\n\r\n") {
            let read = stream.read(&mut buffer).unwrap();
            assert_ne!(read, 0, "client closed before sending complete headers");
            request.extend_from_slice(&buffer[..read]);
        }
        String::from_utf8(request).unwrap()
    }

    fn header_value(request: &str, name: &str) -> Option<String> {
        let prefix = format!("{}: ", name.to_ascii_lowercase());
        request.lines().find_map(|line| {
            let lower = line.to_ascii_lowercase();
            lower.strip_prefix(&prefix).map(|value| value.trim().to_string())
        })
    }

    fn spawn_server(
        expected_requests: usize,
        handler: impl Fn(usize, &str) -> Vec<u8> + Send + 'static,
    ) -> (String, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let handle = thread::spawn(move || {
            let mut requests = Vec::new();
            let deadline = Instant::now() + Duration::from_secs(15);
            while requests.len() < expected_requests && Instant::now() < deadline {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let request = read_request(&mut stream);
                        let reply = handler(requests.len(), &request);
                        let _ = stream.write_all(&reply);
                        let _ = stream.flush();
                        let _ = stream.shutdown(Shutdown::Both);
                        requests.push(request);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("test server accept failed: {error}"),
                }
            }
            requests
        });
        (format!("http://{address}/asset"), handle)
    }

    fn parse_requested_range(request: &str, total: usize) -> (usize, usize) {
        let range = header_value(request, "range").expect("range header");
        let (start, end) = range.strip_prefix("bytes=").unwrap().split_once('-').unwrap();
        let start = start.parse::<usize>().unwrap();
        let end = end.parse::<usize>().unwrap().min(total - 1);
        (start, end)
    }

    fn partial_response(payload: &[u8], start: usize, end: usize, etag: &str) -> Vec<u8> {
        let body = &payload[start..=end];
        let mut response = format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{}\r\nContent-Length: {}\r\nETag: {etag}\r\nConnection: close\r\n\r\n",
            payload.len(),
            body.len()
        )
        .into_bytes();
        response.extend_from_slice(body);
        response
    }

    fn full_response(payload: &[u8], etag: &str) -> Vec<u8> {
        let mut response = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nETag: {etag}\r\nConnection: close\r\n\r\n",
            payload.len()
        )
        .into_bytes();
        response.extend_from_slice(payload);
        response
    }

    #[tokio::test]
    async fn failed_mirror_probes_keep_the_original_checkpoint() {
        let dir = temp_resume_dir("offline-mirrors");
        fs::create_dir_all(&dir).unwrap();
        let (url, original) = spawn_server(1, |_, request| {
            assert_eq!(header_value(request, "range").as_deref(), Some("bytes=4-9"));
            partial_response(b"0123456789", 4, 9, "\"v1\"")
        });
        let state = ResumeState {
            schema_version: RESUME_SCHEMA_VERSION,
            asset_key: "installer:stable:test".into(),
            url: url.clone(),
            total: 10,
            chunk_size: 10,
            chunk_count: 1,
            strong_etag: Some("\"v1\"".into()),
            last_modified: None,
        };
        write_state(&dir, &state).unwrap();
        fs::write(dir.join("part-000000"), b"0123").unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        for reply in [
            b"HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".as_slice(),
            b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nshort".as_slice(),
        ] {
            let (fallback, server) = spawn_server(1, move |_, _| reply.to_vec());
            let result = resumable_download_bytes(
                &client,
                config(&fallback, &dir, &state.asset_key, 1024, 10),
                cancel_rx.clone(),
                |_, _| {},
            )
            .await;
            assert!(result.is_err());
            assert_eq!(server.join().unwrap().len(), 1);
            assert_eq!(fs::read(dir.join("part-000000")).unwrap(), b"0123");
        }
        let bytes =
            resumable_download_bytes(&client, config(&url, &dir, &state.asset_key, 1024, 10), cancel_rx, |_, _| {})
                .await
                .unwrap();
        assert_eq!(original.join().unwrap().len(), 1);
        assert_eq!(bytes, b"0123456789");
        assert!(!dir.exists());
    }

    #[tokio::test]
    async fn unvalidated_ranges_use_one_whole_response_even_when_the_length_does_not_change() {
        for headers in [
            "",
            "ETag: malformed\r\n",
            "Last-Modified: Wed, 21 Oct 2015 07:28:00 GMT\r\nDate: Wed, 21 Oct 2015 07:28:00 GMT\r\n",
            "ETag: W/\"v1\"\r\nLast-Modified: Wed, 21 Oct 2015 07:28:00 GMT\r\nDate: Wed, 21 Oct 2015 08:28:00 GMT\r\n",
        ] {
            let dir = temp_resume_dir("no-validator");
            let (url, server) = spawn_server(2, move |index, request| {
                if index == 0 {
                    return format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-3/8\r\n{headers}Content-Length: 4\r\nConnection: close\r\n\r\nAAAA").into_bytes();
                }
                assert!(header_value(request, "range").is_none());
                assert!(header_value(request, "if-range").is_none());
                full_response(b"BBBBBBBB", "\"v2\"")
            });
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let (_, cancel_rx) = watch::channel(false);
            let bytes = resumable_download_bytes(
                &client,
                config(&url, &dir, "portable:stable:test", 1024, 4),
                cancel_rx,
                |_, _| {},
            )
            .await
            .unwrap();
            assert_eq!(server.join().unwrap().len(), 2);
            assert_eq!(bytes, b"BBBBBBBB");
            assert!(!dir.exists());
        }
    }

    #[tokio::test]
    async fn a_strong_last_modified_date_still_allows_conditional_ranges() {
        let dir = temp_resume_dir("date-validator");
        let (url, server) = spawn_server(2, |index, request| {
            if index == 1 {
                assert_eq!(header_value(request, "if-range").as_deref(), Some("wed, 21 oct 2015 07:28:00 gmt"));
            }
            let (start, end) = parse_requested_range(request, 8);
            format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/8\r\nDate: Wed, 21 Oct 2015 07:30:00 GMT\r\nLast-Modified: Wed, 21 Oct 2015 07:28:00 GMT\r\nContent-Length: 4\r\nConnection: close\r\n\r\n{}", &"01234567"[start..=end]).into_bytes()
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        let bytes = resumable_download_bytes(
            &client,
            config(&url, &dir, "installer:stable:test", 1024, 4),
            cancel_rx,
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(server.join().unwrap().len(), 2);
        assert_eq!(bytes, b"01234567");
        assert!(!dir.exists());
    }

    #[tokio::test]
    async fn part_writes_surface_flush_failures_before_reporting_progress() {
        // The buffer accepts the bytes immediately, but flushing to the
        // read-only file fails. An unchecked last write would look successful.
        let path = temp_resume_dir("flush-error");
        fs::write(&path, b"old").unwrap();
        let file = tokio::fs::File::open(&path).await.unwrap();
        let mut writer = tokio::io::BufWriter::new(file);
        let result = super::write_part_chunk(&mut writer, b"new").await;
        assert!(result.is_err());
        drop(writer);
        assert_eq!(fs::read(&path).unwrap(), b"old");
        fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn downloads_parallel_ranges_and_cleans_resume_dir() {
        let payload: Vec<u8> = (0..50_u8).collect();
        let dir = temp_resume_dir("parallel");
        let body = payload.clone();
        let (url, server) = spawn_server(5, move |_, request| {
            let (start, end) = parse_requested_range(request, body.len());
            partial_response(&body, start, end, "\"v1\"")
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let progress = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(u64, Option<u64>)>::new()));
        let progress_clone = std::sync::Arc::clone(&progress);
        let (_, cancel_rx) = watch::channel(false);
        let bytes = resumable_download_bytes(
            &client,
            config(&url, &dir, "installer:stable:test", payload.len() as u64, 10),
            cancel_rx,
            move |downloaded, total| progress_clone.lock().unwrap().push((downloaded, total)),
        )
        .await
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(bytes, payload);
        assert!(!dir.exists());
        let mut ranges: Vec<String> = requests.iter().map(|request| header_value(request, "range").unwrap()).collect();
        ranges.sort();
        assert_eq!(ranges, ["bytes=0-9", "bytes=10-19", "bytes=20-29", "bytes=30-39", "bytes=40-49"]);
        assert!(requests
            .iter()
            .all(|request| { header_value(request, "accept-encoding").as_deref() == Some("identity") }));
        assert_eq!(progress.lock().unwrap().last().copied(), Some((50, Some(50))));
    }

    #[tokio::test]
    async fn resumes_from_persisted_parts_and_current_etag() {
        let payload: Vec<u8> = (0..30_u8).collect();
        let dir = temp_resume_dir("resume-parts");
        fs::create_dir_all(&dir).unwrap();
        let state = ResumeState {
            schema_version: RESUME_SCHEMA_VERSION,
            asset_key: "installer:stable:test".into(),
            url: "placeholder".into(),
            total: payload.len() as u64,
            chunk_size: 10,
            chunk_count: 3,
            strong_etag: Some("\"v1\"".into()),
            last_modified: None,
        };
        fs::write(dir.join("part-000000"), &payload[0..10]).unwrap();
        fs::write(dir.join("part-000001"), &payload[10..13]).unwrap();
        let body = payload.clone();
        let (url, server) = spawn_server(2, move |_, request| {
            let (start, end) = parse_requested_range(request, body.len());
            partial_response(&body, start, end, "\"v1\"")
        });
        let mut state = state;
        state.url = url.clone();
        write_state(&dir, &state).unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        let bytes = resumable_download_bytes(
            &client,
            config(&url, &dir, "installer:stable:test", 1024, 10),
            cancel_rx,
            |_, _| {},
        )
        .await
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(bytes, payload);
        assert!(!dir.exists());
        assert_eq!(requests.len(), 2);
        for request in &requests {
            assert_eq!(header_value(request, "if-range").as_deref(), Some("\"v1\""));
        }
        let mut ranges: Vec<String> = requests.iter().map(|request| header_value(request, "range").unwrap()).collect();
        ranges.sort();
        assert_eq!(ranges, ["bytes=13-19", "bytes=20-29"]);
    }

    #[tokio::test]
    async fn resumes_when_the_signed_query_rotates() {
        let payload: Vec<u8> = (0..30_u8).collect();
        let dir = temp_resume_dir("rotated-url");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("part-000000"), &payload[0..10]).unwrap();
        fs::write(dir.join("part-000001"), &payload[10..13]).unwrap();
        let body = payload.clone();
        let (url, server) = spawn_server(2, move |_, request| {
            let (start, end) = parse_requested_range(request, body.len());
            partial_response(&body, start, end, "\"v1\"")
        });
        let old_url = format!("{url}?signature=expired");
        let new_url = format!("{url}?signature=fresh");
        let state = ResumeState {
            schema_version: RESUME_SCHEMA_VERSION,
            asset_key: "installer:stable:test".into(),
            url: old_url,
            total: payload.len() as u64,
            chunk_size: 10,
            chunk_count: 3,
            strong_etag: Some("\"v1\"".into()),
            last_modified: None,
        };
        write_state(&dir, &state).unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        let bytes = resumable_download_bytes(
            &client,
            config(&new_url, &dir, "installer:stable:test", 1024, 10),
            cancel_rx,
            |_, _| {},
        )
        .await
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(bytes, payload);
        assert!(!dir.exists());
        assert_eq!(requests.len(), 2);
        assert!(requests
            .iter()
            .all(|request| request.lines().next().is_some_and(|line| line.contains("signature=fresh"))));
        let mut ranges: Vec<String> = requests.iter().map(|request| header_value(request, "range").unwrap()).collect();
        ranges.sort();
        assert_eq!(ranges, ["bytes=13-19", "bytes=20-29"]);
    }

    #[tokio::test]
    async fn handles_short_partial_content_ranges_without_exhausting_attempts() {
        let payload: Vec<u8> = (0..20_u8).collect();
        let dir = temp_resume_dir("short-ranges");
        let body = payload.clone();
        let (url, server) = spawn_server(10, move |_, request| {
            let (start, requested_end) = parse_requested_range(request, body.len());
            let end = (start + 1).min(requested_end);
            partial_response(&body, start, end, "\"v1\"")
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        let bytes = resumable_download_bytes(
            &client,
            config(&url, &dir, "installer:stable:test", payload.len() as u64, 10),
            cancel_rx,
            |_, _| {},
        )
        .await
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(bytes, payload);
        assert!(!dir.exists());
        assert_eq!(requests.len(), 10);
    }

    #[tokio::test]
    async fn retries_a_stalled_part_after_the_stall_timeout() {
        let payload: Vec<u8> = (0..20_u8).collect();
        let dir = temp_resume_dir("stalled-part");
        let body = payload.clone();
        let (url, server) = spawn_server(3, move |index, request| {
            if index == 1 {
                thread::sleep(Duration::from_millis(2500));
            }
            let (start, end) = parse_requested_range(request, body.len());
            partial_response(&body, start, end, "\"v1\"")
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        let bytes = resumable_download_bytes(
            &client,
            config(&url, &dir, "installer:stable:test", payload.len() as u64, 10),
            cancel_rx,
            |_, _| {},
        )
        .await
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(bytes, payload);
        assert!(!dir.exists());
        assert_eq!(requests.len(), 3);
        let ranges: Vec<String> = requests.iter().map(|request| header_value(request, "range").unwrap()).collect();
        assert_eq!(ranges.iter().filter(|range| range.as_str() == "bytes=10-19").count(), 2);
    }

    #[tokio::test]
    async fn resumes_a_part_after_the_initial_response_is_cut_off() {
        let payload: Vec<u8> = (0..10_u8).collect();
        let dir = temp_resume_dir("cut-off");
        let body = payload.clone();
        let (url, server) = spawn_server(2, move |index, request| {
            if index == 0 {
                let mut response = b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-9/10\r\nContent-Length: 10\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n".to_vec();
                response.extend_from_slice(&body[..4]);
                response
            } else {
                let (start, end) = parse_requested_range(request, body.len());
                partial_response(&body, start, end, "\"v1\"")
            }
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        let bytes = resumable_download_bytes(
            &client,
            config(&url, &dir, "installer:stable:test", 1024, 10),
            cancel_rx,
            |_, _| {},
        )
        .await
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(bytes, payload);
        assert_eq!(requests.len(), 2);
        assert_eq!(header_value(&requests[1], "range").as_deref(), Some("bytes=4-9"));
    }

    #[tokio::test]
    async fn falls_back_to_single_stream_when_range_is_ignored() {
        let payload: Vec<u8> = (0..40_u8).collect();
        let dir = temp_resume_dir("fallback");
        let body = payload.clone();
        let (url, server) = spawn_server(1, move |_, _| full_response(&body, "\"v1\""));
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        let bytes = resumable_download_bytes(
            &client,
            config(&url, &dir, "portable:stable:test", 1024, 10),
            cancel_rx,
            |_, _| {},
        )
        .await
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(bytes, payload);
        assert_eq!(requests.len(), 1);
        assert_eq!(header_value(&requests[0], "range").as_deref(), Some("bytes=0-9"));
        assert!(!dir.exists());
    }

    #[tokio::test]
    async fn restarts_cleanly_when_the_resource_changes_during_resume() {
        let old_payload: Vec<u8> = (0..20_u8).collect();
        let new_payload: Vec<u8> = (100..120_u8).collect();
        let dir = temp_resume_dir("changed");
        fs::create_dir_all(&dir).unwrap();
        let state = ResumeState {
            schema_version: RESUME_SCHEMA_VERSION,
            asset_key: "installer:stable:test".into(),
            url: "placeholder".into(),
            total: 20,
            chunk_size: 10,
            chunk_count: 2,
            strong_etag: Some("\"old\"".into()),
            last_modified: None,
        };
        fs::write(dir.join("part-000000"), &old_payload[0..10]).unwrap();
        let new_body = new_payload.clone();
        let (url, server) = spawn_server(3, move |index, request| match index {
            0 => full_response(&new_body, "\"new\""),
            _ => {
                let (start, end) = parse_requested_range(request, new_body.len());
                partial_response(&new_body, start, end, "\"new\"")
            }
        });
        let mut state = state;
        state.url = url.clone();
        write_state(&dir, &state).unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        let bytes = resumable_download_bytes(
            &client,
            config(&url, &dir, "installer:stable:test", 1024, 10),
            cancel_rx,
            |_, _| {},
        )
        .await
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(bytes, new_payload);
        assert_eq!(requests.len(), 3);
        assert_eq!(header_value(&requests[0], "if-range").as_deref(), Some("\"old\""));
        assert_eq!(header_value(&requests[1], "range").as_deref(), Some("bytes=0-9"));
    }

    #[tokio::test]
    async fn rejects_invalid_content_range_from_fresh_probe() {
        let dir = temp_resume_dir("invalid-range");
        let (url, server) = spawn_server(1, |_, _| {
            b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 5-7/10\r\nContent-Length: 3\r\nConnection: close\r\n\r\nxyz"
                .to_vec()
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        let error = resumable_download_bytes(
            &client,
            config(&url, &dir, "installer:stable:test", 1024, 4),
            cancel_rx,
            |_, _| {},
        )
        .await
        .unwrap_err();
        let _ = server.join().unwrap();
        assert!(error.to_string().contains("Content-Range"), "{error}");
        assert!(!dir.exists());
    }

    #[tokio::test]
    async fn preserves_rate_limit_headers_for_the_caller() {
        let dir = temp_resume_dir("rate-limit");
        let (url, server) = spawn_server(1, |_, _| {
            b"HTTP/1.1 429 Too Many Requests\r\nX-RateLimit-Reset: 59.4s\r\nRetry-After: 3\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec()
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        let error = resumable_download_bytes(
            &client,
            config(&url, &dir, "installer:stable:test", 1024, 10),
            cancel_rx,
            |_, _| {},
        )
        .await
        .unwrap_err();
        let _ = server.join().unwrap();
        match error {
            ResumableDownloadError::RateLimited { retry_after, reset } => {
                assert_eq!(retry_after.as_deref(), Some("3"));
                assert_eq!(reset.as_deref(), Some("59.4s"));
            }
            other => panic!("unexpected error: {other}"),
        }
    }

    #[tokio::test]
    async fn cancellation_wakes_a_stalled_request() {
        let dir = temp_resume_dir("cancel");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (accepted_tx, accepted_rx) = mpsc::channel();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = read_request(&mut stream);
            let _ = accepted_tx.send(());
            thread::sleep(Duration::from_secs(3));
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let task_dir = dir.clone();
        let task = tokio::spawn(async move {
            let url = format!("http://{address}/asset");
            resumable_download_bytes(
                &client,
                config(&url, &task_dir, "installer:stable:test", 1024, 10),
                cancel_rx,
                |_, _| {},
            )
            .await
        });
        tokio::task::spawn_blocking(move || accepted_rx.recv_timeout(Duration::from_secs(2)).unwrap()).await.unwrap();
        cancel_tx.send(true).unwrap();
        let result = tokio::time::timeout(Duration::from_secs(1), task).await.unwrap().unwrap();
        assert!(matches!(result, Err(ResumableDownloadError::Canceled)));
        let _ = clear_resume_dir(&dir);
    }

    #[tokio::test]
    async fn discards_invalid_resume_state_and_redownloads_from_zero() {
        let payload: Vec<u8> = (0..20_u8).collect();
        for case in ["malformed-state", "asset-key-mismatch", "oversized-part", "unknown-entry"] {
            let dir = temp_resume_dir(case);
            fs::create_dir_all(&dir).unwrap();
            let body = payload.clone();
            let (url, server) = spawn_server(2, move |_, request| {
                let (start, end) = parse_requested_range(request, body.len());
                partial_response(&body, start, end, "\"v1\"")
            });
            let state = ResumeState {
                schema_version: RESUME_SCHEMA_VERSION,
                asset_key: "installer:stable:test".into(),
                url: url.clone(),
                total: payload.len() as u64,
                chunk_size: 10,
                chunk_count: 2,
                strong_etag: Some("\"v1\"".into()),
                last_modified: None,
            };
            match case {
                "malformed-state" => fs::write(dir.join("state.json"), b"{broken").unwrap(),
                "asset-key-mismatch" => {
                    write_state(&dir, &ResumeState { asset_key: "portable:stable:other".into(), ..state.clone() })
                        .unwrap();
                    fs::write(dir.join("part-000000"), &payload[0..10]).unwrap();
                }
                "oversized-part" => {
                    write_state(&dir, &state).unwrap();
                    fs::write(dir.join("part-000000"), vec![0_u8; 11]).unwrap();
                }
                "unknown-entry" => {
                    write_state(&dir, &state).unwrap();
                    fs::write(dir.join("stale-part"), b"x").unwrap();
                }
                _ => unreachable!(),
            }
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let (_, cancel_rx) = watch::channel(false);
            let bytes = resumable_download_bytes(
                &client,
                config(&url, &dir, "installer:stable:test", 1024, 10),
                cancel_rx,
                |_, _| {},
            )
            .await
            .unwrap();
            let requests = server.join().unwrap();
            assert_eq!(bytes, payload, "{case}");
            assert!(!dir.exists(), "{case}");
            assert_eq!(requests.len(), 2, "{case}");
            let mut ranges: Vec<String> =
                requests.iter().map(|request| header_value(request, "range").unwrap()).collect();
            ranges.sort();
            assert_eq!(ranges, ["bytes=0-9", "bytes=10-19"], "{case}");
        }
    }

    #[tokio::test]
    async fn assembles_completed_parts_without_requesting_the_network() {
        let payload: Vec<u8> = (0..20_u8).collect();
        let dir = temp_resume_dir("completed-parts");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("part-000000"), &payload[0..10]).unwrap();
        fs::write(dir.join("part-000001"), &payload[10..20]).unwrap();
        let url = "http://127.0.0.1:1/unreachable".to_string();
        let state = ResumeState {
            schema_version: RESUME_SCHEMA_VERSION,
            asset_key: "installer:stable:test".into(),
            url: url.clone(),
            total: payload.len() as u64,
            chunk_size: 10,
            chunk_count: 2,
            strong_etag: Some("\"v1\"".into()),
            last_modified: None,
        };
        write_state(&dir, &state).unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        let bytes = resumable_download_bytes(
            &client,
            config(&url, &dir, "installer:stable:test", 1024, 10),
            cancel_rx,
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(bytes, payload);
        assert!(!dir.exists());
    }

    #[tokio::test]
    async fn assembles_a_single_part_payload_after_the_fresh_probe() {
        let payload: Vec<u8> = (0..7_u8).collect();
        let dir = temp_resume_dir("single-part");
        let body = payload.clone();
        let (url, server) = spawn_server(1, move |_, request| {
            let (start, end) = parse_requested_range(request, body.len());
            partial_response(&body, start, end, "\"v1\"")
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (_, cancel_rx) = watch::channel(false);
        let bytes = resumable_download_bytes(
            &client,
            config(&url, &dir, "installer:stable:test", 1024, 10),
            cancel_rx,
            |_, _| {},
        )
        .await
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(bytes, payload);
        assert!(!dir.exists());
        assert_eq!(requests.len(), 1);
        assert_eq!(header_value(&requests[0], "range").as_deref(), Some("bytes=0-9"));
    }
}
