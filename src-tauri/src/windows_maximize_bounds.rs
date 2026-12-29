//! Windows borderless maximized-window work-area guard.
//!
//! ## Why this exists
//!
//! DBX runs undecorated (`decorations: false`) desktop windows on Windows.
//! Upstream `tao` clamps the *client* rectangle to `MONITORINFO.rcWork` inside
//! `WM_NCCALCSIZE`, but leaves `MINMAXINFO.ptMaxPosition` and
//! `MINMAXINFO.ptMaxSize` untouched inside `WM_GETMINMAXINFO`.
//!
//! When a borderless window loses `WS_CAPTION` / `WS_THICKFRAME` (or when a
//! cloud desktop / VDI shell computes maximized bounds without standard frame
//! styles), Windows defaults `ptMaxPosition` / `ptMaxSize` to the full monitor
//! rectangle (`rcMonitor`) instead of the desktop work area (`rcWork`):
//!
//! 1. The outer HWND covers the Windows taskbar (`GetWindowRect == rcMonitor`),
//!    triggering Explorer's fullscreen heuristic so the taskbar is pushed behind
//!    the window and can stay stuck hidden even after unmaximizing.
//! 2. Because `tao`'s `WM_NCCALCSIZE` still clips the WebView2 client area to
//!    `rcWork`, the strip overlapping the taskbar becomes an unpainted
//!    non-client band (solid black with GPU compositing, solid white with
//!    `--disable-gpu`).
//!
//! Installing a lightweight Win32 window subclass that sets `ptMaxPosition` and
//! `ptMaxSize` from `GetMonitorInfoW().rcWork` in `WM_GETMINMAXINFO` (and
//! clamps secondary-monitor over-expansion in the paired `WM_WINDOWPOSCHANGING`)
//! keeps maximized undecorated windows strictly within the monitor work area
//! while leaving true fullscreen (`SetWindowPos` to `rcMonitor`) untouched.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ScreenRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl ScreenRect {
    pub(crate) const fn width(self) -> i32 {
        self.right.saturating_sub(self.left)
    }

    pub(crate) const fn height(self) -> i32 {
        self.bottom.saturating_sub(self.top)
    }

    pub(crate) const fn is_valid(self) -> bool {
        self.right > self.left && self.bottom > self.top
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct AutoHideEdges {
    pub left: bool,
    pub top: bool,
    pub right: bool,
    pub bottom: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct MaximizedBounds {
    /// Coordinates for `MINMAXINFO.ptMaxPosition` relative to the monitor origin.
    pub max_position: (i32, i32),
    /// Dimensions for `MINMAXINFO.ptMaxSize`.
    pub max_size: (i32, i32),
    /// Effective desktop work-area rectangle in virtual-screen coordinates.
    pub work_rect: ScreenRect,
}

/// Computes maximized outer-window bounds strictly inside `work`, reserving a
/// 1 px edge inset whenever an auto-hide taskbar sits on an edge that touches
/// `monitor` so the taskbar can still reveal and Explorer does not mistake the
/// maximized borderless window for a fullscreen application.
pub(crate) fn compute_maximized_bounds(
    monitor: ScreenRect,
    work: ScreenRect,
    auto_hide: AutoHideEdges,
) -> Option<MaximizedBounds> {
    if !monitor.is_valid() || !work.is_valid() {
        return None;
    }

    let mut effective_work = work;
    if auto_hide.left && effective_work.left == monitor.left && effective_work.width() > 1 {
        effective_work.left += 1;
    }
    if auto_hide.top && effective_work.top == monitor.top && effective_work.height() > 1 {
        effective_work.top += 1;
    }
    if auto_hide.right && effective_work.right == monitor.right && effective_work.width() > 1 {
        effective_work.right -= 1;
    }
    if auto_hide.bottom && effective_work.bottom == monitor.bottom && effective_work.height() > 1 {
        effective_work.bottom -= 1;
    }

    if !effective_work.is_valid() {
        return None;
    }

    Some(MaximizedBounds {
        max_position: (effective_work.left - monitor.left, effective_work.top - monitor.top),
        max_size: (effective_work.width(), effective_work.height()),
        work_rect: effective_work,
    })
}

/// Applies `bounds` to `MINMAXINFO` fields without shrinking `ptMaxTrackSize`
/// (which could otherwise prevent true fullscreen or large secondary displays).
pub(crate) fn apply_maximized_bounds_to_minmax(
    pt_max_position: &mut (i32, i32),
    pt_max_size: &mut (i32, i32),
    pt_max_track_size: &mut (i32, i32),
    bounds: MaximizedBounds,
) {
    *pt_max_position = bounds.max_position;
    *pt_max_size = bounds.max_size;
    if pt_max_track_size.0 > 0 && pt_max_track_size.0 < bounds.max_size.0 {
        pt_max_track_size.0 = bounds.max_size.0;
    }
    if pt_max_track_size.1 > 0 && pt_max_track_size.1 < bounds.max_size.1 {
        pt_max_track_size.1 = bounds.max_size.1;
    }
}

/// Clamps a maximized `WINDOWPOS` rectangle back to `work_rect` when Windows
/// still proposes coordinates extending outside `work_rect` (for example on a
/// secondary monitor larger than the primary monitor where `user32` adds a
/// monitor-size delta to `ptMaxSize`, or when a VDI shell ignores
/// `WM_GETMINMAXINFO`).
pub(crate) fn clamp_maximized_window_pos(proposed: ScreenRect, work_rect: ScreenRect) -> Option<ScreenRect> {
    if !proposed.is_valid() || !work_rect.is_valid() {
        return None;
    }
    let overflows = proposed.left < work_rect.left
        || proposed.top < work_rect.top
        || proposed.right > work_rect.right
        || proposed.bottom > work_rect.bottom;
    overflows.then_some(work_rect)
}

/// Returns whether a window label should receive the Windows maximized-bounds
/// guard. Floating drag previews are tiny transparent overlays that are never
/// maximized.
pub(crate) fn should_install_maximize_bounds_for_label(label: &str) -> bool {
    !label.is_empty() && !label.starts_with("dbx-tab-drag-preview")
}

#[cfg(target_os = "windows")]
mod win32 {
    use super::{
        apply_maximized_bounds_to_minmax, clamp_maximized_window_pos, compute_maximized_bounds,
        should_install_maximize_bounds_for_label, AutoHideEdges, MaximizedBounds, ScreenRect,
    };
    use std::mem::size_of;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromRect, MonitorFromWindow, HMONITOR, MONITORINFO, MONITOR_DEFAULTTONEAREST,
        MONITOR_DEFAULTTONULL,
    };
    use windows_sys::Win32::UI::Shell::{
        DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SHAppBarMessage, SetWindowSubclass, ABE_BOTTOM,
        ABE_LEFT, ABE_RIGHT, ABE_TOP, ABM_GETAUTOHIDEBAR, ABM_GETAUTOHIDEBAREX, APPBARDATA,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongW, GWL_STYLE, MINMAXINFO, MONITORINFOF_PRIMARY, SWP_NOSIZE, WINDOWPOS, WM_GETMINMAXINFO,
        WM_NCDESTROY, WM_WINDOWPOSCHANGING, WS_MAXIMIZE,
    };

    /// Unique subclass ID (`"DBX1"`) so we coexist cleanly with `tao` and
    /// `tauri-runtime-wry`'s resize border subclass.
    const MAXIMIZE_BOUNDS_SUBCLASS_ID: usize = 0x4442_5831;

    #[derive(Default)]
    struct SubclassState {
        /// Set when `WM_GETMINMAXINFO` runs so the immediately paired
        /// `WM_WINDOWPOSCHANGING` during a maximize transition can clamp
        /// secondary-monitor over-expansion without touching fullscreen
        /// `SetWindowPos` calls.
        pending_maximize_clamp: bool,
    }

    fn rect_from_win32(rect: RECT) -> ScreenRect {
        ScreenRect { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
    }

    unsafe fn has_auto_hide_taskbar(edge: u32, monitor_rect: RECT, is_primary: bool) -> bool {
        let mut app_bar_ex =
            APPBARDATA { cbSize: size_of::<APPBARDATA>() as u32, uEdge: edge, rc: monitor_rect, ..std::mem::zeroed() };
        if SHAppBarMessage(ABM_GETAUTOHIDEBAREX, &mut app_bar_ex) != 0 {
            return true;
        }
        if is_primary {
            let mut app_bar = APPBARDATA { cbSize: size_of::<APPBARDATA>() as u32, uEdge: edge, ..std::mem::zeroed() };
            return SHAppBarMessage(ABM_GETAUTOHIDEBAR, &mut app_bar) != 0;
        }
        false
    }

    unsafe fn maximized_bounds_for_monitor(monitor: HMONITOR) -> Option<(ScreenRect, MaximizedBounds)> {
        if monitor.is_null() {
            return None;
        }
        let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..std::mem::zeroed() };
        if GetMonitorInfoW(monitor, &mut info) == 0 {
            return None;
        }
        let monitor_rect = rect_from_win32(info.rcMonitor);
        let work_rect = rect_from_win32(info.rcWork);
        let is_primary = (info.dwFlags & MONITORINFOF_PRIMARY) != 0;
        // Only query the shell appbar API for edges where `rcWork` actually
        // touches `rcMonitor`; visible taskbars already shrink `rcWork`.
        let auto_hide = AutoHideEdges {
            left: work_rect.left == monitor_rect.left && has_auto_hide_taskbar(ABE_LEFT, info.rcMonitor, is_primary),
            top: work_rect.top == monitor_rect.top && has_auto_hide_taskbar(ABE_TOP, info.rcMonitor, is_primary),
            right: work_rect.right == monitor_rect.right
                && has_auto_hide_taskbar(ABE_RIGHT, info.rcMonitor, is_primary),
            bottom: work_rect.bottom == monitor_rect.bottom
                && has_auto_hide_taskbar(ABE_BOTTOM, info.rcMonitor, is_primary),
        };
        let bounds = compute_maximized_bounds(monitor_rect, work_rect, auto_hide)?;
        Some((monitor_rect, bounds))
    }

    unsafe extern "system" fn maximize_bounds_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        subclass_id: usize,
        ref_data: usize,
    ) -> LRESULT {
        match msg {
            WM_GETMINMAXINFO => {
                // Let `tao` populate `ptMinTrackSize` / `ptMaxTrackSize` first.
                let result = DefSubclassProc(hwnd, msg, wparam, lparam);
                if lparam != 0 {
                    let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                    if let Some((_, bounds)) = maximized_bounds_for_monitor(monitor) {
                        let mmi = &mut *(lparam as *mut MINMAXINFO);
                        let mut max_pos = (mmi.ptMaxPosition.x, mmi.ptMaxPosition.y);
                        let mut max_size = (mmi.ptMaxSize.x, mmi.ptMaxSize.y);
                        let mut max_track = (mmi.ptMaxTrackSize.x, mmi.ptMaxTrackSize.y);
                        apply_maximized_bounds_to_minmax(&mut max_pos, &mut max_size, &mut max_track, bounds);
                        mmi.ptMaxPosition.x = max_pos.0;
                        mmi.ptMaxPosition.y = max_pos.1;
                        mmi.ptMaxSize.x = max_size.0;
                        mmi.ptMaxSize.y = max_size.1;
                        mmi.ptMaxTrackSize.x = max_track.0;
                        mmi.ptMaxTrackSize.y = max_track.1;
                        if ref_data != 0 {
                            let state = &mut *(ref_data as *mut SubclassState);
                            state.pending_maximize_clamp = true;
                        }
                    }
                }
                result
            }
            WM_WINDOWPOSCHANGING => {
                if ref_data != 0 && lparam != 0 {
                    let state = &mut *(ref_data as *mut SubclassState);
                    let wp = &mut *(lparam as *mut WINDOWPOS);
                    if (wp.flags & SWP_NOSIZE) == 0 {
                        let pending = state.pending_maximize_clamp;
                        state.pending_maximize_clamp = false;
                        let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
                        if pending && (style & WS_MAXIMIZE) != 0 && wp.cx > 0 && wp.cy > 0 {
                            let proposed_win =
                                RECT { left: wp.x, top: wp.y, right: wp.x + wp.cx, bottom: wp.y + wp.cy };
                            let mut monitor = MonitorFromRect(&proposed_win, MONITOR_DEFAULTTONULL);
                            if monitor.is_null() {
                                monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                            }
                            if let Some((_, bounds)) = maximized_bounds_for_monitor(monitor) {
                                let proposed = rect_from_win32(proposed_win);
                                if let Some(clamped) = clamp_maximized_window_pos(proposed, bounds.work_rect) {
                                    wp.x = clamped.left;
                                    wp.y = clamped.top;
                                    wp.cx = clamped.width();
                                    wp.cy = clamped.height();
                                }
                            }
                        }
                    }
                }
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(hwnd, Some(maximize_bounds_subclass_proc), subclass_id);
                if ref_data != 0 {
                    drop(Box::from_raw(ref_data as *mut SubclassState));
                }
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            _ => DefSubclassProc(hwnd, msg, wparam, lparam),
        }
    }

    /// Idempotently attaches the maximized-bounds subclass to a raw Win32 HWND.
    pub(crate) fn install_for_hwnd(hwnd: HWND) -> bool {
        if hwnd.is_null() {
            return false;
        }
        unsafe {
            let mut existing_ref_data: usize = 0;
            if GetWindowSubclass(
                hwnd,
                Some(maximize_bounds_subclass_proc),
                MAXIMIZE_BOUNDS_SUBCLASS_ID,
                &mut existing_ref_data,
            ) != 0
            {
                return true;
            }
            let state_ptr = Box::into_raw(Box::new(SubclassState::default())) as usize;
            let attached =
                SetWindowSubclass(hwnd, Some(maximize_bounds_subclass_proc), MAXIMIZE_BOUNDS_SUBCLASS_ID, state_ptr);
            if attached == 0 {
                drop(Box::from_raw(state_ptr as *mut SubclassState));
                return false;
            }
            true
        }
    }

    pub(crate) fn install_for_webview_window<R: tauri::Runtime>(
        window: &tauri::WebviewWindow<R>,
        force_undecorated: bool,
    ) {
        if !should_install_maximize_bounds_for_label(window.label()) {
            return;
        }
        if !force_undecorated && window.is_decorated().unwrap_or(true) {
            return;
        }
        let Ok(hwnd) = window.hwnd() else {
            return;
        };
        let _ = install_for_hwnd(hwnd.0 as HWND);
    }
}

#[cfg(target_os = "windows")]
pub(crate) use win32::install_for_webview_window;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_desktop_work_area_clamps_maximized_window_above_taskbar() {
        // Exact cloud-desktop reproduction: 1530x785 display with 40 px taskbar at bottom.
        let monitor = ScreenRect { left: 0, top: 0, right: 1530, bottom: 785 };
        let work = ScreenRect { left: 0, top: 0, right: 1530, bottom: 745 };

        let bounds = compute_maximized_bounds(monitor, work, AutoHideEdges::default()).unwrap();
        assert_eq!(bounds.max_position, (0, 0));
        assert_eq!(bounds.max_size, (1530, 745));
        assert_eq!(bounds.work_rect, work);
    }

    #[test]
    fn supports_top_left_and_right_docked_taskbars() {
        let monitor = ScreenRect { left: 0, top: 0, right: 1920, bottom: 1080 };

        let top_bar = compute_maximized_bounds(
            monitor,
            ScreenRect { left: 0, top: 48, right: 1920, bottom: 1080 },
            AutoHideEdges::default(),
        )
        .unwrap();
        assert_eq!(top_bar.max_position, (0, 48));
        assert_eq!(top_bar.max_size, (1920, 1032));

        let left_bar = compute_maximized_bounds(
            monitor,
            ScreenRect { left: 64, top: 0, right: 1920, bottom: 1080 },
            AutoHideEdges::default(),
        )
        .unwrap();
        assert_eq!(left_bar.max_position, (64, 0));
        assert_eq!(left_bar.max_size, (1856, 1080));

        let right_bar = compute_maximized_bounds(
            monitor,
            ScreenRect { left: 0, top: 0, right: 1856, bottom: 1080 },
            AutoHideEdges::default(),
        )
        .unwrap();
        assert_eq!(right_bar.max_position, (0, 0));
        assert_eq!(right_bar.max_size, (1856, 1080));
    }

    #[test]
    fn reserves_one_pixel_only_when_auto_hide_edge_touches_monitor() {
        let monitor = ScreenRect { left: 0, top: 0, right: 1530, bottom: 785 };

        let auto_hidden =
            compute_maximized_bounds(monitor, monitor, AutoHideEdges { bottom: true, ..AutoHideEdges::default() })
                .unwrap();
        assert_eq!(auto_hidden.max_position, (0, 0));
        assert_eq!(auto_hidden.max_size, (1530, 784));
        assert_eq!(auto_hidden.work_rect.bottom, 784);

        // Visible taskbar already shrinks `rcWork.bottom`; do not double-inset.
        let visible_taskbar = compute_maximized_bounds(
            monitor,
            ScreenRect { left: 0, top: 0, right: 1530, bottom: 745 },
            AutoHideEdges { bottom: true, ..AutoHideEdges::default() },
        )
        .unwrap();
        assert_eq!(visible_taskbar.max_size, (1530, 745));
    }

    #[test]
    fn computes_relative_position_for_secondary_monitor_and_clamps_overflow() {
        let monitor = ScreenRect { left: 1920, top: 0, right: 4480, bottom: 1440 };
        let work = ScreenRect { left: 1920, top: 0, right: 4480, bottom: 1392 };

        let bounds = compute_maximized_bounds(monitor, work, AutoHideEdges::default()).unwrap();
        assert_eq!(bounds.max_position, (0, 0));
        assert_eq!(bounds.max_size, (2560, 1392));

        // Secondary monitor larger than primary can receive an inflated WINDOWPOS.
        let inflated = ScreenRect { left: 1920, top: 0, right: 5120, bottom: 1752 };
        assert_eq!(clamp_maximized_window_pos(inflated, bounds.work_rect), Some(work));

        // Exact work area does not need modification.
        assert_eq!(clamp_maximized_window_pos(work, bounds.work_rect), None);

        // Window covering the taskbar on the primary display is clamped back to work area.
        let covering_taskbar = ScreenRect { left: 0, top: 0, right: 1530, bottom: 785 };
        let cloud_work = ScreenRect { left: 0, top: 0, right: 1530, bottom: 745 };
        assert_eq!(clamp_maximized_window_pos(covering_taskbar, cloud_work), Some(cloud_work));
    }

    #[test]
    fn applies_minmax_without_shrinking_larger_track_size() {
        let bounds = compute_maximized_bounds(
            ScreenRect { left: 0, top: 0, right: 2560, bottom: 1440 },
            ScreenRect { left: 0, top: 0, right: 2560, bottom: 1392 },
            AutoHideEdges::default(),
        )
        .unwrap();

        let mut max_pos = (-8, -8);
        let mut max_size = (1530, 785);
        let mut max_track = (1920, 1080);
        apply_maximized_bounds_to_minmax(&mut max_pos, &mut max_size, &mut max_track, bounds);
        assert_eq!(max_pos, (0, 0));
        assert_eq!(max_size, (2560, 1392));
        assert_eq!(max_track, (2560, 1392));

        // Already larger track size (e.g. multi-monitor virtual desktop) is preserved.
        let mut large_track = (5120, 2160);
        apply_maximized_bounds_to_minmax(&mut max_pos, &mut max_size, &mut large_track, bounds);
        assert_eq!(large_track, (5120, 2160));
    }

    #[test]
    fn skips_drag_preview_window_label() {
        assert!(should_install_maximize_bounds_for_label("main"));
        assert!(should_install_maximize_bounds_for_label("workspace-2"));
        assert!(should_install_maximize_bounds_for_label("detached-tab-1"));
        assert!(should_install_maximize_bounds_for_label("plugin-floating-foo"));
        assert!(!should_install_maximize_bounds_for_label("dbx-tab-drag-preview"));
        assert!(!should_install_maximize_bounds_for_label(""));
    }

    #[cfg(target_os = "windows")]
    mod win32_live_tests {
        use super::super::win32::install_for_hwnd;
        use super::super::ScreenRect;
        use std::mem::size_of;
        use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
        use windows_sys::Win32::Graphics::Gdi::{
            GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
        };
        use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, GetWindowRect, RegisterClassW, SetWindowPos, ShowWindow,
            SWP_NOACTIVATE, SWP_NOZORDER, SW_MAXIMIZE, SW_RESTORE, WNDCLASSW, WS_CAPTION, WS_MAXIMIZEBOX,
            WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU, WS_THICKFRAME,
        };

        unsafe extern "system" fn test_wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }

        fn wide(s: &str) -> Vec<u16> {
            s.encode_utf16().chain(std::iter::once(0)).collect()
        }

        fn create_test_hwnd(class_name: &str, style: u32) -> HWND {
            unsafe {
                let hinstance = GetModuleHandleW(std::ptr::null());
                let class_w = wide(class_name);
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(test_wnd_proc),
                    hInstance: hinstance,
                    lpszClassName: class_w.as_ptr(),
                    ..std::mem::zeroed()
                };
                RegisterClassW(&wc);
                let title_w = wide("dbx-maximize-bounds-test");
                let hwnd = CreateWindowExW(
                    0,
                    class_w.as_ptr(),
                    title_w.as_ptr(),
                    style,
                    100,
                    100,
                    640,
                    480,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    hinstance,
                    std::ptr::null(),
                );
                assert!(!hwnd.is_null(), "CreateWindowExW failed");
                hwnd
            }
        }

        fn window_rect(hwnd: HWND) -> ScreenRect {
            unsafe {
                let mut rect: RECT = std::mem::zeroed();
                assert_ne!(GetWindowRect(hwnd, &mut rect), 0);
                ScreenRect { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
            }
        }

        fn monitor_and_work(hwnd: HWND) -> (ScreenRect, ScreenRect) {
            unsafe {
                let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                assert!(!monitor.is_null());
                let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..std::mem::zeroed() };
                assert_ne!(GetMonitorInfoW(monitor, &mut info), 0);
                (
                    ScreenRect {
                        left: info.rcMonitor.left,
                        top: info.rcMonitor.top,
                        right: info.rcMonitor.right,
                        bottom: info.rcMonitor.bottom,
                    },
                    ScreenRect {
                        left: info.rcWork.left,
                        top: info.rcWork.top,
                        right: info.rcWork.right,
                        bottom: info.rcWork.bottom,
                    },
                )
            }
        }

        #[test]
        fn borderless_popup_without_caption_or_thickframe_maximizes_inside_work_area() {
            // Reproduces the exact style seen on cloud desktops (no WS_CAPTION / WS_THICKFRAME).
            let unguarded = create_test_hwnd(
                "DBXMaximizeBoundsTestPopupUnguarded",
                WS_POPUP | WS_SYSMENU | WS_MAXIMIZEBOX | WS_MINIMIZEBOX,
            );
            let (monitor, work) = monitor_and_work(unguarded);
            unsafe {
                ShowWindow(unguarded, SW_MAXIMIZE);
            }
            let unguarded_rect = window_rect(unguarded);
            unsafe {
                DestroyWindow(unguarded);
            }
            if work != monitor {
                assert_eq!(unguarded_rect, monitor, "expected unguarded WS_POPUP to reproduce taskbar occlusion");
            }

            let hwnd =
                create_test_hwnd("DBXMaximizeBoundsTestPopup", WS_POPUP | WS_SYSMENU | WS_MAXIMIZEBOX | WS_MINIMIZEBOX);
            assert!(install_for_hwnd(hwnd));
            // Installing a second time must be idempotent.
            assert!(install_for_hwnd(hwnd));

            let (monitor, work) = monitor_and_work(hwnd);
            unsafe {
                ShowWindow(hwnd, SW_MAXIMIZE);
            }
            let maximized = window_rect(hwnd);
            assert!(
                maximized.left >= work.left
                    && maximized.top >= work.top
                    && maximized.right <= work.right
                    && maximized.bottom <= work.bottom,
                "maximized borderless popup {maximized:?} overflowed work area {work:?} (monitor {monitor:?})"
            );

            // True fullscreen SetWindowPos must remain unclamped.
            unsafe {
                ShowWindow(hwnd, SW_RESTORE);
                SetWindowPos(
                    hwnd,
                    std::ptr::null_mut(),
                    monitor.left,
                    monitor.top,
                    monitor.width(),
                    monitor.height(),
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
            let fullscreen = window_rect(hwnd);
            assert_eq!(fullscreen, monitor);

            unsafe {
                DestroyWindow(hwnd);
            }
        }

        #[test]
        fn undecorated_window_with_caption_and_thickframe_maximizes_inside_work_area() {
            // Matches tao's default undecorated+shadow window style (WS_CAPTION | WS_THICKFRAME).
            let hwnd = create_test_hwnd(
                "DBXMaximizeBoundsTestOverlapped",
                WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MAXIMIZEBOX | WS_MINIMIZEBOX,
            );
            assert!(install_for_hwnd(hwnd));

            let (monitor, work) = monitor_and_work(hwnd);
            unsafe {
                ShowWindow(hwnd, SW_MAXIMIZE);
            }
            let maximized = window_rect(hwnd);
            if work.bottom < monitor.bottom {
                assert!(
                    maximized.bottom < monitor.bottom,
                    "maximized overlapped window {maximized:?} covered full monitor {monitor:?} (work {work:?})"
                );
            }
            assert!(maximized.right - maximized.left >= work.width());
            assert!(maximized.bottom - maximized.top >= work.height());

            unsafe {
                DestroyWindow(hwnd);
            }
        }
    }
}
