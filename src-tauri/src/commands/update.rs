use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub use super::update_cache::DownloadedUpdate;
use super::{
    update_cache::{self, CacheRecord},
    update_portable,
};
pub use dbx_core::update::UpdateChannel;
pub use dbx_core::update::{InstallSource, UpdateInfo};
use dbx_platform::resumable_download::{resumable_download_bytes, ResumableDownloadConfig, ResumableDownloadError};
use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterBuilder, UpdaterExt};

const OFFICIAL_UPDATE_ENDPOINTS: [&str; 2] = [
    "https://dl.dbxio.com/releases/stable/latest.json",
    "https://github.com/t8y2/dbx/releases/latest/download/latest.json",
];
const BETA_UPDATE_ENDPOINTS: [&str; 1] = ["https://dl.dbxio.com/releases/beta/latest.json"];
#[cfg(test)]
const R2_LATEST_RELEASE_DOWNLOAD_PREFIX: &str = "https://dl.dbxio.com/releases/latest/";
const R2_STABLE_RELEASE_DOWNLOAD_PREFIX: &str = "https://dl.dbxio.com/releases/stable/latest/";
const R2_BETA_RELEASE_DOWNLOAD_PREFIX: &str = "https://dl.dbxio.com/releases/beta/latest/";
const CNB_RELEASE_DOWNLOAD_PREFIX: &str = "https://cnb.cool/dbxio.com/dbx/-/releases/download/";
const GITHUB_RELEASE_DOWNLOAD_PREFIX: &str = "https://github.com/t8y2/dbx/releases/download/";
const UPDATE_DOWNLOAD_PROGRESS_EVENT: &str = "update-download-progress";
const DOWNLOAD_CANCELED_ERROR: &str = "Download canceled by user.";
const UPDATE_BUSY_ERROR: &str = "UPDATE_BUSY";
const DOWNLOAD_STALL_TIMEOUT: Duration = Duration::from_secs(15);
const UPDATE_DOWNLOAD_CHUNK_SIZE: u64 = 4 * 1024 * 1024;
const UPDATE_DOWNLOAD_PARALLELISM: usize = 4;
const MAX_UPDATE_PACKAGE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_PORTABLE_SIGNATURE_BYTES: usize = 64 * 1024;
const IS_WINDOWS_7_TARGET: bool = cfg!(target_vendor = "win7");

fn release_page_url(source: &UpdateDownloadSource, release_tag: &str) -> String {
    let base = match source {
        UpdateDownloadSource::Cnb => "https://cnb.cool/dbxio.com/dbx/-/releases/tag/",
        UpdateDownloadSource::Official => "https://github.com/t8y2/dbx/releases/tag/",
    };
    format!("{base}{release_tag}")
}

fn dbx_updater_builder(app: &AppHandle) -> UpdaterBuilder {
    let cleanup_app = app.clone();
    app.updater_builder().on_before_exit(move || crate::cleanup_before_updater_forced_exit(&cleanup_app))
}

fn with_update_channel(builder: UpdaterBuilder, channel: UpdateChannel) -> UpdaterBuilder {
    builder.version_comparator(move |current, update| {
        // Tauri only hands us two version strings, so this cannot tell which
        // build a promoted stable release ships. Hiding the already-installed
        // artifact needs the manifest's `promoted_from`, so that lives in
        // `build_update_info` (#15341); ranking stays purely by version here.
        dbx_core::update::is_channel_update_available(channel, &update.version.to_string(), &current.to_string())
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateDownloadSource {
    Official,
    Cnb,
}

#[derive(Clone, Debug, Serialize)]
pub struct UpdateDownloadProgress {
    route: DownloadRoute,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub attempt_id: String,
    pub version: String,
}

#[derive(Clone, Debug, Serialize)]
struct DownloadRoute {
    source: String,
    fallback_from: Option<String>,
    rate_limited: bool,
    retry: Option<DownloadRetry>,
}

#[derive(Clone, Copy, Debug, Serialize)]
struct DownloadRetry {
    attempt: usize,
    limit: usize,
    seconds: u64,
}

impl DownloadRoute {
    fn new(url: &str, previous: Option<(Self, bool)>) -> Self {
        // Only expose the mirror host. Asset URLs may contain signed query parameters.
        let source =
            reqwest::Url::parse(url).ok().and_then(|url| url.host_str().map(str::to_owned)).unwrap_or_default();
        let (fallback_from, rate_limited) = match previous {
            // The official latest alias and the pinned URL share a mirror.
            Some((from, _)) if from.source == source => return from,
            Some((from, limited)) => (Some(from.source), limited),
            _ => (None, false),
        };
        Self { source, fallback_from, rate_limited, retry: None }
    }
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum UpdateDownloadState {
    Idle,
    Downloading { attempt_id: String, version: String, progress: Option<UpdateDownloadProgress> },
    Ready { update: DownloadedUpdate },
    Installing,
}

#[derive(Default)]
struct UpdateDownloadProgressGate {
    last_visible_percentage: Option<u128>,
}

impl UpdateDownloadProgressGate {
    fn should_emit(&mut self, downloaded: u64, total: Option<u64>) -> bool {
        let visible_percentage = match total {
            Some(total) if total > 0 => {
                let total = total as u128;
                ((downloaded as u128).saturating_mul(100).saturating_add(total / 2)) / total
            }
            _ => 0,
        };
        if self.last_visible_percentage == Some(visible_percentage) {
            return false;
        }
        self.last_visible_percentage = Some(visible_percentage);
        true
    }
}

enum PendingUpdate {
    Downloading(Arc<DownloadCancellation>),
    /// The package is being renamed into the cache. Cancel is recorded on the token, but the slot
    /// stays occupied so another download cannot start and cache cleanup cannot sweep staging.
    Committing(Arc<DownloadCancellation>),
    Installing,
    Ready(Box<CachedUpdate>),
}

/// Clears a commit slot that `finish_commit` did not finish, including when the commit panics.
struct CommitGuard<'a> {
    state: &'a PendingUpdateState,
    cancellation: &'a Arc<DownloadCancellation>,
}

impl Drop for CommitGuard<'_> {
    fn drop(&mut self) {
        let Ok(mut pending) = self.state.pending.lock() else { return };
        if matches!(
            pending.as_ref(),
            Some(PendingUpdate::Committing(current)) if Arc::ptr_eq(current, self.cancellation)
        ) {
            *pending = None;
        }
    }
}

struct CachedUpdate {
    record: CacheRecord,
    ready: ReadyUpdate,
}

enum ReadyUpdate {
    Installer { update: Box<Update>, bytes: Vec<u8> },
    Portable { archive: Vec<u8>, version: Version },
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct PortableAssetCandidate {
    archive_url: String,
    signature_url: String,
}

#[derive(Debug)]
struct DownloadCancellation {
    canceled: tokio::sync::watch::Sender<bool>,
    attempt_id: String,
    version: String,
    progress: Mutex<Option<UpdateDownloadProgress>>,
}

#[cfg(test)]
impl Default for DownloadCancellation {
    fn default() -> Self {
        Self::new(String::new(), String::new())
    }
}

impl DownloadCancellation {
    fn new(attempt_id: String, version: String) -> Self {
        let (canceled, _) = tokio::sync::watch::channel(false);
        Self { canceled, attempt_id, version, progress: Mutex::new(None) }
    }

    fn emit_progress(&self, app: &AppHandle, route: &DownloadRoute, downloaded: u64, total: Option<u64>) {
        let progress = UpdateDownloadProgress {
            route: route.clone(),
            downloaded,
            total,
            attempt_id: self.attempt_id.clone(),
            version: self.version.clone(),
        };
        if let Ok(mut current) = self.progress.lock() {
            *current = Some(progress.clone());
        }
        let _ = app.emit(UPDATE_DOWNLOAD_PROGRESS_EVENT, progress);
    }

    fn cancel(&self) {
        self.canceled.send_replace(true);
    }

    fn is_canceled(&self) -> bool {
        *self.canceled.borrow()
    }

    fn subscribe(&self) -> tokio::sync::watch::Receiver<bool> {
        self.canceled.subscribe()
    }

    async fn canceled(&self) {
        let mut canceled = self.canceled.subscribe();
        if *canceled.borrow() {
            return;
        }
        while canceled.changed().await.is_ok() {
            if *canceled.borrow_and_update() {
                return;
            }
        }
    }
}

#[derive(Default)]
pub struct PendingUpdateState {
    pending: Mutex<Option<PendingUpdate>>,
    canceled_attempts: Mutex<Vec<String>>,
}

impl PendingUpdateState {
    fn begin_download(&self, attempt_id: String, version: String) -> Result<Arc<DownloadCancellation>, String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        if pending.is_some() {
            return Err(UPDATE_BUSY_ERROR.into());
        }
        let mut canceled_attempts =
            self.canceled_attempts.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        if let Some(index) = canceled_attempts.iter().position(|canceled| canceled == &attempt_id) {
            canceled_attempts.remove(index);
            return Err(DOWNLOAD_CANCELED_ERROR.to_string());
        }
        let cancellation = Arc::new(DownloadCancellation::new(attempt_id, version));
        *pending = Some(PendingUpdate::Downloading(Arc::clone(&cancellation)));
        Ok(cancellation)
    }

    fn remember_canceled_attempt(&self, attempt_id: String) {
        let Ok(mut canceled_attempts) = self.canceled_attempts.lock() else { return };
        if canceled_attempts.iter().any(|canceled| canceled == &attempt_id) {
            return;
        }
        if canceled_attempts.len() >= 16 {
            canceled_attempts.remove(0);
        }
        canceled_attempts.push(attempt_id);
    }

    fn download_state(&self) -> Result<UpdateDownloadState, String> {
        let pending = self.pending.lock().map_err(|_| "Update state is unavailable.")?;
        Ok(match pending.as_ref() {
            None => UpdateDownloadState::Idle,
            Some(PendingUpdate::Downloading(attempt) | PendingUpdate::Committing(attempt)) => {
                UpdateDownloadState::Downloading {
                    attempt_id: attempt.attempt_id.clone(),
                    version: attempt.version.clone(),
                    progress: attempt.progress.lock().map_err(|_| "Update progress is unavailable.")?.clone(),
                }
            }
            Some(PendingUpdate::Ready(cached)) => UpdateDownloadState::Ready { update: cached.record.info.clone() },
            Some(PendingUpdate::Installing) => UpdateDownloadState::Installing,
        })
    }

    fn finish_download(
        &self,
        cancellation: &Arc<DownloadCancellation>,
        update: CachedUpdate,
        root: &std::path::Path,
    ) -> Result<(), String> {
        let guard = self.begin_commit(cancellation)?;
        let bytes = match &update.ready {
            ReadyUpdate::Installer { bytes, .. } => bytes,
            ReadyUpdate::Portable { archive, .. } => archive,
        };
        // `commit` retries while security software scans the package. That wait must not run
        // under the state lock: cancel and a later download both need the lock, and holding it
        // across the scan would publish a package the user had already canceled.
        let committed = update_cache::commit(root, &update.record, bytes);
        self.finish_commit(guard, update, root, committed)
    }

    fn begin_commit<'a>(&'a self, cancellation: &'a Arc<DownloadCancellation>) -> Result<CommitGuard<'a>, String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        let is_current = matches!(
            pending.as_ref(),
            Some(PendingUpdate::Downloading(current))
                if Arc::ptr_eq(current, cancellation) && !cancellation.is_canceled()
        );
        if !is_current {
            return Err(DOWNLOAD_CANCELED_ERROR.to_string());
        }
        *pending = Some(PendingUpdate::Committing(Arc::clone(cancellation)));
        drop(pending);
        Ok(CommitGuard { state: self, cancellation })
    }

    fn finish_commit(
        &self,
        guard: CommitGuard<'_>,
        update: CachedUpdate,
        root: &std::path::Path,
        committed: Result<(), String>,
    ) -> Result<(), String> {
        let canceled = {
            let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
            if !Self::is_our_commit(&pending, guard.cancellation) {
                drop(pending);
                return Err("Update state is unavailable.".into());
            }
            if guard.cancellation.is_canceled() {
                true
            } else if let Err(error) = committed {
                *pending = None;
                drop(pending);
                return Err(error);
            } else {
                *pending = Some(PendingUpdate::Ready(Box::new(update)));
                false
            }
        };
        if !canceled {
            return Ok(());
        }
        // Stay in `Committing` while the package is removed so a new download cannot observe
        // or replace the cache directory mid-delete.
        self.discard_canceled_cache(root);
        self.clear_our_commit(guard.cancellation);
        Err(DOWNLOAD_CANCELED_ERROR.to_string())
    }

    fn discard_canceled_cache(&self, root: &std::path::Path) {
        if let Err(error) = update_cache::discard(root) {
            eprintln!("[DBX updater] failed to discard a canceled update cache: {error}");
        }
    }

    fn clear_our_commit(&self, cancellation: &Arc<DownloadCancellation>) {
        let Ok(mut pending) = self.pending.lock() else { return };
        if Self::is_our_commit(&pending, cancellation) {
            *pending = None;
        }
    }

    fn is_our_commit(pending: &Option<PendingUpdate>, cancellation: &Arc<DownloadCancellation>) -> bool {
        matches!(
            pending.as_ref(),
            Some(PendingUpdate::Committing(current)) if Arc::ptr_eq(current, cancellation)
        )
    }

    fn finish_failed_download(&self, cancellation: &Arc<DownloadCancellation>) -> Result<(), String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        let is_current = matches!(
            pending.as_ref(),
            Some(PendingUpdate::Downloading(current)) if Arc::ptr_eq(current, cancellation)
        );
        if is_current {
            *pending = None;
        }
        Ok(())
    }

    fn cancel_download(&self, attempt_id: &str) {
        let Ok(pending) = self.pending.lock() else { return };
        let Some(cancellation) = Self::cancel_target(pending.as_ref()) else {
            if pending.is_none() {
                self.remember_canceled_attempt(attempt_id.to_string());
            }
            return;
        };
        if cancellation.attempt_id != attempt_id {
            return;
        }
        // Keep the slot occupied until the download task has unwound. The task may
        // still be about to clear or replace the on-disk cache after cancellation.
        cancellation.cancel();
    }

    /// Keep the slot until the canceled task has either failed or finished committing.
    fn cancel_target(pending: Option<&PendingUpdate>) -> Option<Arc<DownloadCancellation>> {
        match pending {
            Some(PendingUpdate::Downloading(cancellation) | PendingUpdate::Committing(cancellation)) => {
                Some(Arc::clone(cancellation))
            }
            _ => None,
        }
    }

    fn take_ready(&self, cache_id: &str, expected_version: &str) -> Result<CachedUpdate, String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        match pending.take() {
            Some(PendingUpdate::Ready(update))
                if update.record.info.cache_id == cache_id && update.record.info.version == expected_version =>
            {
                *pending = Some(PendingUpdate::Installing);
                Ok(*update)
            }
            other => {
                *pending = other;
                Err("No downloaded update is ready to install.".to_string())
            }
        }
    }

    fn restore_ready(&self, update: CachedUpdate) -> Result<(), String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        *pending = Some(PendingUpdate::Ready(Box::new(update)));
        Ok(())
    }

    fn discard_ready(&self, cache_id: &str, root: &std::path::Path) -> Result<(), String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.")?;
        match pending.as_ref() {
            Some(PendingUpdate::Ready(cached)) if cached.record.info.cache_id == cache_id => {}
            _ => return Err("Cached update changed or is busy.".into()),
        }
        // Logical eviction must succeed even if disk cleanup fails. A later download
        // retries cleanup before any network work or cache commit.
        *pending = None;
        update_cache::discard(root)
    }

    fn finish_install(&self) -> Result<(), String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        *pending = None;
        Ok(())
    }
}

impl UpdateDownloadSource {
    fn label(&self) -> &'static str {
        match self {
            Self::Official => "official",
            Self::Cnb => "cnb",
        }
    }

    fn endpoints(&self, _latest_version: Option<&str>, channel: UpdateChannel) -> Result<Vec<String>, String> {
        let official: Vec<String> = match channel {
            UpdateChannel::Stable => OFFICIAL_UPDATE_ENDPOINTS.iter().map(|endpoint| (*endpoint).to_string()).collect(),
            UpdateChannel::Beta => BETA_UPDATE_ENDPOINTS.iter().map(|endpoint| (*endpoint).to_string()).collect(),
        };
        // Version checks use the CDN manifest even when the package is
        // downloaded from CNB. CNB is reserved for the actual asset request.
        Ok(official)
    }

    fn rewrite_download_url(&self, url: &str) -> Result<Option<String>, String> {
        let Some(target_prefix) = self.mirror_download_prefix() else { return Ok(None) };

        if url.starts_with(target_prefix) {
            return Ok(None);
        }

        // Mirror latest.json files still contain GitHub asset URLs, so rewrite only that known release prefix.
        let rewritten = url
            .strip_prefix(GITHUB_RELEASE_DOWNLOAD_PREFIX)
            .map(|path| format!("{target_prefix}{path}"))
            .ok_or_else(|| format!("Unsupported update download URL for {} source: {url}", self.label()))?;
        Ok(Some(rewritten))
    }

    fn mirror_download_prefix(&self) -> Option<&'static str> {
        match self {
            Self::Cnb => Some(CNB_RELEASE_DOWNLOAD_PREFIX),
            Self::Official => None,
        }
    }

    fn portable_asset_candidates(
        &self,
        latest_version: &str,
        arch: &str,
        channel: UpdateChannel,
        release_tag: Option<&str>,
    ) -> Result<Vec<PortableAssetCandidate>, String> {
        let normalized_version = latest_version.trim().trim_start_matches('v');
        let filename = update_portable::portable_asset_name(normalized_version, arch)?;
        let tag = release_tag
            .map(str::trim)
            .filter(|tag| !tag.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| tag_version(normalized_version));
        let r2_prefix = match channel {
            UpdateChannel::Stable => R2_STABLE_RELEASE_DOWNLOAD_PREFIX,
            UpdateChannel::Beta => R2_BETA_RELEASE_DOWNLOAD_PREFIX,
        };
        let archive_urls = match self {
            Self::Official => {
                vec![format!("{r2_prefix}{filename}"), format!("{GITHUB_RELEASE_DOWNLOAD_PREFIX}{tag}/{filename}")]
            }
            Self::Cnb => vec![
                format!("{CNB_RELEASE_DOWNLOAD_PREFIX}{tag}/{filename}"),
                format!("{GITHUB_RELEASE_DOWNLOAD_PREFIX}{tag}/{filename}"),
                format!("{r2_prefix}{filename}"),
            ],
        };
        Ok(archive_urls
            .into_iter()
            .map(|archive_url| PortableAssetCandidate { signature_url: format!("{archive_url}.sig"), archive_url })
            .collect())
    }

    fn installer_asset_candidates(
        &self,
        download_url: &str,
        latest_version: Option<&str>,
        channel: UpdateChannel,
        release_tag: Option<&str>,
    ) -> Vec<String> {
        let download_path = download_url.split_once('?').map(|(url, _)| url).unwrap_or(download_url);
        let download_path = download_path.split_once('#').map(|(url, _)| url).unwrap_or(download_path);
        let filename = download_path.rsplit('/').next().filter(|name| !name.is_empty()).unwrap_or("");
        let r2_prefix = match channel {
            UpdateChannel::Stable => R2_STABLE_RELEASE_DOWNLOAD_PREFIX,
            UpdateChannel::Beta => R2_BETA_RELEASE_DOWNLOAD_PREFIX,
        };

        let tag = release_tag
            .map(str::trim)
            .filter(|tag| !tag.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| latest_version.map(tag_version))
            .unwrap_or_else(|| {
                if let Some(pos) = download_url.find("/releases/download/") {
                    let rest = &download_url[pos + "/releases/download/".len()..];
                    if let Some(tag_end) = rest.find('/') {
                        return rest[..tag_end].to_string();
                    }
                }
                "".to_string()
            });

        let raw_candidates = match self {
            Self::Official => {
                let mut urls = Vec::new();
                if !filename.is_empty() {
                    urls.push(format!("{r2_prefix}{filename}"));
                }
                urls.push(download_url.to_string());
                if !tag.is_empty() && !filename.is_empty() {
                    urls.push(format!("{GITHUB_RELEASE_DOWNLOAD_PREFIX}{tag}/{filename}"));
                }
                urls
            }
            Self::Cnb => {
                let mut urls = Vec::new();
                if let Ok(Some(rewritten)) = self.rewrite_download_url(download_url) {
                    urls.push(rewritten);
                } else if !tag.is_empty() && !filename.is_empty() {
                    urls.push(format!("{CNB_RELEASE_DOWNLOAD_PREFIX}{tag}/{filename}"));
                }
                // Beta manifests normally point at R2. Build the GitHub fallback from
                // the release tag so a slow R2 alias never precedes GitHub.
                if download_url.starts_with(GITHUB_RELEASE_DOWNLOAD_PREFIX) {
                    urls.push(download_url.to_string());
                } else if !tag.is_empty() && !filename.is_empty() {
                    urls.push(format!("{GITHUB_RELEASE_DOWNLOAD_PREFIX}{tag}/{filename}"));
                }
                if !filename.is_empty() {
                    urls.push(format!("{r2_prefix}{filename}"));
                }
                urls.push(download_url.to_string());
                urls
            }
        };

        let mut unique = Vec::new();
        for url in raw_candidates {
            if !unique.contains(&url) {
                unique.push(url);
            }
        }
        unique
    }
}

fn tag_version(version: &str) -> String {
    let version = version.trim();
    if version.starts_with('v') {
        version.to_string()
    } else {
        format!("v{version}")
    }
}

fn release_tag_for_version(version: &Version, candidate: Option<String>) -> Result<String, String> {
    let tag = candidate.unwrap_or_else(|| tag_version(&version.to_string()));
    let normalized = tag.strip_prefix('v').unwrap_or(&tag);
    let parsed = Version::parse(normalized).map_err(|_| "Invalid update release tag.".to_string())?;
    if (parsed.major, parsed.minor, parsed.patch) != (version.major, version.minor, version.patch) {
        return Err("Update release tag does not match the downloaded version.".into());
    }
    Ok(format!("v{normalized}"))
}

#[tauri::command]
pub async fn check_for_updates(
    locale: Option<String>,
    source: Option<dbx_core::DownloadSource>,
    channel: Option<UpdateChannel>,
) -> Result<UpdateInfo, String> {
    let locale = locale.unwrap_or_else(|| "zh-CN".to_string());
    let channel = channel.unwrap_or_default();
    let release =
        dbx_core::update::fetch_latest_release_for_channel(&locale, source.unwrap_or_default(), channel).await?;
    let current_version = env!("CARGO_PKG_VERSION");
    let mut info = dbx_core::update::build_update_info(release, current_version);
    info.portable_mode = crate::data_dir::is_portable_distribution();
    info.install_source = get_install_source();
    info.manual_update_only = requires_manual_update(IS_WINDOWS_7_TARGET);
    Ok(info)
}

fn requires_manual_update(is_windows_7_target: bool) -> bool {
    is_windows_7_target
}

fn scoop_install_root(executable: &std::path::Path) -> Option<std::path::PathBuf> {
    let components = executable.components().collect::<Vec<_>>();
    for index in 0..components.len().saturating_sub(2) {
        let version = components[index + 2].as_os_str().to_string_lossy();
        if components[index].as_os_str().to_string_lossy().eq_ignore_ascii_case("apps")
            && components[index + 1].as_os_str().to_string_lossy().eq_ignore_ascii_case("dbx")
            && !version.is_empty()
            && (version.eq_ignore_ascii_case("current") || Version::parse(&version).is_ok())
        {
            let mut root = std::path::PathBuf::new();
            for component in &components[..index] {
                root.push(component.as_os_str());
            }
            return Some(root);
        }
    }
    None
}

fn same_install_root(left: &std::path::Path, right: &std::path::Path) -> bool {
    if left == right {
        return true;
    }
    let (Ok(left), Ok(right)) = (std::fs::canonicalize(left), std::fs::canonicalize(right)) else {
        return false;
    };
    #[cfg(windows)]
    {
        left.to_string_lossy().eq_ignore_ascii_case(&right.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

fn is_scoop_install_from_paths(
    executables: impl IntoIterator<Item = std::path::PathBuf>,
    scoop_roots: impl IntoIterator<Item = std::path::PathBuf>,
) -> bool {
    let roots: Vec<_> = scoop_roots.into_iter().filter(|root| !root.as_os_str().is_empty()).collect();
    executables.into_iter().filter_map(|path| scoop_install_root(&path)).any(|root| {
        root.join("shims").join("scoop.cmd").is_file()
            || roots.iter().any(|candidate| same_install_root(candidate, &root))
    })
}

fn is_scoop_install() -> bool {
    // Scoop only exists on Windows; other platforms use their own package managers.
    if !cfg!(windows) {
        return false;
    }
    let mut executables = Vec::with_capacity(2);
    if let Ok(path) = std::env::current_exe() {
        executables.push(path.clone());
        if let Ok(canonical) = std::fs::canonicalize(path) {
            executables.push(canonical);
        }
    }
    let roots = ["SCOOP", "SCOOP_GLOBAL"].into_iter().filter_map(|key| {
        std::env::var_os(key).map(std::path::PathBuf::from).map(|path| std::fs::canonicalize(&path).unwrap_or(path))
    });
    is_scoop_install_from_paths(executables, roots)
}

fn update_actions_blocked(install_source: InstallSource) -> bool {
    matches!(install_source, InstallSource::Scoop)
}

fn should_discard_cached_update(manual_update_only: bool, install_source: InstallSource) -> bool {
    manual_update_only || update_actions_blocked(install_source)
}

fn unsupported_scoop_update_error() -> String {
    "DBX was installed with Scoop. Update DBX with `scoop update dbx` instead of using the in-app updater.".to_string()
}

fn ensure_update_action_allowed(install_source: InstallSource) -> Result<(), String> {
    if update_actions_blocked(install_source) {
        return Err(unsupported_scoop_update_error());
    }
    Ok(())
}

#[tauri::command]
pub fn get_install_source() -> InstallSource {
    if is_scoop_install() {
        InstallSource::Scoop
    } else {
        InstallSource::Native
    }
}

fn channel_key(channel: UpdateChannel) -> &'static str {
    match channel {
        UpdateChannel::Stable => "stable",
        UpdateChannel::Beta => "beta",
    }
}

#[tauri::command]
pub async fn fetch_changelog(lang: Option<String>) -> Result<dbx_core::changelog::ChangelogData, String> {
    let lang = lang.unwrap_or_else(|| "en".to_string());
    dbx_core::changelog::fetch_changelog(&lang).await
}

#[tauri::command]
pub async fn fetch_changelog_index(lang: Option<String>) -> Result<dbx_core::changelog::ChangelogIndex, String> {
    let lang = lang.unwrap_or_else(|| "en".to_string());
    dbx_core::changelog::fetch_changelog_index(&lang).await
}

#[tauri::command]
pub async fn fetch_changelog_release(
    lang: Option<String>,
    tag: String,
) -> Result<dbx_core::changelog::ChangelogRelease, String> {
    let lang = lang.unwrap_or_else(|| "en".to_string());
    dbx_core::changelog::fetch_changelog_release(&lang, &tag).await
}

#[tauri::command]
pub async fn get_system_proxy_url() -> Option<String> {
    tauri::async_runtime::spawn_blocking(dbx_core::update::system_proxy_url).await.ok().flatten()
}

#[tauri::command]
pub fn cancel_update_download(state: tauri::State<'_, PendingUpdateState>, attempt_id: String) {
    state.cancel_download(&attempt_id);
}

#[tauri::command(async)]
pub fn get_update_download_state(state: tauri::State<'_, PendingUpdateState>) -> Result<UpdateDownloadState, String> {
    state.download_state()
}

fn package_kind(app: &AppHandle) -> Result<String, String> {
    if crate::data_dir::is_portable_distribution() {
        return Ok("portable".into());
    }
    Ok(dbx_updater_builder(app).build().map_err(|e| e.to_string())?.package_kind().into())
}

fn validate_cache_target(record: &CacheRecord, portable_mode: bool, package_kind: &str) -> Result<(), String> {
    if record.package_kind != package_kind
        || record.os != std::env::consts::OS
        || record.arch != std::env::consts::ARCH
        || record.info.portable_mode != portable_mode
    {
        return Err("Cached update does not match this installation.".into());
    }
    Ok(())
}

fn restore_cached(app: &AppHandle) -> Result<Option<CachedUpdate>, String> {
    let root = update_cache::root(app)?;
    if should_discard_cached_update(requires_manual_update(IS_WINDOWS_7_TARGET), get_install_source()) {
        update_cache::discard(&root)?;
        return Ok(None);
    }
    let restored = (|| {
        let Some((record, bytes)) = update_cache::read(&root)? else { return Ok(None) };
        validate_cache_target(&record, crate::data_dir::is_portable_distribution(), &package_kind(app)?)?;
        let version =
            update_portable::validate_requested_portable_version(&record.info.version, env!("CARGO_PKG_VERSION"))?;
        let ready = if record.info.portable_mode {
            update_portable::verify_portable_archive(
                &bytes,
                record.signature.as_deref().ok_or("Missing cached signature")?,
                &version,
                std::env::consts::ARCH,
            )?;
            ReadyUpdate::Portable { archive: bytes, version }
        } else {
            let update = with_update_channel(dbx_updater_builder(app), record.info.channel)
                .build()
                .map_err(|e| e.to_string())?
                .restore_update(record.manifest.clone().ok_or("Missing cached release metadata")?)
                .map_err(|e| e.to_string())?
                .ok_or("Cached update is no longer newer")?;
            if update.version != record.info.version {
                return Err("Cached release version mismatch".into());
            }
            update.verify(&bytes).map_err(|e| e.to_string())?;
            ReadyUpdate::Installer { update: Box::new(update), bytes }
        };
        Ok(Some(CachedUpdate { record, ready }))
    })();
    if restored.is_err() {
        update_cache::discard(&root)?;
    }
    restored
}

#[tauri::command(async)]
pub fn get_downloaded_update(
    app: AppHandle,
    state: tauri::State<'_, PendingUpdateState>,
) -> Result<Option<DownloadedUpdate>, String> {
    let mut pending = state.pending.lock().map_err(|_| "Update state is unavailable.")?;
    match pending.as_ref() {
        Some(PendingUpdate::Ready(cached)) => return Ok(Some(cached.record.info.clone())),
        Some(_) => return Ok(None),
        None => {}
    }
    update_cache::cleanup_partial(&update_cache::root(&app)?)?;
    match restore_cached(&app) {
        Ok(Some(cached)) => {
            let info = cached.record.info.clone();
            *pending = Some(PendingUpdate::Ready(Box::new(cached)));
            Ok(Some(info))
        }
        Ok(None) => Ok(None),
        Err(error) => {
            eprintln!("[DBX updater] discarded invalid cache: {error}");
            Ok(None)
        }
    }
}

#[tauri::command(async)]
pub fn discard_downloaded_update(
    app: AppHandle,
    state: tauri::State<'_, PendingUpdateState>,
    cache_id: String,
) -> Result<(), String> {
    state.discard_ready(&cache_id, &update_cache::root(&app)?)
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: tauri::State<'_, PendingUpdateState>,
    source: UpdateDownloadSource,
    channel: UpdateChannel,
    latest_version: String,
    attempt_id: String,
    release_notes: Option<String>,
    release_tag: Option<String>,
) -> Result<DownloadedUpdate, String> {
    let portable_mode = crate::data_dir::is_portable_distribution();
    ensure_update_action_allowed(get_install_source())?;
    if requires_manual_update(IS_WINDOWS_7_TARGET) {
        return Err("Windows 7 builds must be updated with the dedicated Windows 7 offline installer.".to_string());
    }
    let version = update_portable::validate_requested_portable_version(&latest_version, env!("CARGO_PKG_VERSION"))?;
    let release_tag = release_tag_for_version(&version, release_tag)?;
    if attempt_id.is_empty() || attempt_id.len() > 128 {
        return Err("Invalid download attempt identifier.".into());
    }
    let cancellation = state.begin_download(attempt_id, latest_version.clone())?;
    let result = async {
        let cache_root = update_cache::root(&app)?;
        update_cache::discard(&cache_root)?;
        update_cache::ensure_writable(&cache_root)?;
        let resume_dir = cache_root.join("resume");
        let (ready, manifest, signature, notes) = if portable_mode {
            let (archive, signature) = download_portable_update_inner(
                &app,
                &source,
                channel,
                &version,
                &release_tag,
                &resume_dir,
                &cancellation,
            )
            .await?;
            (ReadyUpdate::Portable { archive, version: version.clone() }, None, Some(signature), String::new())
        } else {
            let (update, bytes) = download_update_inner(
                &app,
                &source,
                channel,
                Some(&latest_version),
                Some(&release_tag),
                &resume_dir,
                &cancellation,
            )
            .await?;
            let manifest = Some(update.raw_json.clone());
            let notes = update.body.clone().unwrap_or_default();
            (ReadyUpdate::Installer { update: Box::new(update), bytes }, manifest, None, notes)
        };
        let release_url = release_page_url(&source, &release_tag);
        let info = DownloadedUpdate {
            cache_id: uuid::Uuid::new_v4().to_string(),
            version: version.to_string(),
            portable_mode,
            release_url,
            release_notes: release_notes.unwrap_or(notes),
            downloaded_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| e.to_string())?
                .as_millis() as u64,
            channel,
            release_tag: Some(release_tag),
            is_promoted: matches!(channel, UpdateChannel::Stable),
        };
        let bytes = match &ready {
            ReadyUpdate::Installer { bytes, .. } => bytes,
            ReadyUpdate::Portable { archive, .. } => archive,
        };
        let cached = CachedUpdate {
            record: CacheRecord {
                schema_version: 1,
                package_kind: package_kind(&app)?,
                package_length: bytes.len() as u64,
                package_sha256: update_cache::digest(bytes),
                info: info.clone(),
                os: std::env::consts::OS.into(),
                arch: std::env::consts::ARCH.into(),
                manifest,
                signature,
            },
            ready,
        };
        // A commit can wait a few seconds for an antivirus scan to release the freshly
        // written package. Run it on the blocking pool so that wait does not stall the
        // async runtime. The committing state, not the mutex, keeps this attempt exclusive.
        let commit_app = app.clone();
        let commit_root = update_cache::root(&app)?;
        let commit_cancellation = Arc::clone(&cancellation);
        tauri::async_runtime::spawn_blocking(move || {
            let pending = commit_app.state::<PendingUpdateState>();
            pending.finish_download(&commit_cancellation, cached, &commit_root)
        })
        .await
        .map_err(|error| format!("Failed to finish the DBX update download: {error}"))??;
        Ok(info)
    }
    .await;
    if result.is_err() {
        state.finish_failed_download(&cancellation)?;
    }
    result
}

#[derive(Debug)]
enum AssetError {
    RateLimited(Option<u64>),
    Other(String),
}

impl From<String> for AssetError {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

impl std::fmt::Display for AssetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RateLimited(_) => f.write_str("HTTP 429 Too Many Requests"),
            Self::Other(message) => f.write_str(message),
        }
    }
}

fn rate_limit_delay(retry_after: Option<&str>, reset: Option<&str>) -> Option<u64> {
    // Retry-After is a delay or an HTTP date. CNB also sends durations like "59.478313028s".
    retry_after
        .and_then(|value| {
            value.parse().ok().or_else(|| {
                let date = chrono::DateTime::parse_from_rfc2822(value).ok()?;
                Some((date.timestamp() - chrono::Utc::now().timestamp()).max(0) as u64)
            })
        })
        .or_else(|| {
            let seconds = reset?.strip_suffix('s')?.parse::<f64>().ok()?;
            (seconds.is_finite() && seconds >= 0.0).then(|| seconds.ceil() as u64)
        })
}

fn map_resumable_download_error(error: ResumableDownloadError) -> AssetError {
    match error {
        ResumableDownloadError::Canceled => AssetError::Other(DOWNLOAD_CANCELED_ERROR.to_string()),
        ResumableDownloadError::RateLimited { retry_after, reset } => {
            AssetError::RateLimited(rate_limit_delay(retry_after.as_deref(), reset.as_deref()))
        }
        ResumableDownloadError::Other(message) => AssetError::Other(message),
    }
}

async fn download_with_retries<T, F: Future<Output = Result<T, AssetError>>>(
    route: &DownloadRoute,
    cancellation: &DownloadCancellation,
    mut report: impl FnMut(&DownloadRoute),
    mut download: impl FnMut() -> F,
) -> Result<T, AssetError> {
    const MAX_RETRY_DELAY: u64 = 10;
    const BACKOFF: [u64; 3] = [1, 5, MAX_RETRY_DELAY];
    let mut remaining_wait: u64 = BACKOFF.iter().sum();
    let mut retries = 0;
    loop {
        if cancellation.is_canceled() {
            return Err(DOWNLOAD_CANCELED_ERROR.to_string().into());
        }
        // Start each request with a clean progress bar, including mirror changes.
        report(route);
        let delay = match download().await {
            Err(AssetError::RateLimited(delay)) if route.source == "cnb.cool" && retries < BACKOFF.len() => delay,
            result => return result,
        };
        let seconds = delay.unwrap_or(BACKOFF[retries]).max(1);
        // Honor short hints in full. Switch mirrors if a hint exceeds the longest
        // backoff or would push the total countdown past the 16-second budget.
        if seconds > MAX_RETRY_DELAY || seconds > remaining_wait {
            return Err(AssetError::RateLimited(delay));
        }
        remaining_wait -= seconds;
        retries += 1;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(seconds);
        let mut waiting = route.clone();
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            waiting.retry = Some(DownloadRetry {
                attempt: retries,
                limit: BACKOFF.len(),
                seconds: remaining.as_secs_f64().ceil() as u64,
            });
            report(&waiting);
            tokio::select! {
                _ = cancellation.canceled() => return Err(DOWNLOAD_CANCELED_ERROR.to_string().into()),
                _ = tokio::time::sleep(remaining.min(Duration::from_secs(1))) => {}
            }
        }
    }
}

async fn download_update_inner(
    app: &AppHandle,
    source: &UpdateDownloadSource,
    channel: UpdateChannel,
    latest_version: Option<&str>,
    release_tag: Option<&str>,
    resume_dir: &std::path::Path,
    cancellation: &Arc<DownloadCancellation>,
) -> Result<(Update, Vec<u8>), String> {
    let endpoint_urls = source.endpoints(latest_version, channel)?;
    println!("[DBX updater] checking from {} endpoints: {}", source.label(), endpoint_urls.join(", "));
    let mut endpoints = Vec::with_capacity(endpoint_urls.len());
    for endpoint_url in endpoint_urls {
        endpoints.push(endpoint_url.parse().map_err(|e| format!("Invalid update endpoint: {e}"))?);
    }
    let mut builder = with_update_channel(dbx_updater_builder(app), channel)
        .endpoints(endpoints)
        .map_err(|e| format!("Failed to configure updater endpoint: {e}"))?;

    if let Some(proxy_url) = dbx_core::update::system_proxy_url() {
        let proxy = proxy_url.parse().map_err(|e| format!("Invalid system proxy URL: {e}"))?;
        builder = builder.proxy(proxy);
    }

    let updater = builder.build().map_err(|e| format!("Failed to create updater: {e}"))?;
    let update = wait_for_download_step(
        updater.check(),
        cancellation,
        Duration::from_secs(30),
        "Update check timed out.".into(),
    )
    .await?
    .map_err(|e| format!("Failed to check updates: {e}"))?;
    let Some(update) = update else {
        return Err("No update available.".to_string());
    };

    if Some(update.version.as_str()) != latest_version.map(|v| v.trim().trim_start_matches('v')) {
        return Err("Update version changed; check for updates again.".into());
    }
    let candidates =
        source.installer_asset_candidates(update.download_url.as_str(), latest_version, channel, release_tag);
    println!("[DBX updater] candidates for installer download: {:?}", candidates);

    let mut failures = Vec::new();
    let mut previous = None;
    let client = update_http_client()?;
    let resume_key = format!(
        "installer:{}:{}:{}:{}",
        channel_key(channel),
        std::env::consts::OS,
        std::env::consts::ARCH,
        latest_version.unwrap_or_default()
    );

    for candidate_url in candidates {
        if cancellation.is_canceled() {
            return Err(DOWNLOAD_CANCELED_ERROR.to_string());
        }
        println!("[DBX updater] downloading installer update from {candidate_url}");
        let parsed_url = match reqwest::Url::parse(&candidate_url) {
            Ok(url) => url,
            Err(e) => {
                failures.push(format!("{candidate_url}: Invalid URL ({e})"));
                continue;
            }
        };

        let route = DownloadRoute::new(&candidate_url, previous.take());
        let mut candidate_update = update.clone();
        candidate_update.download_url = parsed_url;
        let download_result = download_with_retries(
            &route,
            cancellation,
            |status| cancellation.emit_progress(app, status, 0, None),
            || async {
                let config = ResumableDownloadConfig {
                    url: &candidate_url,
                    label: "update package",
                    max_bytes: MAX_UPDATE_PACKAGE_BYTES,
                    resume_dir,
                    resume_key: &resume_key,
                    chunk_size: UPDATE_DOWNLOAD_CHUNK_SIZE,
                    parallelism: UPDATE_DOWNLOAD_PARALLELISM,
                    stall_timeout: DOWNLOAD_STALL_TIMEOUT,
                };
                let mut progress_gate = UpdateDownloadProgressGate::default();
                let bytes = resumable_download_bytes(&client, config, cancellation.subscribe(), |downloaded, total| {
                    if progress_gate.should_emit(downloaded, total) {
                        cancellation.emit_progress(app, &route, downloaded, total);
                    }
                })
                .await
                .map_err(map_resumable_download_error)?;
                candidate_update
                    .verify(&bytes)
                    .map_err(|error| AssetError::Other(format!("Failed to download update: {error}")))?;
                Ok(bytes)
            },
        )
        .await;

        match download_result {
            Ok(bytes) => return Ok((candidate_update, bytes)),
            Err(error) => {
                previous = Some((route, matches!(error, AssetError::RateLimited(_))));
                if cancellation.is_canceled() {
                    return Err(DOWNLOAD_CANCELED_ERROR.to_string());
                }
                println!("[DBX updater] installer candidate failed ({candidate_url}): {error}");
                failures.push(format!("{candidate_url}: {error}"));
            }
        }
    }

    Err(format!("Failed to download update after trying all available mirrors. {}", failures.join("; ")))
}

async fn download_portable_update_inner(
    app: &AppHandle,
    source: &UpdateDownloadSource,
    channel: UpdateChannel,
    latest_version: &Version,
    release_tag: &str,
    resume_dir: &std::path::Path,
    cancellation: &Arc<DownloadCancellation>,
) -> Result<(Vec<u8>, String), String> {
    let latest_version_text = latest_version.to_string();
    let candidates =
        source.portable_asset_candidates(&latest_version_text, std::env::consts::ARCH, channel, Some(release_tag))?;
    let client = update_http_client()?;
    let mut failures = Vec::new();
    let mut previous = None;
    let resume_key = format!(
        "portable:{}:{}:{}:{}",
        channel_key(channel),
        std::env::consts::OS,
        std::env::consts::ARCH,
        latest_version_text
    );

    for candidate in candidates {
        if cancellation.is_canceled() {
            return Err(DOWNLOAD_CANCELED_ERROR.to_string());
        }
        println!("[DBX updater] downloading portable update from {}", candidate.archive_url);
        let route = DownloadRoute::new(&candidate.archive_url, previous.take());
        let result = download_with_retries(
            &route,
            cancellation,
            |status| cancellation.emit_progress(app, status, 0, None),
            || async {
                let signature = download_bounded_bytes(
                    &client,
                    &candidate.signature_url,
                    MAX_PORTABLE_SIGNATURE_BYTES,
                    cancellation,
                )
                .await?;
                let signature = String::from_utf8(signature)
                    .map_err(|error| format!("Portable update signature is not valid UTF-8: {error}"))?;
                let config = ResumableDownloadConfig {
                    url: &candidate.archive_url,
                    label: "portable update archive",
                    max_bytes: MAX_UPDATE_PACKAGE_BYTES,
                    resume_dir,
                    resume_key: &resume_key,
                    chunk_size: UPDATE_DOWNLOAD_CHUNK_SIZE,
                    parallelism: UPDATE_DOWNLOAD_PARALLELISM,
                    stall_timeout: DOWNLOAD_STALL_TIMEOUT,
                };
                let mut progress_gate = UpdateDownloadProgressGate::default();
                let archive =
                    resumable_download_bytes(&client, config, cancellation.subscribe(), |downloaded, total| {
                        if progress_gate.should_emit(downloaded, total) {
                            cancellation.emit_progress(app, &route, downloaded, total);
                        }
                    })
                    .await
                    .map_err(map_resumable_download_error)?;
                update_portable::verify_portable_archive(&archive, &signature, latest_version, std::env::consts::ARCH)?;
                Ok((archive, signature))
            },
        )
        .await;

        match result {
            Ok(archive) => return Ok(archive),
            Err(error) => {
                previous = Some((route, matches!(error, AssetError::RateLimited(_))));
                if cancellation.is_canceled() {
                    return Err(DOWNLOAD_CANCELED_ERROR.to_string());
                }
                println!("[DBX updater] portable update candidate failed: {error}");
                failures.push(format!("{}: {error}", candidate.archive_url));
            }
        }
    }

    Err(format!("Failed to download a verified portable update. {}", failures.join("; ")))
}

fn update_http_client() -> Result<reqwest::Client, String> {
    // No client-wide total timeout: large single-stream fallbacks (servers without Range) must
    // stay bounded by the stalled-connection timeout instead of failing after a fixed wall clock.
    let mut builder =
        reqwest::Client::builder().connect_timeout(Duration::from_secs(15)).read_timeout(Duration::from_secs(15));
    if let Some(proxy_url) = dbx_core::update::system_proxy_url() {
        let proxy = reqwest::Proxy::all(&proxy_url).map_err(|error| format!("Invalid system proxy URL: {error}"))?;
        builder = builder.proxy(proxy);
    }
    builder.build().map_err(|error| format!("Failed to create update client: {error}"))
}

async fn download_bounded_bytes(
    client: &reqwest::Client,
    url: &str,
    max_bytes: usize,
    cancellation: &DownloadCancellation,
) -> Result<Vec<u8>, AssetError> {
    if cancellation.is_canceled() {
        return Err(DOWNLOAD_CANCELED_ERROR.to_string().into());
    }

    let request_fut = client.get(url).send();
    let response_res = wait_for_download_step(
        request_fut,
        cancellation,
        DOWNLOAD_STALL_TIMEOUT,
        format!("Connection stalled while connecting to {url}"),
    )
    .await?;

    let response = response_res.map_err(|error| format!("Failed to request {url}: {error}"))?;
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        let header = |name: &str| response.headers().get(name)?.to_str().ok();
        return Err(AssetError::RateLimited(rate_limit_delay(header("retry-after"), header("x-ratelimit-reset"))));
    }
    let mut response = response.error_for_status().map_err(|error| format!("Failed to download {url}: {error}"))?;

    let total = response.content_length();
    if total.is_some_and(|total| total > max_bytes as u64) {
        return Err(format!("Update asset exceeds the {max_bytes} byte limit.").into());
    }

    let mut bytes = Vec::with_capacity(total.unwrap_or(0).min(max_bytes as u64) as usize);

    loop {
        if cancellation.is_canceled() {
            return Err(DOWNLOAD_CANCELED_ERROR.to_string().into());
        }

        let chunk_fut = response.chunk();
        let chunk_res = wait_for_download_step(
            chunk_fut,
            cancellation,
            DOWNLOAD_STALL_TIMEOUT,
            format!("Download stalled: no data received for 15 seconds from {url}"),
        )
        .await?;

        let chunk = match chunk_res {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(error) => return Err(format!("Failed while downloading {url}: {error}").into()),
        };

        if bytes.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!("Update asset exceeds the {max_bytes} byte limit.").into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn wait_for_download_step<T>(
    step: impl Future<Output = T>,
    cancellation: &DownloadCancellation,
    stall_timeout: Duration,
    timeout_error: String,
) -> Result<T, String> {
    tokio::select! {
        biased;
        _ = cancellation.canceled() => Err(DOWNLOAD_CANCELED_ERROR.to_string()),
        result = tokio::time::timeout(stall_timeout, step) => result.map_err(|_| timeout_error),
    }
}

#[tauri::command(async)]
pub fn install_downloaded_update(
    app: AppHandle,
    state: tauri::State<'_, PendingUpdateState>,
    cache_id: String,
    expected_version: String,
) -> Result<(), String> {
    ensure_update_action_allowed(get_install_source())?;
    let cached = state.take_ready(&cache_id, &expected_version)?;
    // Read and reverify disk bytes immediately before installation; never trust memory alone.
    let refreshed = match restore_cached(&app) {
        Ok(Some(ready)) if ready.record.info.cache_id == cache_id && ready.record.info.version == expected_version => {
            ready
        }
        other => {
            state.finish_install()?;
            return Err(match other {
                Err(e) => e,
                _ => "Cached update is missing or changed.".into(),
            });
        }
    };
    let ready = &refreshed.ready;
    let portable = matches!(ready, ReadyUpdate::Portable { .. });
    let install_result = match ready {
        ReadyUpdate::Installer { update, bytes } => {
            update.install(bytes).map_err(|error| format!("Failed to install update: {error}"))
        }
        ReadyUpdate::Portable { archive, version } => {
            update_portable::ensure_portable_version_is_newer(version, env!("CARGO_PKG_VERSION"))
                .and_then(|_| update_portable::launch_portable_update_helper(archive, version))
        }
    };
    if let Err(error) = install_result {
        state.restore_ready(cached)?;
        return Err(error);
    }
    if portable {
        // The helper can still fail or roll back after this process exits. Keep
        // the verified package until the upgraded application validates its version.
        schedule_portable_update_exit(app);
    } else {
        state.finish_install()?;
        let _ = update_cache::discard(&update_cache::root(&app)?);
    }
    Ok(())
}

fn schedule_portable_update_exit(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        if let Some(state) = app.try_state::<crate::CloseBehaviorState>() {
            state.allow_next_exit();
        }
        app.exit(0);
    });
}

#[cfg(test)]
mod tests {
    use super::{
        ensure_update_action_allowed, is_scoop_install_from_paths, requires_manual_update, scoop_install_root,
        should_discard_cached_update, tag_version, unsupported_scoop_update_error, wait_for_download_step,
        DownloadCancellation, InstallSource, PendingUpdateState, UpdateChannel, UpdateDownloadProgressGate,
        UpdateDownloadSource, CNB_RELEASE_DOWNLOAD_PREFIX, DOWNLOAD_CANCELED_ERROR, GITHUB_RELEASE_DOWNLOAD_PREFIX,
        OFFICIAL_UPDATE_ENDPOINTS, R2_BETA_RELEASE_DOWNLOAD_PREFIX, R2_LATEST_RELEASE_DOWNLOAD_PREFIX,
        R2_STABLE_RELEASE_DOWNLOAD_PREFIX,
    };
    use semver::Version;
    use std::{future::pending, sync::Arc, time::Duration};

    fn cached_fixture() -> super::CachedUpdate {
        super::CachedUpdate {
            record: super::CacheRecord {
                schema_version: 1,
                package_kind: "portable".into(),
                package_length: 0,
                package_sha256: super::update_cache::digest(&[]),
                info: super::DownloadedUpdate {
                    cache_id: "cached-id".into(),
                    version: "99.0.0".into(),
                    portable_mode: true,
                    release_url: String::new(),
                    release_notes: String::new(),
                    downloaded_at: 0,
                    channel: UpdateChannel::Stable,
                    release_tag: None,
                    is_promoted: true,
                },
                os: std::env::consts::OS.into(),
                arch: std::env::consts::ARCH.into(),
                manifest: None,
                signature: None,
            },
            ready: super::ReadyUpdate::Portable { archive: vec![], version: semver::Version::new(99, 0, 0) },
        }
    }

    #[test]
    fn beta_release_tag_is_preserved_and_must_match_version() {
        let version = Version::parse("0.6.60").unwrap();
        assert_eq!(
            super::release_tag_for_version(&version, Some("v0.6.60-beta.20261028.1".into())).unwrap(),
            "v0.6.60-beta.20261028.1"
        );
        assert!(super::release_tag_for_version(&version, Some("v0.6.61-beta.20261028.1".into())).is_err());
        assert_eq!(super::release_tag_for_version(&version, None).unwrap(), "v0.6.60");
    }

    #[test]
    fn offline_restore_keeps_a_same_base_beta_download_installable() {
        use tauri_plugin_updater::UpdaterExt;
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().plugins.0.insert("updater".into(), serde_json::json!({ "pubkey": "" }));
        let app =
            tauri::test::mock_builder().plugin(tauri_plugin_updater::Builder::new().build()).build(context).unwrap();
        let current = &app.package_info().version;
        let manifest = serde_json::json!({
            "version": format!("{}.{}.{}-beta.20261029.1", current.major, current.minor, current.patch),
            "platforms": {
                "test-target": { "url": "https://example.com/dbx.tar.gz", "signature": "test-signature" }
            }
        });
        let restore = |channel| {
            super::with_update_channel(app.updater_builder(), channel)
                .target("test-target")
                .endpoints(vec!["https://example.com/latest.json".parse().unwrap()])
                .unwrap()
                .build()
                .unwrap()
                .restore_update(manifest.clone())
                .unwrap()
        };
        assert!(restore(UpdateChannel::Beta).is_some());
        assert!(restore(UpdateChannel::Stable).is_none());
    }

    #[test]
    fn stale_cache_identity_and_double_install_are_rejected() {
        let state = PendingUpdateState::default();
        state.restore_ready(cached_fixture()).unwrap();
        assert!(state.take_ready("wrong-id", "99.0.0").is_err());
        assert!(state.take_ready("cached-id", "98.0.0").is_err());
        let ready = state.take_ready("cached-id", "99.0.0").unwrap();
        assert!(state.take_ready("cached-id", "99.0.0").is_err());
        state.restore_ready(ready).unwrap();
        assert!(state.take_ready("cached-id", "99.0.0").is_ok());
    }

    #[test]
    fn canceled_attempt_cannot_commit_or_publish_cache() {
        let state = PendingUpdateState::default();
        let attempt = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();
        state.cancel_download("test-attempt");
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        assert!(state.finish_download(&attempt, cached_fixture(), &root).is_err());
        assert!(!root.exists());
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_err());
        state.finish_failed_download(&attempt).unwrap();
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_ok());
    }

    #[test]
    fn cancellation_before_download_registration_is_consumed_by_that_attempt() {
        let state = PendingUpdateState::default();
        state.cancel_download("not-yet-registered");

        assert_eq!(
            state.begin_download("not-yet-registered".into(), "99.0.0".into()).unwrap_err(),
            super::DOWNLOAD_CANCELED_ERROR
        );
        assert!(matches!(state.download_state().unwrap(), super::UpdateDownloadState::Idle));
        assert!(state.begin_download("later-attempt".into(), "99.0.0".into()).is_ok());
    }

    #[test]
    fn cancel_during_commit_discards_the_package_without_freeing_the_slot_early() {
        let state = PendingUpdateState::default();
        let attempt = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();
        let guard = state.begin_commit(&attempt).unwrap();
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_err());

        state.cancel_download("test-attempt");
        assert!(attempt.is_canceled());
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_err());

        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let error = state.finish_commit(guard, cached_fixture(), &root, Ok(())).unwrap_err();
        assert_eq!(error, DOWNLOAD_CANCELED_ERROR);
        assert!(state.take_ready("cached-id", "99.0.0").is_err());
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_ok());
    }

    #[test]
    fn successful_commit_publishes_the_downloaded_package() {
        let state = PendingUpdateState::default();
        let attempt = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();
        let guard = state.begin_commit(&attempt).unwrap();
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        state.finish_commit(guard, cached_fixture(), &root, Ok(())).unwrap();
        assert!(state.take_ready("cached-id", "99.0.0").is_ok());
    }

    #[test]
    fn failed_commit_releases_the_slot_without_publishing() {
        let state = PendingUpdateState::default();
        let attempt = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();
        let guard = state.begin_commit(&attempt).unwrap();
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let error = state.finish_commit(guard, cached_fixture(), &root, Err("disk full".into())).unwrap_err();
        assert_eq!(error, "disk full");
        assert!(state.take_ready("cached-id", "99.0.0").is_err());
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_ok());
    }

    #[test]
    fn dropping_an_unfinished_commit_releases_the_slot() {
        let state = PendingUpdateState::default();
        let attempt = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();
        drop(state.begin_commit(&attempt).unwrap());
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_ok());
    }

    #[test]
    fn cleanup_failure_does_not_leave_ready_state_or_block_new_attempts() {
        let state = PendingUpdateState::default();
        state.restore_ready(cached_fixture()).unwrap();
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        // A file in place of the cache root makes deletion fail on every platform.
        std::fs::write(&root, b"not a directory").unwrap();
        assert!(state.discard_ready("cached-id", &root).is_err());
        assert!(state.take_ready("cached-id", "99.0.0").is_err());
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_ok());
        std::fs::remove_file(root).unwrap();
    }

    #[test]
    fn cache_target_requires_architecture_os_and_installation_type() {
        let record = cached_fixture().record;
        assert!(super::validate_cache_target(&record, true, "portable").is_ok());
        assert!(super::validate_cache_target(&record, false, "portable").is_err());
        assert!(super::validate_cache_target(&record, true, "nsis").is_err());
        let mut wrong_arch = record.clone();
        wrong_arch.arch = "different-architecture".into();
        assert!(super::validate_cache_target(&wrong_arch, true, "portable").is_err());
        let mut wrong_os = record;
        wrong_os.os = "different-os".into();
        assert!(super::validate_cache_target(&wrong_os, true, "portable").is_err());
    }

    #[test]
    fn all_windows_7_builds_require_manual_updates() {
        assert!(requires_manual_update(true));
        assert!(!requires_manual_update(false));
    }

    #[test]
    fn normalizes_update_tag_versions() {
        assert_eq!(tag_version("0.5.39"), "v0.5.39");
        assert_eq!(tag_version("v0.5.39"), "v0.5.39");
    }

    #[test]
    fn release_page_follows_selected_download_source() {
        assert_eq!(
            super::release_page_url(&UpdateDownloadSource::Cnb, "v0.6.81"),
            "https://cnb.cool/dbxio.com/dbx/-/releases/tag/v0.6.81"
        );
        assert_eq!(
            super::release_page_url(&UpdateDownloadSource::Official, "v0.6.81"),
            "https://github.com/t8y2/dbx/releases/tag/v0.6.81"
        );
    }

    #[test]
    fn builds_official_update_endpoints() {
        let endpoints = UpdateDownloadSource::Official.endpoints(None, UpdateChannel::Stable).unwrap();
        assert_eq!(endpoints, OFFICIAL_UPDATE_ENDPOINTS);
    }

    #[test]
    fn builds_update_endpoints_without_cnb_release_checks() {
        let endpoints = UpdateDownloadSource::Official.endpoints(Some("0.5.39"), UpdateChannel::Stable).unwrap();
        assert_eq!(
            endpoints,
            OFFICIAL_UPDATE_ENDPOINTS.iter().map(|endpoint| (*endpoint).to_string()).collect::<Vec<_>>()
        );
    }

    #[test]
    fn cnb_update_uses_cdn_manifest_before_asset_download() {
        let endpoints = UpdateDownloadSource::Cnb.endpoints(Some("0.5.39"), UpdateChannel::Stable).unwrap();
        assert_eq!(
            endpoints,
            OFFICIAL_UPDATE_ENDPOINTS.iter().map(|endpoint| (*endpoint).to_string()).collect::<Vec<_>>()
        );
    }

    #[test]
    fn beta_update_endpoints_ignore_cnb_source() {
        for source in [UpdateDownloadSource::Official, UpdateDownloadSource::Cnb] {
            let endpoints = source.endpoints(Some("0.5.39"), UpdateChannel::Beta).unwrap();
            assert_eq!(endpoints, super::BETA_UPDATE_ENDPOINTS);
        }
    }

    #[test]
    fn rewrites_github_asset_url_to_cnb() {
        let download_url = UpdateDownloadSource::Cnb
            .rewrite_download_url("https://github.com/t8y2/dbx/releases/download/v0.5.39/DBX_0.5.39_aarch64.dmg")
            .unwrap()
            .unwrap();
        assert_eq!(download_url, "https://cnb.cool/dbxio.com/dbx/-/releases/download/v0.5.39/DBX_0.5.39_aarch64.dmg");
    }

    #[test]
    fn accepts_existing_cnb_asset_url() {
        let download_url = UpdateDownloadSource::Cnb
            .rewrite_download_url("https://cnb.cool/dbxio.com/dbx/-/releases/download/v0.5.39/DBX_0.5.39_aarch64.dmg")
            .unwrap();
        assert_eq!(download_url, None);
    }

    #[test]
    fn builds_signed_official_portable_asset_candidates() {
        let candidates = UpdateDownloadSource::Official
            .portable_asset_candidates("0.5.64", "x86_64", UpdateChannel::Stable, None)
            .unwrap();
        assert_eq!(candidates.len(), 2);
        assert_eq!(
            candidates[0].archive_url,
            format!("{R2_STABLE_RELEASE_DOWNLOAD_PREFIX}DBX_0.5.64_x64-portable.zip")
        );
        assert_eq!(
            candidates[1].archive_url,
            format!("{GITHUB_RELEASE_DOWNLOAD_PREFIX}v0.5.64/DBX_0.5.64_x64-portable.zip")
        );
        assert!(candidates.iter().all(|candidate| candidate.signature_url == format!("{}.sig", candidate.archive_url)));
    }

    #[test]
    fn cnb_portable_tries_github_before_r2() {
        let candidates = UpdateDownloadSource::Cnb
            .portable_asset_candidates("v0.5.64", "aarch64", UpdateChannel::Stable, None)
            .unwrap();
        assert_eq!(candidates.len(), 3);
        assert_eq!(
            candidates[0].archive_url,
            format!("{CNB_RELEASE_DOWNLOAD_PREFIX}v0.5.64/DBX_0.5.64_arm64-portable.zip")
        );
        assert_eq!(
            candidates[1].archive_url,
            format!("{GITHUB_RELEASE_DOWNLOAD_PREFIX}v0.5.64/DBX_0.5.64_arm64-portable.zip")
        );
        assert_eq!(
            candidates[2].archive_url,
            format!("{R2_STABLE_RELEASE_DOWNLOAD_PREFIX}DBX_0.5.64_arm64-portable.zip")
        );
    }

    #[test]
    fn builds_installer_asset_candidates_for_cnb_source() {
        let candidates = UpdateDownloadSource::Cnb.installer_asset_candidates(
            "https://github.com/t8y2/dbx/releases/download/v0.5.64/DBX_0.5.64_aarch64.dmg",
            Some("0.5.64"),
            UpdateChannel::Stable,
            None,
        );
        assert_eq!(candidates.len(), 3);
        assert_eq!(candidates[0], "https://cnb.cool/dbxio.com/dbx/-/releases/download/v0.5.64/DBX_0.5.64_aarch64.dmg");
        assert_eq!(candidates[1], "https://github.com/t8y2/dbx/releases/download/v0.5.64/DBX_0.5.64_aarch64.dmg");
        assert_eq!(candidates[2], format!("{R2_STABLE_RELEASE_DOWNLOAD_PREFIX}DBX_0.5.64_aarch64.dmg"));
    }

    #[test]
    fn identifies_scoop_current_and_version_layouts() {
        for version in ["current", "0.6.60"] {
            let executable = std::path::PathBuf::from("scoop").join("apps").join("dbx").join(version).join("DBX.exe");
            assert_eq!(scoop_install_root(&executable), Some(std::path::PathBuf::from("scoop")));
        }
        assert_eq!(scoop_install_root(&std::path::PathBuf::from("Program Files").join("DBX").join("DBX.exe")), None);
    }

    #[test]
    fn scoop_install_requires_a_known_root_marker_or_environment_prefix() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("scoop");
        let exe = root.join("apps/dbx/current/DBX.exe");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        assert!(!is_scoop_install_from_paths([exe.clone()], std::iter::empty()));
        let marker = root.join("shims/scoop.cmd");
        std::fs::create_dir_all(marker.parent().unwrap()).unwrap();
        std::fs::write(marker, b"").unwrap();
        assert!(is_scoop_install_from_paths([exe.clone()], std::iter::empty()));
        assert!(is_scoop_install_from_paths([exe], [root]));
    }

    #[test]
    fn scoop_install_accepts_a_custom_root_from_the_environment() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("custom-scoop");
        let exe = root.join("apps/dbx/0.6.60/DBX.exe");
        assert!(is_scoop_install_from_paths([exe.clone()], [root.clone()]));
        assert!(!is_scoop_install_from_paths([exe], [temp.path().join("other-root")]));
    }

    #[test]
    fn scoop_update_error_points_to_scoop_command() {
        assert!(unsupported_scoop_update_error().contains("scoop update dbx"));
    }

    #[test]
    fn update_actions_are_rejected_for_scoop_managed_installs() {
        assert!(ensure_update_action_allowed(InstallSource::Native).is_ok());
        let error = ensure_update_action_allowed(InstallSource::Scoop).unwrap_err();
        assert!(error.contains("scoop update dbx"));
    }

    #[test]
    fn scoop_or_windows7_installs_discard_cached_updates() {
        assert!(!should_discard_cached_update(false, InstallSource::Native));
        assert!(should_discard_cached_update(true, InstallSource::Native));
        assert!(should_discard_cached_update(false, InstallSource::Scoop));
    }

    #[test]
    fn builds_installer_asset_candidates_for_official_source() {
        let candidates = UpdateDownloadSource::Official.installer_asset_candidates(
            "https://github.com/t8y2/dbx/releases/download/v0.5.64/DBX_0.5.64_aarch64.dmg",
            Some("0.5.64"),
            UpdateChannel::Stable,
            None,
        );
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0], format!("{R2_STABLE_RELEASE_DOWNLOAD_PREFIX}DBX_0.5.64_aarch64.dmg"));
        assert_eq!(candidates[1], "https://github.com/t8y2/dbx/releases/download/v0.5.64/DBX_0.5.64_aarch64.dmg");
        assert!(!candidates.iter().any(|url| url.contains("cnb.cool")));
    }

    #[test]
    fn beta_installer_fallbacks_use_the_prerelease_release_tag() {
        let candidates = UpdateDownloadSource::Cnb.installer_asset_candidates(
            "https://dl.dbxio.com/releases/beta/v0.6.60-beta.20261028.1/DBX_0.6.60_x64-setup.exe?v=v0.6.60-beta.20261028.1",
            Some("0.6.60"),
            UpdateChannel::Beta,
            Some("v0.6.60-beta.20261028.1"),
        );
        assert_eq!(
            candidates[0],
            "https://cnb.cool/dbxio.com/dbx/-/releases/download/v0.6.60-beta.20261028.1/DBX_0.6.60_x64-setup.exe"
        );
        assert_eq!(
            candidates[1],
            format!("{GITHUB_RELEASE_DOWNLOAD_PREFIX}v0.6.60-beta.20261028.1/DBX_0.6.60_x64-setup.exe")
        );
        assert_eq!(candidates[2], format!("{R2_BETA_RELEASE_DOWNLOAD_PREFIX}DBX_0.6.60_x64-setup.exe"));
        assert_eq!(
            candidates[3],
            "https://dl.dbxio.com/releases/beta/v0.6.60-beta.20261028.1/DBX_0.6.60_x64-setup.exe?v=v0.6.60-beta.20261028.1"
        );
        assert!(!candidates.iter().any(|url| url.contains("releases/download/v0.6.60/")));
    }

    #[test]
    fn beta_portable_candidates_never_use_stable_alias() {
        let candidates = UpdateDownloadSource::Official
            .portable_asset_candidates("0.6.60", "x86_64", UpdateChannel::Beta, None)
            .unwrap();
        assert_eq!(candidates[0].archive_url, format!("{R2_BETA_RELEASE_DOWNLOAD_PREFIX}DBX_0.6.60_x64-portable.zip"));
        assert!(!candidates
            .iter()
            .any(|candidate| candidate.archive_url.starts_with(R2_LATEST_RELEASE_DOWNLOAD_PREFIX)));
    }

    #[test]
    fn beta_portable_fallbacks_use_the_prerelease_release_tag() {
        let candidates = UpdateDownloadSource::Cnb
            .portable_asset_candidates("0.6.60", "x86_64", UpdateChannel::Beta, Some("v0.6.60-beta.20261028.1"))
            .unwrap();
        assert_eq!(
            candidates[0].archive_url,
            format!("{CNB_RELEASE_DOWNLOAD_PREFIX}v0.6.60-beta.20261028.1/DBX_0.6.60_x64-portable.zip")
        );
        assert_eq!(
            candidates[1].archive_url,
            format!("{GITHUB_RELEASE_DOWNLOAD_PREFIX}v0.6.60-beta.20261028.1/DBX_0.6.60_x64-portable.zip")
        );
    }

    #[test]
    fn emits_progress_only_when_the_visible_percentage_changes() {
        let mut gate = UpdateDownloadProgressGate::default();

        assert!(gate.should_emit(0, Some(1_000)));
        assert!(!gate.should_emit(4, Some(1_000)));
        assert!(gate.should_emit(5, Some(1_000)));
        assert!(!gate.should_emit(14, Some(1_000)));
        assert!(gate.should_emit(15, Some(1_000)));
        assert!(gate.should_emit(1_000, Some(1_000)));
    }

    #[test]
    fn keeps_unknown_length_progress_visually_stable_until_completion() {
        let mut gate = UpdateDownloadProgressGate::default();

        assert!(gate.should_emit(0, None));
        assert!(!gate.should_emit(512, None));
        assert!(!gate.should_emit(1_024, Some(0)));
        assert!(gate.should_emit(1_024, Some(1_024)));
    }

    #[test]
    fn handles_large_progress_values_without_overflow() {
        let mut gate = UpdateDownloadProgressGate::default();

        assert!(gate.should_emit(u64::MAX / 2, Some(u64::MAX)));
        assert!(gate.should_emit(u64::MAX, Some(u64::MAX)));
    }

    #[test]
    fn limits_chunk_events_to_visible_percentage_updates() {
        let total = 19_527_892_u64;
        let mut downloaded = 0_u64;
        let mut emitted = 0;
        let mut gate = UpdateDownloadProgressGate::default();

        while downloaded < total {
            downloaded = downloaded.saturating_add(16_384).min(total);
            emitted += usize::from(gate.should_emit(downloaded, Some(total)));
        }

        assert_eq!(emitted, 101);
    }

    #[test]
    fn retry_uses_an_independent_cancellation_token() {
        let state = PendingUpdateState::default();
        let first = state.begin_download("first".into(), "99.0.0".into()).unwrap();

        state.cancel_download("first");
        assert!(state.begin_download("second".into(), "99.0.0".into()).is_err());
        state.finish_failed_download(&first).unwrap();
        let second = state.begin_download("second".into(), "99.0.0".into()).unwrap();
        state.cancel_download("first");

        assert!(first.is_canceled());
        assert!(!second.is_canceled());
    }

    #[test]
    fn shared_state_reports_latest_progress_until_the_package_is_ready() {
        let state = PendingUpdateState::default();
        assert!(matches!(state.download_state().unwrap(), super::UpdateDownloadState::Idle));
        let attempt = state.begin_download("original".into(), "99.0.0".into()).unwrap();
        let progress = super::UpdateDownloadProgress {
            route: super::DownloadRoute::new(CNB_RELEASE_DOWNLOAD_PREFIX, None),
            downloaded: 70,
            total: Some(100),
            attempt_id: attempt.attempt_id.clone(),
            version: attempt.version.clone(),
        };
        *attempt.progress.lock().unwrap() = Some(progress);
        let commit = state.begin_commit(&attempt).unwrap();
        assert!(matches!(
            state.download_state().unwrap(),
            super::UpdateDownloadState::Downloading { attempt_id, version, progress: Some(progress) }
                if attempt_id == "original" && version == "99.0.0" && progress.downloaded == 70
        ));
        assert_eq!(state.begin_download("other".into(), "99.0.0".into()).unwrap_err(), super::UPDATE_BUSY_ERROR);
        state.finish_commit(commit, cached_fixture(), std::path::Path::new(""), Ok(())).unwrap();
        assert!(
            matches!(state.download_state().unwrap(), super::UpdateDownloadState::Ready { update } if update.version == "99.0.0")
        );
    }

    #[test]
    fn stale_attempt_cannot_clear_an_active_retry() {
        let state = PendingUpdateState::default();
        let first = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();
        state.cancel_download("test-attempt");
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_err());

        state.finish_failed_download(&first).unwrap();
        let second = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();

        state.finish_failed_download(&first).unwrap();

        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_err());
        assert!(!second.is_canceled());
    }

    #[test]
    fn cnb_retry_hints_prefer_retry_after_and_round_up_the_reset() {
        use super::rate_limit_delay;
        assert_eq!(rate_limit_delay(None, Some("59.478313028s")), Some(60));
        assert_eq!(rate_limit_delay(Some("3"), Some("50s")), Some(3));
        assert_eq!(rate_limit_delay(Some("invalid"), Some("1.5s")), Some(2));
        assert_eq!(rate_limit_delay(None, Some("NaNs")), None);
        assert_eq!(rate_limit_delay(None, None), None);
    }

    #[tokio::test]
    async fn installer_preserves_cnb_rate_limit_headers() {
        use tauri_plugin_updater::UpdaterExt;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // The mock app skips the desktop's rustls initialization.
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/asset", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 1024];
            assert!(socket.read(&mut request).await.unwrap() > 0);
            socket
                .write_all(b"HTTP/1.1 429 Too Many Requests\r\nX-RateLimit-Reset: 59.4s\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();
        });
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().plugins.0.insert("updater".into(), serde_json::json!({ "pubkey": "" }));
        let app =
            tauri::test::mock_builder().plugin(tauri_plugin_updater::Builder::new().build()).build(context).unwrap();
        let update = app
            .updater_builder()
            .target("test-target")
            .no_proxy()
            .endpoints(vec!["https://example.com/latest.json".parse().unwrap()])
            .unwrap()
            .build()
            .unwrap()
            .restore_update(serde_json::json!({
                "version": "99.0.0",
                "platforms": { "test-target": { "url": url, "signature": "unused" } }
            }))
            .unwrap()
            .unwrap();
        let result = update.download(|_, _| {}, || {}).await;
        assert!(
            matches!(result, Err(tauri_plugin_updater::Error::RateLimited { reset: Some(reset), .. }) if reset == "59.4s")
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn cnb_recovers_after_two_http_429_responses() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/asset", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for reply in [
                "429 Too Many Requests\r\nX-RateLimit-Reset: 0.7s\r\nContent-Length: 0\r\n\r\n",
                "429 Too Many Requests\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n",
                "200 OK\r\nContent-Length: 2\r\n\r\nok",
            ] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0; 1024];
                assert!(socket.read(&mut request).await.unwrap() > 0);
                socket.write_all(format!("HTTP/1.1 {reply}").as_bytes()).await.unwrap();
            }
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let cancellation = DownloadCancellation::default();
        let route = super::DownloadRoute::new(CNB_RELEASE_DOWNLOAD_PREFIX, None);
        let mut reports = Vec::new();
        let bytes = super::download_with_retries(
            &route,
            &cancellation,
            |status| reports.push(status.retry.map(|retry| (retry.attempt, retry.seconds))),
            || super::download_bounded_bytes(&client, &url, 32, &cancellation),
        )
        .await
        .unwrap();
        server.await.unwrap();
        assert_eq!(bytes, b"ok");
        assert_eq!(reports, [None, Some((1, 1)), None, Some((2, 1)), None]);
    }

    #[tokio::test(start_paused = true)]
    async fn cnb_without_hints_counts_down_three_retries_before_fallback() {
        let cancellation = DownloadCancellation::default();
        let route = super::DownloadRoute::new(CNB_RELEASE_DOWNLOAD_PREFIX, None);
        let mut reports = Vec::new();
        let start = tokio::time::Instant::now();
        let mut request_times = Vec::new();
        let result = super::download_with_retries(
            &route,
            &cancellation,
            |status| reports.push(status.retry.map(|retry| (retry.attempt, retry.limit, retry.seconds))),
            || {
                request_times.push(start.elapsed().as_secs());
                std::future::ready(Err::<(), _>(super::AssetError::RateLimited(None)))
            },
        )
        .await;
        assert!(matches!(result, Err(super::AssetError::RateLimited(None))));
        assert_eq!(request_times, [0, 1, 6, 16]);
        let mut expected = vec![None];
        for (attempt, delay) in [(1, 1), (2, 5), (3, 10)] {
            expected.extend((1..=delay).rev().map(|seconds| Some((attempt, 3, seconds))));
            expected.push(None);
        }
        assert_eq!(reports, expected);
    }

    #[tokio::test(start_paused = true)]
    async fn cnb_retry_budget_and_fallback_are_limited_to_rate_limits() {
        use super::{download_with_retries, AssetError, DownloadRoute};
        let cancellation = DownloadCancellation::default();
        let cnb = DownloadRoute::new(CNB_RELEASE_DOWNLOAD_PREFIX, None);
        let github = DownloadRoute::new(GITHUB_RELEASE_DOWNLOAD_PREFIX, Some((cnb.clone(), true)));
        assert_eq!(github.source, "github.com");
        assert_eq!(github.fallback_from.as_deref(), Some("cnb.cool"));
        assert!(github.rate_limited);
        let official = DownloadRoute::new(R2_BETA_RELEASE_DOWNLOAD_PREFIX, Some((github.clone(), false)));
        assert_eq!(official.source, "dl.dbxio.com");
        assert_eq!(official.fallback_from.as_deref(), Some("github.com"));
        assert!(!official.rate_limited);
        let pinned = DownloadRoute::new("https://dl.dbxio.com/releases/beta/v1/pkg", Some((official.clone(), false)));
        assert_eq!(pinned.fallback_from, official.fallback_from);
        assert!(!pinned.rate_limited);
        for (route, limit, expected, wait) in [
            (&cnb, Some(1), 4, 3),
            (&cnb, Some(8), 3, 16),
            (&cnb, Some(10), 2, 10),
            (&cnb, Some(11), 1, 0),
            (&cnb, Some(60), 1, 0),
            (&github, Some(1), 1, 0),
            (&official, Some(1), 1, 0),
            (&cnb, None, 1, 0),
        ] {
            let mut attempts = 0;
            let start = tokio::time::Instant::now();
            let result = download_with_retries(
                route,
                &cancellation,
                |_| {},
                || {
                    attempts += 1;
                    let error = match limit {
                        Some(seconds) => AssetError::RateLimited(Some(seconds)),
                        None => AssetError::Other("invalid signature".into()),
                    };
                    std::future::ready(Err::<(), _>(error))
                },
            )
            .await;
            match limit {
                Some(seconds) => assert!(matches!(result, Err(AssetError::RateLimited(Some(s))) if s == seconds)),
                None => assert!(matches!(result, Err(AssetError::Other(_)))),
            }
            assert_eq!(attempts, expected);
            assert_eq!(start.elapsed().as_secs(), wait);
        }
    }

    #[tokio::test]
    async fn cancel_during_rate_limit_countdown_prevents_another_request() {
        let cancellation = DownloadCancellation::default();
        let route = super::DownloadRoute::new(CNB_RELEASE_DOWNLOAD_PREFIX, None);
        let mut attempts = 0;
        let task = super::download_with_retries(
            &route,
            &cancellation,
            |status| {
                if let Some(retry) = status.retry {
                    assert_eq!(retry.seconds, 1);
                    cancellation.cancel();
                }
            },
            || {
                attempts += 1;
                std::future::ready(Err::<(), _>(super::AssetError::RateLimited(None)))
            },
        );
        let error = tokio::time::timeout(Duration::from_secs(1), task).await.unwrap().unwrap_err();
        assert_eq!(error.to_string(), DOWNLOAD_CANCELED_ERROR);
        assert_eq!(attempts, 1);
    }

    #[tokio::test]
    async fn cancel_wakes_portable_network_read_without_waiting_for_timeout() {
        let cancellation = Arc::new(DownloadCancellation::default());
        let task_cancellation = Arc::clone(&cancellation);
        let task = tokio::spawn(async move {
            wait_for_download_step(
                pending::<()>(),
                &task_cancellation,
                Duration::from_secs(30),
                "network timeout".to_string(),
            )
            .await
        });

        tokio::task::yield_now().await;
        cancellation.cancel();

        let result = tokio::time::timeout(Duration::from_secs(1), task).await.unwrap().unwrap();
        assert_eq!(result.unwrap_err(), DOWNLOAD_CANCELED_ERROR);
    }
}
