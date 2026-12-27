//! Standalone test target for the pure WebView2 location/health classifier.
//!
//! The unit tests live next to the code in `src/webview2_location.rs`, but the
//! package's own `--lib` test binary cannot run on Windows: it links tauri, whose
//! Windows dependencies (muda/rfd) import `TaskDialogIndirect` from the legacy
//! comctl32, so the process dies with 0xc0000139 (STATUS_ENTRYPOINT_NOT_FOUND)
//! before the harness starts unless the executable carries a comctl32 v6
//! manifest. Including the dependency-free module here gives the same tests a
//! target that links nothing but `std`, so `cargo test --test webview2_location`
//! works on any clean machine and in the Linux CI test job.

#[path = "../src/webview2_location.rs"]
mod webview2_location;
