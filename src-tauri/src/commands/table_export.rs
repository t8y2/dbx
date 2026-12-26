use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::{AppHandle, Emitter, EventTarget, State, WebviewWindow};

use crate::commands::connection::AppState;

use dbx_core::query_result_export::StagedExportTarget;
use dbx_core::table_export::{ExportCompletion, TableExportCancellation, TableExportInvocation};
pub use dbx_core::table_export::{ExportStatus, TableExportProgress};

#[derive(Clone, Default)]
pub struct TableExportTasks(Arc<Mutex<HashMap<String, Arc<TableExportTask>>>>);

struct TableExportTask {
    destination: PathBuf,
    replace_existing: bool,
    owner_window: Option<String>,
    cancellation: TableExportCancellation,
    // Cancelling and publishing are mutually exclusive. A cancellation may
    // still win while the staged file is being synchronized.
    publishing: Mutex<bool>,
}

impl TableExportTask {
    fn cancel(&self) {
        let publishing = self.publishing.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !*publishing {
            self.cancellation.cancel();
        }
    }

    fn begin_publishing(&self) -> Result<(), String> {
        let mut publishing = self.publishing.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.cancellation.is_cancelled() {
            return Err("Export cancelled".to_string());
        }
        *publishing = true;
        Ok(())
    }

    fn commit(&self, target: StagedExportTarget) -> ExportCompletion {
        target.commit_with_completion_after(|| {
            ensure_writable_destination(&self.destination, self.replace_existing)?;
            self.begin_publishing()
        })
    }

    fn stage(&self) -> Result<StagedExportTarget, String> {
        ensure_writable_destination(&self.destination, self.replace_existing)?;
        if self.replace_existing {
            StagedExportTarget::new(&self.destination)
        } else {
            StagedExportTarget::new_exclusive(&self.destination)
        }
    }
}

struct TableExportLease {
    registry: TableExportTasks,
    id: String,
    task: Arc<TableExportTask>,
}

pub(crate) struct StagedTableOutput {
    // Drop the scratch file before releasing the destination on an early return.
    target: StagedExportTarget,
    lease: TableExportLease,
}

impl StagedTableOutput {
    pub(crate) fn path(&self) -> &Path {
        self.target.path()
    }

    pub(crate) fn commit(self) -> Result<(), String> {
        let ExportCompletion { result, cleanup } = self.lease.task.commit(self.target);
        match (result, cleanup) {
            (Err(error), Err(cleanup)) => Err(format!("{error}. {cleanup}")),
            (result, Ok(())) => result,
            (Ok(()), Err(cleanup)) => Err(cleanup),
        }
    }
}

impl Drop for TableExportLease {
    fn drop(&mut self) {
        self.registry.active().remove(&self.id);
    }
}

impl TableExportTasks {
    fn active(&self) -> MutexGuard<'_, HashMap<String, Arc<TableExportTask>>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn start(&self, id: &str, destination: &str, owner_window: Option<&str>) -> Result<TableExportLease, String> {
        let (destination, replace_existing) = resolve_destination(Path::new(destination))?;
        let mut active = self.active();
        if active.contains_key(id) {
            return Err("A table export with this ID is already running".to_string());
        }
        if active.values().any(|task| same_destination(&task.destination, &destination)) {
            return Err("Another table export is already using this destination".to_string());
        }
        let task = Arc::new(TableExportTask {
            destination,
            replace_existing,
            owner_window: owner_window.map(ToOwned::to_owned),
            cancellation: TableExportCancellation::default(),
            publishing: Mutex::new(false),
        });
        active.insert(id.to_string(), task.clone());
        Ok(TableExportLease { registry: self.clone(), id: id.to_string(), task })
    }

    pub(crate) fn stage_output(&self, destination: &str) -> Result<StagedTableOutput, String> {
        let lease = self.start(&uuid::Uuid::new_v4().to_string(), destination, None)?;
        let target = lease.task.stage()?;
        Ok(StagedTableOutput { lease, target })
    }

    async fn stage_after_preflight(
        &self,
        id: &str,
        destination: &str,
        owner_window: &str,
        preflight: impl Future<Output = Result<(), String>>,
    ) -> Result<StagedTableOutput, String> {
        let lease = self.start(id, destination, Some(owner_window))?;
        preflight.await?;
        let target = lease.task.stage()?;
        Ok(StagedTableOutput { lease, target })
    }

    fn cancel(&self, id: &str, owner_window: &str) {
        let task = self.active().get(id).filter(|task| task.owner_window.as_deref() == Some(owner_window)).cloned();
        if let Some(task) = task {
            task.cancel();
        }
    }
}

fn resolve_destination(destination: &Path) -> Result<(PathBuf, bool), String> {
    let name = destination.file_name().ok_or_else(|| "Export destination must name a file".to_string())?;
    #[cfg(windows)]
    if name.to_string_lossy().contains(':') {
        return Err("Export destination must name a regular file".to_string());
    }
    let (resolved, replace_existing) = match std::fs::symlink_metadata(destination) {
        Ok(_) => (
            std::fs::canonicalize(destination)
                .map_err(|error| format!("Failed to resolve export destination: {error}"))?,
            true,
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let parent = destination.parent().filter(|path| !path.as_os_str().is_empty()).unwrap_or(Path::new("."));
            let parent = std::fs::canonicalize(parent)
                .map_err(|error| format!("Failed to resolve export directory: {error}"))?;
            (parent.join(name), false)
        }
        Err(error) => return Err(format!("Failed to inspect export destination: {error}")),
    };
    ensure_writable_destination(&resolved, replace_existing)?;
    Ok((resolved, replace_existing))
}

fn same_destination(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        left.to_string_lossy().trim_end_matches([' ', '.']).to_uppercase()
            == right.to_string_lossy().trim_end_matches([' ', '.']).to_uppercase()
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

fn ensure_writable_destination(destination: &Path, replace_existing: bool) -> Result<(), String> {
    let directory = destination.parent().ok_or_else(|| "Export destination must have a directory".to_string())?;
    let resolved_directory =
        std::fs::canonicalize(directory).map_err(|error| format!("Failed to resolve export directory: {error}"))?;
    if !same_destination(directory, &resolved_directory) {
        return Err("Export destination directory changed after export started".to_string());
    }
    match std::fs::symlink_metadata(destination) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !replace_existing => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Err("Export destination disappeared after export started".to_string())
        }
        Err(error) => Err(format!("Failed to inspect export destination: {error}")),
        Ok(_) if !replace_existing => Err("Export destination appeared after export started".to_string()),
        Ok(metadata) if !metadata.is_file() => Err("Export destination must name a regular file".to_string()),
        Ok(metadata) if metadata.permissions().readonly() => Err("Export destination is read-only".to_string()),
        Ok(_) => std::fs::OpenOptions::new()
            .write(true)
            .open(destination)
            .map(|_| ())
            .map_err(|error| format!("Cannot write to export destination: {error}")),
    }
}

fn emit_progress(app: &AppHandle, owner_window: &str, state: &AppState, progress: TableExportProgress) {
    crate::commands::observability::publish_transfer_progress(state, "table-export", &progress.export_id, &progress);
    let _ = app.emit_to(EventTarget::webview_window(owner_window), "table-export-progress", progress);
}

fn route_core_progress(
    progress: TableExportProgress,
    terminal: &Mutex<Option<TableExportProgress>>,
    emit: impl FnOnce(TableExportProgress),
) {
    if matches!(progress.status, ExportStatus::Done | ExportStatus::Error | ExportStatus::Cancelled) {
        *terminal.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(progress);
    } else {
        emit(progress);
    }
}

fn finalize_export(
    task: &TableExportTask,
    target: StagedExportTarget,
    completion: ExportCompletion,
    terminal: Option<TableExportProgress>,
    progress: impl Fn(ExportStatus, Option<String>) -> TableExportProgress,
) -> Result<TableExportProgress, String> {
    let ExportCompletion { result, cleanup } = completion;
    if let Err(error) = cleanup {
        return match target.discard() {
            Ok(()) => Err(error),
            Err(discard_error) => Err(format!("{error}. {discard_error}")),
        };
    }
    let cancelled_progress = || progress(ExportStatus::Cancelled, Some("Export cancelled".to_string()));
    if task.cancellation.is_cancelled()
        || terminal.as_ref().is_some_and(|event| matches!(event.status, ExportStatus::Cancelled))
    {
        target.discard()?;
        return Ok(terminal
            .filter(|event| matches!(event.status, ExportStatus::Cancelled))
            .unwrap_or_else(cancelled_progress));
    }
    if let Err(error) = result {
        target.discard()?;
        return Ok(progress(ExportStatus::Error, Some(error)));
    }
    let Some(done) = terminal.filter(|event| matches!(event.status, ExportStatus::Done)) else {
        target.discard()?;
        return Ok(progress(ExportStatus::Error, Some("Export did not reach completion".to_string())));
    };

    let commit = task.commit(target);
    commit.cleanup?;
    if task.cancellation.is_cancelled() {
        return Ok(cancelled_progress());
    }
    Ok(match commit.result {
        Ok(()) => done,
        Err(error) => progress(ExportStatus::Error, Some(error)),
    })
}

#[tauri::command]
pub async fn start_table_export(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    tasks: State<'_, TableExportTasks>,
    request: TableExportInvocation,
) -> Result<(), String> {
    let TableExportInvocation { request, xlsx_font_family } = request;
    let owner_window = window.label().to_owned();
    let StagedTableOutput { lease, target } = tasks
        .stage_after_preflight(
            &request.export_id,
            &request.file_path,
            &owner_window,
            dbx_core::query::mysql_data_charset_policy::check_export(&state, &request.connection_id, &request.format),
        )
        .await?;
    let state = state.inner().clone();

    // Exports interleave async fetches with synchronous row formatting and
    // buffered disk writes; run them off the async workers (see spawn_export_task).
    dbx_core::export_runtime::spawn_export_task(async move {
        let terminal = Mutex::new(None);
        let completion = dbx_core::table_export::export_table_data_to_path_with_completion(
            &state,
            &request,
            target.path(),
            lease.task.cancellation.clone(),
            |progress| {
                route_core_progress(progress, &terminal, |progress| {
                    emit_progress(&app, &owner_window, &state, progress)
                })
            },
            xlsx_font_family.as_deref(),
        )
        .await;

        let terminal = terminal.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner());
        let rows_exported = terminal.as_ref().map_or(0, |event| event.rows_exported);
        let finished =
            finalize_export(&lease.task, target, completion, terminal, |status, error_message| TableExportProgress {
                export_id: request.export_id.clone(),
                table_name: request.table_name.clone(),
                rows_exported,
                total_rows: None,
                status,
                error_message,
            });
        match finished {
            Ok(progress) => emit_progress(&app, &owner_window, &state, progress),
            Err(error) => {
                let payload = serde_json::json!({
                    "exportId": request.export_id, "tableName": request.table_name,
                    "rowsExported": rows_exported, "totalRows": null, "status": "Unknown", "errorMessage": error,
                });
                crate::commands::observability::publish_transfer_progress(
                    &state,
                    "table-export",
                    &request.export_id,
                    &payload,
                );
                let _ = app.emit_to(EventTarget::webview_window(owner_window), "table-export-progress", payload);
            }
        }
        drop(lease);
    });

    Ok(())
}

#[tauri::command]
pub async fn cancel_table_export(
    window: WebviewWindow,
    tasks: State<'_, TableExportTasks>,
    export_id: String,
) -> Result<(), String> {
    tasks.cancel(&export_id, window.label());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn progress(status: ExportStatus) -> TableExportProgress {
        TableExportProgress {
            export_id: "queued-export".to_string(),
            table_name: "source".to_string(),
            rows_exported: 1,
            total_rows: Some(1),
            status,
            error_message: None,
        }
    }

    fn fixture() -> (tempfile::TempDir, PathBuf, TableExportTasks, TableExportLease, StagedExportTarget) {
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("table.csv");
        std::fs::write(&destination, b"previous export").unwrap();
        let tasks = TableExportTasks::default();
        let path = destination.to_str().unwrap();
        let lease = tasks.start("queued-export", path, Some("first-window")).unwrap();
        let target = lease.task.stage().unwrap();
        (dir, destination, tasks, lease, target)
    }

    fn error_progress(status: ExportStatus, error_message: Option<String>) -> TableExportProgress {
        TableExportProgress { error_message, ..progress(status) }
    }

    #[tokio::test]
    async fn destination_created_during_preflight_is_not_authorized_for_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("table.csv");
        let path = destination.to_str().unwrap();
        let tasks = TableExportTasks::default();
        let result = tasks
            .stage_after_preflight("queued-export", path, "first-window", async {
                assert!(tasks.active().contains_key("queued-export"));
                std::fs::write(&destination, b"file created outside the export").unwrap();
                Ok(())
            })
            .await;

        assert!(matches!(result, Err(error) if error.contains("appeared after export started")));
        assert_eq!(std::fs::read(&destination).unwrap(), b"file created outside the export");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(tasks.active().is_empty());
    }

    #[test]
    fn shared_native_output_discards_staging_when_a_new_destination_appears() {
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("table.csv");
        let tasks = TableExportTasks::default();
        let output = tasks.stage_output(destination.to_str().unwrap()).unwrap();
        let scratch = output.path().to_path_buf();
        std::fs::write(&scratch, b"staged export").unwrap();
        std::fs::write(&destination, b"file created outside the export").unwrap();

        assert!(output.commit().unwrap_err().contains("appeared after export started"));
        assert_eq!(std::fs::read(destination).unwrap(), b"file created outside the export");
        assert!(!scratch.exists());
        assert!(tasks.active().is_empty());
    }

    #[test]
    fn forwards_nonterminal_progress_without_releasing_completion() {
        let terminal = Mutex::new(None);
        let mut emitted = Vec::new();
        route_core_progress(progress(ExportStatus::Running), &terminal, |progress| emitted.push(progress));
        assert_eq!(emitted.len(), 1);
        assert!(terminal.into_inner().unwrap().is_none());
    }

    #[tokio::test]
    async fn completes_cleanup_before_starting_the_next_export_at_the_same_path() {
        let (dir, destination, tasks, lease, target) = fixture();
        let staged_path = target.path().to_path_buf();
        std::fs::write(&staged_path, b"partial export").unwrap();
        let (allow_close, closing) = tokio::sync::oneshot::channel();
        let completion = async move {
            closing.await.unwrap();
            let terminal = finalize_export(
                &lease.task,
                target,
                ExportCompletion { result: Ok(()), cleanup: Ok(()) },
                Some(progress(ExportStatus::Done)),
                error_progress,
            );
            drop(lease);
            terminal
        };
        tokio::pin!(completion);
        tokio::select! {
            _ = &mut completion => panic!("completion must wait for session cleanup"),
            _ = tokio::task::yield_now() => {},
        }
        let child = dir.path().join("child");
        std::fs::create_dir(&child).unwrap();
        let alias = child.join("..").join("table.csv");
        assert!(tasks.start("next export", alias.to_str().unwrap(), Some("next-window")).is_err());
        assert_eq!(std::fs::read(&destination).unwrap(), b"previous export");
        tasks.cancel("queued-export", "first-window");
        allow_close.send(()).unwrap();
        assert!(matches!(completion.await.unwrap().status, ExportStatus::Cancelled));
        assert!(!staged_path.exists());
        assert_eq!(std::fs::read(&destination).unwrap(), b"previous export");
        let next = tasks.start("next export", alias.to_str().unwrap(), Some("next-window")).unwrap();
        assert!(!next.task.cancellation.is_cancelled());
    }

    #[test]
    fn holds_success_and_error_progress_until_finalization() {
        for status in [ExportStatus::Done, ExportStatus::Error, ExportStatus::Cancelled] {
            let terminal = Mutex::new(None);
            route_core_progress(progress(status), &terminal, |_| {
                panic!("completion must not be emitted before cleanup");
            });
            assert!(terminal.into_inner().unwrap().is_some());
        }
    }

    #[test]
    fn early_export_failure_keeps_the_previous_file() {
        let (_dir, destination, _tasks, lease, target) = fixture();
        let staged_path = target.path().to_path_buf();
        let terminal = finalize_export(
            &lease.task,
            target,
            ExportCompletion { result: Err("Connection config not found".to_string()), cleanup: Ok(()) },
            None,
            error_progress,
        )
        .unwrap();
        assert!(matches!(terminal.status, ExportStatus::Error));
        assert_eq!(terminal.error_message.as_deref(), Some("Connection config not found"));
        assert_eq!(std::fs::read(destination).unwrap(), b"previous export");
        assert!(!staged_path.exists());
    }

    #[test]
    fn cursor_close_failure_keeps_the_previous_file() {
        let (_dir, destination, _tasks, lease, target) = fixture();
        let staged_path = target.path().to_path_buf();
        std::fs::write(&staged_path, b"new export").unwrap();
        let result = finalize_export(
            &lease.task,
            target,
            ExportCompletion { result: Ok(()), cleanup: Err("session close unknown".to_string()) },
            Some(progress(ExportStatus::Done)),
            error_progress,
        );
        assert_eq!(result.unwrap_err(), "session close unknown");
        assert_eq!(std::fs::read(destination).unwrap(), b"previous export");
        assert!(!staged_path.exists());
    }

    #[test]
    fn confirmed_success_replaces_the_previous_file() {
        let (_dir, destination, _tasks, lease, target) = fixture();
        let staged_path = target.path().to_path_buf();
        std::fs::write(&staged_path, b"new export").unwrap();
        let terminal = finalize_export(
            &lease.task,
            target,
            ExportCompletion { result: Ok(()), cleanup: Ok(()) },
            Some(progress(ExportStatus::Done)),
            error_progress,
        )
        .unwrap();
        assert!(matches!(terminal.status, ExportStatus::Done));
        assert_eq!(std::fs::read(destination).unwrap(), b"new export");
        assert!(!staged_path.exists());
    }

    #[test]
    fn cancelling_at_the_replacement_gate_preserves_the_previous_file() {
        let (_dir, destination, tasks, lease, target) = fixture();
        let staged_path = target.path().to_path_buf();
        std::fs::write(&staged_path, b"new export").unwrap();
        let commit = target.commit_with_completion_after(|| {
            tasks.cancel("queued-export", "first-window");
            lease.task.begin_publishing()
        });
        assert_eq!(commit.result.unwrap_err(), "Export cancelled");
        commit.cleanup.unwrap();
        assert_eq!(std::fs::read(destination).unwrap(), b"previous export");
        assert!(!staged_path.exists());
    }

    #[test]
    fn cancellation_after_replacement_is_admitted_cannot_change_its_outcome() {
        let (_dir, destination, tasks, lease, target) = fixture();
        std::fs::write(target.path(), b"new export").unwrap();
        let commit = target.commit_with_completion_after(|| {
            lease.task.begin_publishing()?;
            tasks.cancel("queued-export", "first-window");
            Ok(())
        });
        assert!(!lease.task.cancellation.is_cancelled());
        commit.result.unwrap();
        commit.cleanup.unwrap();
        assert_eq!(std::fs::read(destination).unwrap(), b"new export");
    }

    #[cfg(windows)]
    #[test]
    fn windows_destination_held_without_delete_sharing_keeps_the_previous_file() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

        let (_dir, destination, _tasks, lease, target) = fixture();
        let hold = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&destination)
            .unwrap();
        let staged_path = target.path().to_path_buf();
        std::fs::write(&staged_path, b"new export").unwrap();
        let terminal = finalize_export(
            &lease.task,
            target,
            ExportCompletion { result: Ok(()), cleanup: Ok(()) },
            Some(progress(ExportStatus::Done)),
            error_progress,
        )
        .unwrap();
        assert!(matches!(terminal.status, ExportStatus::Error));
        assert!(terminal.error_message.unwrap().contains("Failed to replace export destination"));
        assert_eq!(std::fs::read(destination).unwrap(), b"previous export");
        assert!(!staged_path.exists());
        drop(hold);
    }

    #[cfg(windows)]
    #[test]
    fn cancellation_discards_read_only_staging_without_changing_the_previous_file() {
        let (_dir, destination, tasks, lease, target) = fixture();
        let staged_path = target.path().to_path_buf();
        std::fs::write(&staged_path, b"new export").unwrap();
        let original_permissions = std::fs::metadata(&destination).unwrap().permissions();
        let mut read_only_permissions = original_permissions.clone();
        read_only_permissions.set_readonly(true);
        std::fs::set_permissions(&destination, read_only_permissions).unwrap();

        let commit = target.commit_with_completion_after(|| {
            assert!(std::fs::metadata(&staged_path).unwrap().permissions().readonly());
            tasks.cancel("queued-export", "first-window");
            lease.task.begin_publishing()
        });
        assert_eq!(commit.result.unwrap_err(), "Export cancelled");
        commit.cleanup.unwrap();
        assert!(!staged_path.exists());
        assert_eq!(std::fs::read(&destination).unwrap(), b"previous export");
        assert!(std::fs::metadata(&destination).unwrap().permissions().readonly());
        std::fs::set_permissions(&destination, original_permissions).unwrap();
    }

    #[test]
    fn refusing_a_second_window_does_not_give_it_cancellation_authority() {
        let (dir, destination, tasks, lease, _target) = fixture();
        let second_file = dir.path().join("second.csv");
        assert!(tasks.start("queued-export", second_file.to_str().unwrap(), Some("other-window")).is_err());
        tasks.cancel("queued-export", "other-window");
        assert!(!lease.task.cancellation.is_cancelled());
        assert_eq!(std::fs::read(destination).unwrap(), b"previous export");
        tasks.cancel("queued-export", "first-window");
        assert!(lease.task.cancellation.is_cancelled());
    }

    #[cfg(unix)]
    #[test]
    fn leases_and_replaces_the_target_of_an_existing_symlink() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("actual.csv");
        let alias = dir.path().join("chosen.csv");
        std::fs::write(&destination, b"previous export").unwrap();
        symlink(&destination, &alias).unwrap();
        let tasks = TableExportTasks::default();
        let output = tasks.stage_output(alias.to_str().unwrap()).unwrap();
        assert!(tasks.stage_output(destination.to_str().unwrap()).is_err());
        std::fs::write(output.path(), b"next export").unwrap();
        output.commit().unwrap();
        assert!(std::fs::symlink_metadata(&alias).unwrap().is_symlink());
        assert_eq!(std::fs::read(destination).unwrap(), b"next export");
        assert_eq!(std::fs::read(alias).unwrap(), b"next export");
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_read_only_existing_file_before_start_and_before_commit() {
        use std::os::unix::fs::PermissionsExt;

        let (_dir, destination, tasks, lease, target) = fixture();
        let staged_path = target.path().to_path_buf();
        std::fs::write(&staged_path, b"next export").unwrap();
        std::fs::set_permissions(&destination, std::fs::Permissions::from_mode(0o444)).unwrap();
        let other_tasks = TableExportTasks::default();
        assert!(
            matches!(other_tasks.stage_output(destination.to_str().unwrap()), Err(error) if error.contains("read-only"))
        );
        let status = finalize_export(
            &lease.task,
            target,
            ExportCompletion { result: Ok(()), cleanup: Ok(()) },
            Some(progress(ExportStatus::Done)),
            error_progress,
        )
        .unwrap();
        assert!(matches!(status.status, ExportStatus::Error));
        assert_eq!(status.error_message.as_deref(), Some("Export destination is read-only"));
        assert_eq!(std::fs::read(&destination).unwrap(), b"previous export");
        assert!(!staged_path.exists());
        assert_eq!(std::fs::metadata(destination).unwrap().permissions().mode() & 0o777, 0o444);
        assert!(tasks.active().contains_key("queued-export"));
    }
}
