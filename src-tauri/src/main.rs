// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "windows")]
    if std::env::args_os().skip(1).eq(["--dbx-unregister-file-associations"]) {
        dbx_lib::unregister_file_associations();
        return;
    }
    if dbx_lib::run_backup_worker_if_requested() {
        return;
    }
    #[cfg(target_os = "linux")]
    gtk::glib::set_prgname(Some("DBX"));
    dbx_lib::run();
}
