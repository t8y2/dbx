//! Exporting tables and databases to files. An export that fails or is cancelled leaves
//! nothing at its path, and a file that was there before as it was.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};

use dbx_core::connection::AppState;
use dbx_core::database_export::{
    self, DatabaseExportRequest, EXPORT_CANCELLED_ERROR, ExportProgress, ExportStatus,
    begin_database_backup_snapshot_core_for_export,
};
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::mysql_data_charset_policy::EXPORT_UNSUPPORTED;
use dbx_core::query::rollback_manual_transaction;
use dbx_core::query_result_export::StagedExportTarget;
use dbx_core::schema::list_tables_core;
use dbx_core::table_export::{
    TableExportCancellation, TableExportInvocation, export_table_data_to_path_with_completion,
};
use dbx_core::types::TableInfo;
use serde::Serialize;

use crate::session::{Session, Target, configured};
use crate::tasks::Task;

/// The progress of an export that writes several files.
#[derive(Serialize)]
struct FileProgress<'a> {
    /// Which of the files is being written, from 0.
    file: usize,
    #[serde(flatten)]
    progress: &'a ExportProgress,
}

impl Session {
    /// Export databases, or schemas of them, each to a file of its own.
    pub(crate) fn export_databases(&self, requests: Vec<DatabaseExportRequest>) -> Result<String, String> {
        self.start(|state, task| async move {
            for (file, request) in requests.into_iter().enumerate() {
                if task.cancellation.is_cancelled() {
                    return Err(EXPORT_CANCELLED_ERROR.into());
                }
                export_database(&state, &task, file, request).await?;
            }
            Ok(())
        })
    }

    /// The tables and views of a schema, which an export can choose from.
    pub(crate) fn exportable_tables(&self, target: Target) -> Result<Vec<TableInfo>, String> {
        self.run(move |state| async move {
            let schema = target.schema.unwrap_or_default();
            let (id, database) = (&target.connection_id, &target.database);
            list_tables_core(&state, id, database, &schema, None, None, None, None, None).await
        })
    }

    /// Export the rows of a table.
    pub(crate) fn export_table(&self, invocation: TableExportInvocation) -> Result<String, String> {
        self.start(|state, task| async move {
            let TableExportInvocation { mut request, xlsx_font_family } = invocation;
            request.export_id = uuid::Uuid::new_v4().to_string();
            let stage = StagedExportTarget::new(&request.file_path)?;
            let (cancellation, ending) = (TableExportCancellation::default(), Ending::default());
            let export = export_table_data_to_path_with_completion(
                &state,
                &request,
                stage.path(),
                cancellation.clone(),
                |progress| {
                    task.report(&progress);
                    ending.note(progress.status, progress.error_message);
                },
                xlsx_font_family.as_deref(),
            );
            let completion = task.until_cancelled(export, async || cancellation.cancel()).await;
            completion.result.and(completion.cleanup)?;
            ending.result()?;
            stage.commit()
        })
    }
}

/// How an export ended. The core reports that one was cancelled, and some failures, as
/// progress and not as its result.
#[derive(Default)]
struct Ending(Mutex<Option<String>>);

impl Ending {
    fn note(&self, status: ExportStatus, error: Option<String>) {
        let error = match status {
            ExportStatus::Cancelled => Some(EXPORT_CANCELLED_ERROR.into()),
            ExportStatus::Error => Some(error.unwrap_or_else(|| "Export failed".into())),
            _ => return,
        };
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = error;
    }

    fn result(self) -> Result<(), String> {
        self.0.into_inner().unwrap_or_else(PoisonError::into_inner).map_or(Ok(()), Err)
    }
}

async fn export_database(
    state: &Arc<AppState>,
    task: &Task,
    file: usize,
    mut request: DatabaseExportRequest,
) -> Result<(), String> {
    let stage = StagedFile::new(&request.file_path)?;
    request.file_path = stage.path()?;
    request.export_id = uuid::Uuid::new_v4().to_string();
    let id = request.export_id.clone();
    let ending = Ending::default();
    let export = with_snapshot(state, request, |progress| {
        task.report(&FileProgress { file, progress: &progress });
        ending.note(progress.status, progress.error);
    });
    let result = task.until_cancelled(export, async || database_export::set_export_cancelled(&id).await).await;
    database_export::clear_export_cancelled(&id).await;
    result?;
    ending.result()?;
    stage.commit()
}

/// A file that is written in a folder beside its place and moved there when it is
/// complete. It has its own name meanwhile, because the core names the parts of an
/// archive after it; `StagedExportTarget` gives it another.
pub(crate) struct StagedFile {
    destination: PathBuf,
    folder: PathBuf,
}

impl StagedFile {
    pub(crate) fn new(destination: &str) -> Result<Self, String> {
        let destination = PathBuf::from(destination);
        let folder = destination.with_file_name(format!(".dbx-export-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).map_err(|error| format!("Failed to create temporary export folder: {error}"))?;
        Ok(Self { destination, folder })
    }

    fn staged(&self) -> PathBuf {
        self.folder.join(self.destination.file_name().unwrap_or("export".as_ref()))
    }

    pub(crate) fn path(&self) -> Result<String, String> {
        self.staged().into_os_string().into_string().map_err(|_| "Export path is not valid UTF-8".into())
    }

    pub(crate) fn commit(self) -> Result<(), String> {
        std::fs::rename(self.staged(), &self.destination)
            .map_err(|error| format!("Failed to replace {}: {error}", self.destination.display()))
    }
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

/// Read all tables of an export as they are at one moment, where the server can do that
/// (`export_with_hosted_snapshot` of the web server).
async fn with_snapshot(
    state: &Arc<AppState>,
    mut request: DatabaseExportRequest,
    on_progress: impl Fn(ExportProgress) + Sync,
) -> Result<(), String> {
    let kind = configured(state, &request.connection_id).await?.db_type;
    let hosted =
        request.include_data && matches!(kind, DatabaseType::Mysql | DatabaseType::Postgres | DatabaseType::OpenGauss);
    if hosted {
        let (connection, database, export) = (&request.connection_id, &request.database, &request.export_id);
        match begin_database_backup_snapshot_core_for_export(state, connection, database, Some(export)).await {
            Ok(snapshot) => request.snapshot_session_id = Some(snapshot.session_id),
            Err(error) if error.contains(EXPORT_CANCELLED_ERROR) || error.contains(EXPORT_UNSUPPORTED) => {
                return Err(error);
            }
            Err(_) => {} // it can be exported without one
        }
    }
    let result = database_export::export_database_sql_core(state, &request, on_progress).await;
    if let Some(session) = &request.snapshot_session_id {
        // A failed export has already closed it, and there is nothing to do about another error.
        let _ = rollback_manual_transaction(state, session).await;
    }
    result
}
