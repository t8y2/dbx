//! Select Linux rendering workarounds before GTK or WebKit caches the environment.
mod recovery;

pub(super) use recovery::{cancel_on_clean_exit, Trial};

use super::{
    linux_appimage_requires_dmabuf_workaround, linux_drm_driver_is_software_only, linux_drm_render_devices,
    linux_nvidia_driver_from_state, linux_selected_drm_render_device, linux_uses_native_wayland,
    linux_webkit_environment_override, linux_webkit_renderer, LinuxDrmRenderDevice, LinuxNvidiaDriver,
    LinuxWebkitRenderer,
};
use semver::Version;
use std::env::{self, var_os};
use std::fs;
use std::path::{Path, PathBuf};

const DISABLE_RENDERER: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
const DISABLE_SYNC: &str = "__NV_DISABLE_EXPLICIT_SYNC";
const FORCE_SHM: &str = "WEBKIT_DMABUF_RENDERER_FORCE_SHM";
const FORCE_DMABUF: &str = "WEBKIT_FORCE_DMABUF_RENDERER";
const RETRY: &str = "DBX_LINUX_GPU_RETRY";
const APPLIED: &str = "DBX_INTERNAL_WEBKIT_OVERRIDES";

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

fn apply_workarounds(disable_renderer: bool, disable_sync: bool, force_shm: bool) {
    let mut applied = Vec::new();
    for (key, enabled) in [(DISABLE_RENDERER, disable_renderer), (DISABLE_SYNC, disable_sync), (FORCE_SHM, force_shm)] {
        if enabled {
            if let Some(value) = linux_webkit_environment_override(var_os(key).as_deref(), "1") {
                env::set_var(key, value);
                applied.push(key);
            }
        }
    }
    if !applied.is_empty() {
        env::set_var(APPLIED, applied.join(","));
    }
}

pub(super) fn configure(data_dir: &Path) -> Option<Trial> {
    reset_inherited_workarounds();
    let retry = var_os(RETRY).is_some_and(|v| v == "1");
    env::remove_var(RETRY);
    let devices = linux_drm_render_devices();
    let wayland = linux_uses_native_wayland(
        var_os("WAYLAND_DISPLAY").as_deref(),
        var_os("XDG_SESSION_TYPE").as_deref(),
        var_os("GDK_BACKEND").as_deref(),
    );
    let displays = active_displays(Path::new("/sys/class/drm"));
    let explicit = var_os("WEBKIT_WEB_RENDER_DEVICE_FILE")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .map(|path| path.canonicalize().unwrap_or(path));
    let prime = var_os("__NV_PRIME_RENDER_OFFLOAD").is_some_and(|v| v == "1");
    let nvidia_loaded = Path::new("/dev/nvidiactl").exists() || Path::new("/proc/driver/nvidia/version").exists();
    let gpu = graphics(&devices, &displays, explicit.as_deref(), prime, nvidia_loaded, wayland);
    let appimage = linux_appimage_requires_dmabuf_workaround(var_os("APPIMAGE").as_deref());
    let driver = gpu.selected.and_then(|d| d.driver.as_deref());
    let mut disable_renderer = appimage || gpu.renderer != LinuxWebkitRenderer::Default;
    let mut force_shm = false;
    let mut trial = None;
    if gpu.renderer == LinuxWebkitRenderer::CheckNvidia && !appimage && var_os(DISABLE_RENDERER).is_none() {
        let version = nvidia_version().unwrap_or_default();
        let webkit = wry::webview_version().ok().and_then(|v| Version::parse(&v).ok()).unwrap_or(Version::new(0, 0, 0));
        let broken = webkit == Version::new(2, 52, 6)
            && fs::read_to_string("/var/lib/dpkg/status").is_ok_and(|status| broken_nvidia_package(&status));
        if supports_acceleration(&version, &webkit, broken) {
            let trial_path = recovery::marker_path(
                data_dir,
                gpu.selected,
                &displays,
                &version,
                &webkit,
                recovery::webkit_build().as_deref(),
            );
            trial = Trial::plan(trial_path, retry);
            disable_renderer = trial.is_none();
            force_shm = !disable_renderer
                && var_os(FORCE_DMABUF).is_none()
                && needs_shm(&webkit, var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_some_and(|v| v == "1"));
        }
        eprintln!("[GPU] NVIDIA {version} WebKitGTK {webkit} affected_package={broken} trial={}", trial.is_some());
    }
    apply_workarounds(disable_renderer, gpu.disable_sync, force_shm);
    eprintln!(
        "[GPU] renderer_hint={driver:?} prime={prime} wayland={wayland} displays={:?} {DISABLE_RENDERER}={:?} {DISABLE_SYNC}={:?} {FORCE_SHM}={:?}",
        displays.iter().map(|d| d.driver.as_str()).collect::<Vec<_>>(),
        var_os(DISABLE_RENDERER), var_os(DISABLE_SYNC), var_os(FORCE_SHM),
    );
    trial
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
