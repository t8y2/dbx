use super::{DisplayDevice, LinuxDrmRenderDevice, DISABLE_COMPOSITING, DISABLE_SYNC, FORCE_DMABUF, FORCE_SHM};
use crate::workspace_session::WorkspaceSessionState;
use gtk::{glib, prelude::*};
use object::Object;
use sha2::{Digest, Sha256};
use std::cell::Cell;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::Manager;
use webkit2gtk::{LoadEvent, WebProcessTerminationReason, WebViewExt};

const STABLE_FOR: Duration = Duration::from_secs(3);

// Distro updates can replace WebKitGTK without changing webkit_get_*_version.
// Look up the mapped library, then read just its ELF metadata, not the whole DSO.
pub(super) fn webkit_build() -> Option<Vec<u8>> {
    let maps = fs::read_to_string("/proc/self/maps").ok()?;
    let path = maps
        .lines()
        .filter_map(|line| Some(&line[line.find('/')?..]))
        .find(|path| path.rsplit('/').next().is_some_and(|name| name.starts_with("libwebkit2gtk-4.1.so.")))?;
    let file = File::open(path).ok()?;
    let metadata = file.metadata().ok()?;
    let reader = object::read::ReadCache::new(file);
    if let Some(id) = object::File::parse(&reader).ok().and_then(|elf| elf.build_id().ok().flatten()) {
        return Some(id.to_vec());
    }
    Some(format!("{path}:{}:{:?}", metadata.len(), metadata.modified().ok()?).into_bytes())
}

pub(super) fn marker_path(
    data_dir: &Path,
    selected: Option<&LinuxDrmRenderDevice>,
    displays: &[DisplayDevice],
    driver: &str,
    webkit: &semver::Version,
    build: Option<&[u8]>,
) -> PathBuf {
    let mut hash = Sha256::new();
    hash.update(format!("v1:{selected:?}:{displays:?}:{driver}:{webkit}:"));
    hash.update(build.unwrap_or_default());
    for name in [
        "XDG_CURRENT_DESKTOP",
        "GDK_BACKEND",
        "WEBKIT_WEB_RENDER_DEVICE_FILE",
        "__NV_PRIME_RENDER_OFFLOAD",
        "__NV_PRIME_RENDER_OFFLOAD_PROVIDER",
        "DRI_PRIME",
        DISABLE_COMPOSITING,
        "WEBKIT_DMABUF_RENDERER_DISABLE_GBM",
        DISABLE_SYNC,
        FORCE_DMABUF,
        FORCE_SHM,
    ] {
        if let Some(value) = std::env::var_os(name) {
            hash.update(name);
            hash.update(value.as_encoded_bytes());
            hash.update([0]);
        }
    }
    data_dir.join(format!(".linux-webkit-{:x}.pending", hash.finalize()))
}

// The existence of this file is enough to roll back on the next launch.
// A second instance, a manual renderer override and a compatibility-mode
// launch must never acknowledge or replace a previous attempt.
pub(crate) struct Trial {
    path: PathBuf,
    retrying_failure: bool,
}

impl Trial {
    /// Record a failure that happens before `begin` can arm the marker.
    pub(crate) fn record_failure(&self) {
        if !self.retrying_failure {
            if let Err(error) = File::create_new(&self.path) {
                eprintln!("[GPU] cannot record WebKit startup: {error}");
            }
        }
    }

    pub(crate) fn plan(path: PathBuf, retry: bool) -> Option<Self> {
        let retrying_failure = path.exists();
        if retrying_failure && !retry {
            eprintln!(
                "[GPU] previous startup did not stabilize, using compatibility mode. Retry with DBX_LINUX_GPU_RETRY=1"
            );
            return None;
        }
        Some(Self { path, retrying_failure })
    }

    pub(crate) fn begin(self) -> Option<Arc<Attempt>> {
        if !self.retrying_failure {
            if let Err(error) = File::create_new(&self.path) {
                eprintln!("[GPU] cannot record WebKit startup: {error}");
                return None;
            }
        }
        Some(Arc::new(Attempt { trial: self, finished: AtomicBool::new(false) }))
    }
}

pub(crate) struct Attempt {
    trial: Trial,
    finished: AtomicBool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Outcome {
    Stable,
    Cancelled,
    WebProcessTerminated,
}

#[derive(Default)]
struct Stability {
    first_frame: Cell<Option<(Instant, i64)>>,
}

impl Stability {
    fn observe(&self, now: Instant, frame: Option<i64>) -> bool {
        let Some(frame) = frame else {
            self.first_frame.set(None);
            return false;
        };
        if let Some((start, first)) = self.first_frame.get() {
            return frame > first && now.duration_since(start) >= STABLE_FOR;
        }
        self.first_frame.set(Some((now, frame)));
        false
    }
}

/// `TerminatedByApi` is a deliberate teardown, not a failed graphics trial.
fn termination_outcome(reason: WebProcessTerminationReason) -> Option<Outcome> {
    (reason != WebProcessTerminationReason::TerminatedByApi).then_some(Outcome::WebProcessTerminated)
}

impl Attempt {
    fn finish(&self, outcome: Outcome) {
        if self.finished.swap(true, Ordering::Relaxed) {
            return;
        }
        eprintln!("[GPU] WebKit startup {outcome:?}");
        if matches!(outcome, Outcome::Stable) || (matches!(outcome, Outcome::Cancelled) && !self.trial.retrying_failure)
        {
            if let Err(error) = fs::remove_file(&self.trial.path) {
                eprintln!("[GPU] cannot clear WebKit startup marker: {error}");
            }
        }
    }

    pub(crate) fn watch(self: Arc<Self>, window: &tauri::WebviewWindow) {
        let app = window.app_handle().clone();
        app.manage(self.clone());
        if let Err(error) = window.with_webview(move |webview| {
            let view = webview.inner();
            let attempt = self.clone();
            view.connect_web_process_terminated(move |_, reason| {
                if let Some(outcome) = termination_outcome(reason) {
                    attempt.finish(outcome);
                }
            });

            // A Wayland protocol error can kill the UI process even after JS
            // reports ready. Wait for a subsequent frame and a stable main loop.
            let stability = Rc::new(Stability::default());
            let on_load = stability.clone();
            view.connect_load_changed(move |_, event| {
                if event == LoadEvent::Started {
                    on_load.first_frame.set(None);
                }
            });
            let view = view.downgrade();
            glib::timeout_add_local(Duration::from_millis(250), move || {
                let Some(view) = view.upgrade() else {
                    self.finish(Outcome::Cancelled);
                    return glib::ControlFlow::Break;
                };
                if self.finished.load(Ordering::Relaxed) {
                    return glib::ControlFlow::Break;
                }
                let healthy = view.is_mapped()
                    && !view.is_loading()
                    && view.is_web_process_responsive()
                    && app.state::<WorkspaceSessionState>().is_ready("main");
                let frame = view.frame_clock().filter(|_| healthy).map(|clock| clock.frame_counter());
                if frame.is_some() && stability.first_frame.get().is_none() {
                    view.queue_draw();
                }
                if stability.observe(Instant::now(), frame) {
                    self.finish(Outcome::Stable);
                    return glib::ControlFlow::Break;
                }
                glib::ControlFlow::Continue
            });
        }) {
            eprintln!("[GPU] cannot watch WebKit startup: {error}");
        }
    }
}

pub(crate) fn cancel_on_clean_exit(app: &tauri::AppHandle) {
    if let Some(attempt) = app.try_state::<Arc<Attempt>>() {
        attempt.finish(Outcome::Cancelled);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_ready_needs_a_later_frame_and_uninterrupted_stability() {
        let ready = Stability::default();
        let start = Instant::now();
        assert!(!ready.observe(start, Some(1)));
        assert!(!ready.observe(start + Duration::from_millis(50), Some(3)));
        assert!(!ready.observe(start + STABLE_FOR, None));
        let reload = start + STABLE_FOR;
        assert!(!ready.observe(reload, Some(5)));
        assert!(!ready.observe(reload + STABLE_FOR, Some(5)));
        assert!(ready.observe(reload + STABLE_FOR, Some(6)));
    }

    #[test]
    fn api_termination_does_not_look_like_a_graphics_crash() {
        assert_eq!(termination_outcome(WebProcessTerminationReason::TerminatedByApi), None);
        assert_eq!(termination_outcome(WebProcessTerminationReason::Crashed), Some(Outcome::WebProcessTerminated));
    }

    #[test]
    fn fallback_exec_failure_records_the_pending_marker() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("attempt");
        Trial::plan(path.clone(), false).unwrap().record_failure();
        assert!(path.exists());
        assert!(Trial::plan(path, false).is_none());
    }

    #[test]
    fn rollback_survives_restarts_until_a_retry_stabilizes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("attempt");
        let plan = |retry| Trial::plan(path.clone(), retry);
        // Secondary launch or storage error never reaches main window creation.
        drop(plan(false).unwrap());
        assert!(!path.exists());
        let first = plan(false).unwrap().begin().unwrap();
        assert!(path.exists());
        drop(first); // Simulate abrupt host termination.
        assert!(plan(false).is_none());
        assert!(plan(false).is_none());
        plan(true).unwrap().begin().unwrap().finish(Outcome::Cancelled);
        assert!(plan(false).is_none());
        plan(true).unwrap().begin().unwrap().finish(Outcome::Stable);
        assert!(!path.exists());
        plan(false).unwrap().begin().unwrap().finish(Outcome::Cancelled);
        assert!(!path.exists());
    }

    #[test]
    fn closing_after_web_process_failure_does_not_erase_the_failure() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("attempt");
        let attempt = Trial::plan(path.clone(), false).unwrap().begin().unwrap();
        attempt.finish(Outcome::WebProcessTerminated);
        attempt.finish(Outcome::Cancelled);
        attempt.finish(Outcome::Stable);
        assert!(Trial::plan(path, false).is_none());
    }

    #[test]
    fn scope_rollback_to_the_gpu_display_and_runtime_build() {
        let dir = tempfile::tempdir().unwrap();
        let gpu = LinuxDrmRenderDevice {
            device_file: "/dev/dri/renderD129".into(),
            driver: Some("nvidia".into()),
            boot_vga: true,
            pci_id: Some((0x10de, 0x28e0)),
        };
        let display = DisplayDevice { driver: "i915".into(), device: "0000:00:02.0".into() };
        let path = |node, displays: &[DisplayDevice], driver: &str, patch, build: &[u8]| {
            marker_path(dir.path(), node, displays, driver, &semver::Version::new(2, 52, patch), Some(build))
        };
        let baseline = path(Some(&gpu), &[], "595.112.07", 6, b"ubuntu1");
        assert_eq!(baseline, path(Some(&gpu), &[], "595.112.07", 6, b"ubuntu1"));
        assert_ne!(baseline, path(None, &[], "595.112.07", 6, b"ubuntu1"));
        assert_ne!(baseline, path(Some(&gpu), &[display], "595.112.07", 6, b"ubuntu1"));
        assert_ne!(baseline, path(Some(&gpu), &[], "595.112.08", 6, b"ubuntu1"));
        assert_ne!(baseline, path(Some(&gpu), &[], "595.112.07", 7, b"ubuntu1"));
        assert_ne!(baseline, path(Some(&gpu), &[], "595.112.07", 6, b"ubuntu2"));
    }
}
