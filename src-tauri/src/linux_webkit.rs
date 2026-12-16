//! Select Linux rendering workarounds before GTK or WebKit caches the environment.
mod recovery;

pub(super) use recovery::{cancel_on_clean_exit, Trial};

use super::{
    linux_appimage_requires_dmabuf_workaround, linux_drm_driver_is_software_only, linux_drm_render_devices,
    linux_nvidia_driver_from_state, linux_prefers_wayland, linux_selected_drm_render_device,
    linux_webkit_environment_override, linux_webkit_renderer, linux_webkit_switch_enabled, LinuxDrmRenderDevice,
    LinuxNvidiaDriver, LinuxWebkitRenderer,
};
use gtk::gdk::{prelude::DisplayExtManual, Display};
use semver::Version;
use std::cell::LazyCell;
use std::env::{self, var_os};
use std::ffi::OsString;
use std::fs;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

const DISABLE_RENDERER: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
const DISABLE_SYNC: &str = "__NV_DISABLE_EXPLICIT_SYNC";
const FORCE_SHM: &str = "WEBKIT_DMABUF_RENDERER_FORCE_SHM";
const FORCE_DMABUF: &str = "WEBKIT_FORCE_DMABUF_RENDERER";
const DISABLE_COMPOSITING: &str = "WEBKIT_DISABLE_COMPOSITING_MODE";
const RETRY: &str = "DBX_LINUX_GPU_RETRY";
const APPLIED: &str = "DBX_INTERNAL_WEBKIT_OVERRIDES";
const GDK_FALLBACK: &str = "DBX_INTERNAL_GDK_FALLBACK";

#[derive(Debug, Eq, PartialEq, Ord, PartialOrd)]
struct DisplayDevice {
    driver: String,
    device: PathBuf,
}

// An enabled output indicates which card is scanning out, independently
// of a WEBKIT_WEB_RENDER_DEVICE_FILE override or a PRIME offload request.
fn active_displays(drm: &Path) -> Vec<DisplayDevice> {
    let Ok(entries) = fs::read_dir(drm) else { return Vec::new() };
    let mut displays: Vec<_> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            let (card, _) = name.to_str()?.split_once('-')?;
            card.strip_prefix("card")?.parse::<u32>().ok()?;
            if fs::read_to_string(entry.path().join("enabled")).ok()?.trim() != "enabled" {
                return None;
            }
            let device = drm.join(card).join("device").canonicalize().ok()?;
            let driver = fs::read_link(device.join("driver")).ok()?.file_name()?.to_str()?.to_owned();
            Some(DisplayDevice { driver, device })
        })
        .collect();
    displays.sort();
    displays.dedup();
    displays
}

struct Graphics<'a> {
    selected: Option<&'a LinuxDrmRenderDevice>,
    renderer: LinuxWebkitRenderer,
    disable_sync: bool,
}

fn graphics<'a>(
    devices: &'a [LinuxDrmRenderDevice],
    displays: &[DisplayDevice],
    explicit: Option<&Path>,
    prime: bool,
    nvidia_loaded: bool,
    wayland: bool,
) -> Graphics<'a> {
    let nvidia = devices.iter().find(|d| d.driver.as_deref() == Some("nvidia"));
    let selected = if explicit.is_none() && prime && (nvidia_loaded || nvidia.is_some()) {
        nvidia
    } else {
        linux_selected_drm_render_device(explicit, devices)
    };
    let driver = linux_nvidia_driver_from_state(
        nvidia_loaded,
        nvidia.is_some(),
        selected.and_then(|d| d.driver.as_deref()),
        prime && explicit.is_none(),
    );
    let hardware = devices.iter().any(|d| !linux_drm_driver_is_software_only(d.driver.as_deref()));
    let renderer = linux_webkit_renderer(driver, hardware, selected, wayland);

    // NVIDIA EGL can present frames rendered on Intel. Avoid disabling
    // acceleration on the iGPU just because the NVIDIA module is loaded.
    let nvidia_display = if displays.is_empty() {
        devices.iter().any(|d| d.boot_vga && d.driver.as_deref() == Some("nvidia"))
    } else {
        displays.iter().any(|d| d.driver == "nvidia")
    };
    let disable_sync = driver == LinuxNvidiaDriver::Proprietary
        || (wayland && (nvidia_display || (prime && (nvidia_loaded || nvidia.is_some()))));
    Graphics { selected, renderer, disable_sync }
}

fn nvidia_version() -> Option<String> {
    let sys = fs::read_to_string("/sys/module/nvidia/version").ok();
    sys.as_deref().map(str::trim).filter(|v| !v.is_empty()).map(str::to_owned).or_else(|| {
        let proc = fs::read_to_string("/proc/driver/nvidia/version").ok()?;
        proc.lines().next()?.split_whitespace().find(|v| driver_series(v).is_some()).map(str::to_owned)
    })
}

fn driver_series(version: &str) -> Option<u32> {
    let (major, rest) = version.split_once('.')?;
    if rest.split('.').any(|n| n.parse::<u32>().is_err()) {
        return None;
    }
    major.parse().ok()
}

// Ubuntu LP #2168736 / Debian #1142771: old builds return before *adding*
// SHM, so even FORCE_SHM cannot repair the missing backing store.
fn broken_nvidia_package(status: &str) -> bool {
    status.split("\n\n").any(|package| {
        package.starts_with("Package: libwebkit2gtk-4.1-0\n")
            && package.lines().any(|line| {
                let Some(revision) = line.strip_prefix("Version: 2.52.6-") else { return false };
                (revision.starts_with("0ubuntu0.") && revision.ends_with(".1"))
                    || matches!(revision, "1" | "1~deb13u1" | "1ubuntu1")
            })
    })
}

fn supports_acceleration(driver: &str, webkit: &Version, broken_package: bool) -> bool {
    driver_series(driver).is_some_and(|series| series >= 555) && *webkit >= Version::new(2, 52, 6) && !broken_package
}

fn needs_shm(webkit: &Version, compositing_disabled: bool) -> bool {
    // WebKit bug 324551: 2.54.0's non-composited NVIDIA path can stay
    // blank even after avoiding the explicit sync error. SHM still draws.
    compositing_disabled && *webkit == Version::new(2, 54, 0)
}

// Tauri's in-app restart inherits our process environment. Recompute only
// the switches DBX itself set, leaving launcher and user choices intact.
fn reset_inherited_workarounds() {
    if let Ok(applied) = env::var(APPLIED) {
        for key in applied.split(',') {
            if matches!(key, DISABLE_RENDERER | DISABLE_SYNC | FORCE_SHM) && var_os(key).is_some_and(|v| v == "1") {
                env::remove_var(key);
            }
        }
        env::remove_var(APPLIED);
    }
}

struct Launch {
    trial: Option<Trial>,
    overrides: Vec<(&'static str, &'static str)>,
}

fn plan_launch(
    gpu: &Graphics<'_>,
    get: impl Fn(&str) -> Option<OsString>,
    plan_trial: impl FnOnce() -> Option<(Trial, Version)>,
) -> Launch {
    let appimage = linux_appimage_requires_dmabuf_workaround(get("APPIMAGE").as_deref());
    let trial = if gpu.renderer == LinuxWebkitRenderer::CheckNvidia && !appimage && get(DISABLE_RENDERER).is_none() {
        plan_trial()
    } else {
        None
    };
    let disable_renderer = appimage || (gpu.renderer != LinuxWebkitRenderer::Default && trial.is_none());
    let force_shm = trial.as_ref().is_some_and(|(_, webkit)| {
        get(FORCE_DMABUF).is_none()
            && needs_shm(webkit, linux_webkit_switch_enabled(get(DISABLE_COMPOSITING).as_deref()))
    });
    let mut overrides = Vec::new();
    for (key, enabled) in
        [(DISABLE_RENDERER, disable_renderer), (DISABLE_SYNC, gpu.disable_sync), (FORCE_SHM, force_shm)]
    {
        if enabled {
            if let Some(value) = linux_webkit_environment_override(get(key).as_deref(), "1") {
                overrides.push((key, value));
            }
        }
    }
    Launch { trial: trial.map(|(trial, _)| trial), overrides }
}

pub(super) fn uses_wayland() -> bool {
    Display::default().is_some_and(|display| display.backend().is_wayland())
}

fn wayland_hint(get: impl Fn(&str) -> Option<OsString>) -> bool {
    get(GDK_FALLBACK).is_none()
        && linux_prefers_wayland(
            get("WAYLAND_DISPLAY").as_deref(),
            get("XDG_SESSION_TYPE").as_deref(),
            get("GDK_BACKEND").as_deref(),
        )
}

fn fallback_command(retry: bool) -> Command {
    let mut args = env::args_os();
    let mut command = Command::new("/proc/self/exe");
    if let Some(arg0) = args.next() {
        command.arg0(arg0);
    }
    command.args(args).env(GDK_FALLBACK, "1");
    if retry {
        command.env(RETRY, "1");
    }
    command
}

fn confirm_wayland(gdk_failure: &Path, retry: bool) {
    // Tao reuses this GTK initialization and its default display. GDK may
    // have tried Wayland first but connected to X11 instead.
    gtk::init().expect("Failed to initialize GTK");
    if uses_wayland() {
        if retry && gdk_failure.exists() {
            if let Err(error) = fs::remove_file(gdk_failure) {
                eprintln!("[GPU] cannot clear GDK restart failure: {error}");
            }
        }
        return;
    }
    // GTK may have started worker threads, so it is too late to modify
    // the process environment. exec keeps the PID and precedes all app setup.
    eprintln!("[GPU] GDK fell back from Wayland, using compatibility mode");
    let error = fallback_command(retry).exec();
    eprintln!("[GPU] cannot restart in compatibility mode: {error}");
    if let Err(error) = recovery::record_gdk_failure(gdk_failure) {
        eprintln!("[GPU] cannot record GDK restart failure: {error}");
    }
    std::process::exit(1);
}

pub(super) fn configure(data_dir: &Path) -> Option<Trial> {
    reset_inherited_workarounds();
    // Only the internal GDK re-exec continues this launch. Workers and
    // subsequent in-app restarts must not inherit a one-shot retry.
    let retry = var_os(RETRY).is_some_and(|v| v == "1");
    env::remove_var(RETRY);
    let wayland = wayland_hint(|key| var_os(key));
    env::remove_var(GDK_FALLBACK);
    let gdk_failure = LazyCell::new(|| recovery::gdk_failure_path(data_dir, |key| var_os(key)));
    let devices = linux_drm_render_devices();
    let displays = active_displays(Path::new("/sys/class/drm"));
    let explicit = var_os("WEBKIT_WEB_RENDER_DEVICE_FILE")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .map(|path| path.canonicalize().unwrap_or(path));
    let prime = var_os("__NV_PRIME_RENDER_OFFLOAD").is_some_and(|v| v == "1");
    let nvidia_loaded = Path::new("/dev/nvidiactl").exists() || Path::new("/proc/driver/nvidia/version").exists();
    let gpu = graphics(&devices, &displays, explicit.as_deref(), prime, nvidia_loaded, wayland);
    let driver = gpu.selected.and_then(|d| d.driver.as_deref());
    let launch = plan_launch(
        &gpu,
        |key| var_os(key),
        || {
            if !retry && gdk_failure.exists() {
                eprintln!("[GPU] previous GDK restart failed on this display, using compatibility mode");
                return None;
            }
            let version = nvidia_version().unwrap_or_default();
            let webkit =
                wry::webview_version().ok().and_then(|v| Version::parse(&v).ok()).unwrap_or(Version::new(0, 0, 0));
            let broken = webkit == Version::new(2, 52, 6)
                && fs::read_to_string("/var/lib/dpkg/status").is_ok_and(|status| broken_nvidia_package(&status));
            let trial = if supports_acceleration(&version, &webkit, broken) {
                let trial_path = recovery::marker_path(
                    data_dir,
                    gpu.selected,
                    &displays,
                    &version,
                    &webkit,
                    recovery::webkit_build().as_deref(),
                );
                Trial::plan(trial_path, retry)
            } else {
                None
            };
            eprintln!("[GPU] NVIDIA {version} WebKitGTK {webkit} affected_package={broken} trial={}", trial.is_some());
            trial.map(|trial| (trial, webkit))
        },
    );
    let mut applied = Vec::new();
    for (key, value) in launch.overrides {
        env::set_var(key, value);
        applied.push(key);
    }
    if !applied.is_empty() {
        env::set_var(APPLIED, applied.join(","));
    }
    if launch.trial.is_some() {
        confirm_wayland(&gdk_failure, retry);
    }
    eprintln!(
        "[GPU] renderer_hint={driver:?} prime={prime} wayland_hint={wayland} displays={:?} {DISABLE_RENDERER}={:?} {DISABLE_SYNC}={:?} {FORCE_SHM}={:?}",
        displays.iter().map(|d| d.driver.as_str()).collect::<Vec<_>>(),
        var_os(DISABLE_RENDERER), var_os(DISABLE_SYNC), var_os(FORCE_SHM),
    );
    launch.trial
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn device(node: &str, driver: &str, boot_vga: bool) -> LinuxDrmRenderDevice {
        LinuxDrmRenderDevice {
            device_file: PathBuf::from("/dev/dri").join(node),
            driver: Some(driver.into()),
            boot_vga,
            pci_id: None,
        }
    }

    #[test]
    fn gdk_reexec_forwards_the_requested_retry_but_never_starts_an_x11_trial() {
        for retry in [false, true] {
            let command = fallback_command(retry);
            let enabled = |name: &str| command.get_envs().any(|(k, v)| k == name && v.is_some_and(|v| v == "1"));
            assert!(enabled(GDK_FALLBACK));
            assert_eq!(enabled(RETRY), retry);
        }
        let devices = [device("renderD128", "nvidia", true)];
        let session = |key: &str| match key {
            "WAYLAND_DISPLAY" => Some(OsString::from("missing-socket")),
            "XDG_SESSION_TYPE" => Some(OsString::from("wayland")),
            RETRY => Some(OsString::from("1")),
            _ => None,
        };
        assert!(wayland_hint(session));
        let fallback = |key: &str| if key == GDK_FALLBACK { Some(OsString::from("1")) } else { session(key) };
        let gpu = graphics(&devices, &[], None, false, true, wayland_hint(fallback));
        let launch = plan_launch(&gpu, fallback, || panic!("X11 must never plan a Wayland trial"));
        assert!(launch.trial.is_none());
        assert_eq!(launch.overrides, [("WEBKIT_DISABLE_DMABUF_RENDERER", "1"), ("__NV_DISABLE_EXPLICIT_SYNC", "1")]);
    }

    #[test]
    fn renderer_and_sync_overrides_follow_the_selected_device_and_backend() {
        let dir = tempfile::tempdir().unwrap();
        let renderer = ("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        let sync = ("__NV_DISABLE_EXPLICIT_SYNC", "1");
        for (driver, wayland, expected) in [
            ("nvidia", true, vec![sync]),
            ("nvidia", false, vec![renderer, sync]),
            ("nouveau", true, vec![renderer]),
            ("virtio_gpu", false, vec![renderer]),
            ("i915", true, vec![]),
        ] {
            let devices = [device("renderD128", driver, true)];
            let gpu = graphics(&devices, &[], None, false, driver == "nvidia", wayland);
            let launch = plan_launch(
                &gpu,
                |_| None,
                || {
                    let trial = Trial::plan(dir.path().join("wayland"), false).unwrap();
                    Some((trial, Version::new(2, 52, 6)))
                },
            );
            assert_eq!(launch.overrides, expected, "{driver}, wayland={wayland}");
            assert_eq!(launch.trial.is_some(), driver == "nvidia" && wayland);
        }
    }

    #[test]
    fn nvidia_shm_follows_webkit_compositing_values_and_manual_overrides() {
        let dir = tempfile::tempdir().unwrap();
        let devices = [device("renderD128", "nvidia", true)];
        let gpu = graphics(&devices, &[], None, false, true, true);
        let launch = |vars: &[(&str, &str)], patch| {
            plan_launch(
                &gpu,
                |key| vars.iter().find(|(name, _)| *name == key).map(|(_, value)| OsString::from(value)),
                || Some((Trial::plan(dir.path().join("wayland"), false).unwrap(), Version::new(2, 54, patch))),
            )
        };
        let compositing = "WEBKIT_DISABLE_COMPOSITING_MODE";
        let sync = ("__NV_DISABLE_EXPLICIT_SYNC", "1");
        let shm = ("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
        for value in ["1", "true", "yes", "", "00"] {
            assert_eq!(launch(&[(compositing, value)], 0).overrides, [sync, shm], "{value:?}");
        }
        assert_eq!(launch(&[], 0).overrides, [sync]);
        assert_eq!(launch(&[(compositing, "0")], 0).overrides, [sync]);
        assert_eq!(launch(&[(compositing, "true")], 1).overrides, [sync]);
        for key in ["WEBKIT_FORCE_DMABUF_RENDERER", "WEBKIT_DMABUF_RENDERER_FORCE_SHM"] {
            for value in ["0", "1", ""] {
                assert_eq!(launch(&[(compositing, "yes"), (key, value)], 0).overrides, [sync]);
            }
        }
        let manual = launch(&[("WEBKIT_DISABLE_DMABUF_RENDERER", "0"), (sync.0, "0"), (compositing, "1")], 0);
        assert!(manual.trial.is_none());
        assert!(manual.overrides.is_empty());
        let appimage = launch(&[("APPIMAGE", "/opt/DBX.AppImage"), (compositing, "1")], 0);
        assert!(appimage.trial.is_none());
        assert_eq!(appimage.overrides, [("WEBKIT_DISABLE_DMABUF_RENDERER", "1"), sync]);
    }

    #[test]
    fn display_and_render_device_can_differ_on_hybrid_laptops() {
        let dir = tempfile::tempdir().unwrap();
        let drm = dir.path();
        for (card, driver, outputs) in
            [("card1", "i915", &["eDP-1"][..]), ("card2", "nvidia", &["HDMI-A-1", "DP-1"][..])]
        {
            let device = drm.join(card).join("device");
            fs::create_dir_all(&device).unwrap();
            symlink(driver, device.join("driver")).unwrap();
            for output in outputs {
                let connector = drm.join(format!("{card}-{output}"));
                fs::create_dir(&connector).unwrap();
                fs::write(connector.join("enabled"), "enabled\n").unwrap();
            }
        }
        let devices = [device("renderD128", "i915", true), device("renderD129", "nvidia", false)];
        let displays = active_displays(drm);
        assert_eq!(displays.len(), 2);
        let intel = Some(devices[0].device_file.as_path());
        for prime in [false, true] {
            let gpu = graphics(&devices, &displays, intel, prime, true, true);
            assert_eq!(gpu.renderer, LinuxWebkitRenderer::Default);
            assert_eq!(gpu.selected, Some(&devices[0]));
            assert!(gpu.disable_sync);
        }
        assert!(!graphics(&devices, &displays, intel, false, true, false).disable_sync);
        for output in ["HDMI-A-1", "DP-1"] {
            fs::write(drm.join(format!("card2-{output}/enabled")), "disabled\n").unwrap();
        }
        let intel_only = graphics(&devices, &active_displays(drm), None, false, true, true);
        assert!(!intel_only.disable_sync);
        assert_eq!(intel_only.renderer, LinuxWebkitRenderer::Default);
    }

    #[test]
    fn nvidia_trial_requires_a_usable_node_and_native_wayland() {
        let devices = [device("renderD128", "xe", true), device("renderD129", "nvidia", false)];
        let explicit = Some(devices[1].device_file.as_path());
        for gpu in [
            graphics(&devices, &[], explicit, false, true, true),
            graphics(&devices, &[], None, true, true, true),
            graphics(&devices[1..], &[], None, false, true, true),
        ] {
            assert_eq!(gpu.renderer, LinuxWebkitRenderer::CheckNvidia);
            assert_eq!(gpu.selected, Some(&devices[1]));
            assert!(gpu.disable_sync);
        }
        for gpu in [
            graphics(&devices, &[], explicit, false, true, false),
            graphics(&devices[..1], &[], None, true, true, true),
            graphics(&devices, &[], Some(Path::new("/dev/dri/renderD888")), false, true, true),
            graphics(&[], &[], None, false, true, true),
        ] {
            assert_eq!(gpu.renderer, LinuxWebkitRenderer::Disabled);
            assert!(gpu.disable_sync);
        }
    }

    #[test]
    fn version_guards_distinguish_distro_revisions_and_shm_only_quirks() {
        let current = Version::new(2, 52, 6);
        for old in ["", "550.90.07", "595", "595.", "595.invalid"] {
            assert!(!supports_acceleration(old, &current, false));
        }
        for driver in ["555.42.02", "595.112.07"] {
            assert!(supports_acceleration(driver, &current, false));
            assert!(!supports_acceleration(driver, &Version::new(2, 52, 3), false));
            assert!(!supports_acceleration(driver, &current, true));
        }
        for (revision, affected) in [
            ("1", true),
            ("1~deb13u1", true),
            ("1ubuntu1", true),
            ("0ubuntu0.24.04.1", true),
            ("0ubuntu0.26.04.1", true),
            ("0ubuntu0.26.04.2", false),
            ("1ubuntu1.1", false),
        ] {
            let status = format!("Package: other\nVersion: 2.52.6-0ubuntu0.26.04.1\n\nPackage: libwebkit2gtk-4.1-0\nVersion: 2.52.6-{revision}\n");
            assert_eq!(broken_nvidia_package(&status), affected);
        }
        assert!(!needs_shm(&current, true));
        assert!(needs_shm(&Version::new(2, 54, 0), true));
        assert!(!needs_shm(&Version::new(2, 54, 0), false));
    }
}
