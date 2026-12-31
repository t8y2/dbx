//! Documents of MongoDB in files: exports and imports of collections, and dumps of whole
//! databases as mongodump writes them.

use std::sync::Arc;

use dbx_core::mongodb_dump::{
    self, MongoDatabaseDumpProgress, MongoDatabaseDumpRequest, MongoDatabaseRestoreRequest, MongoDumpCatalog,
    MongoDumpFormat, MongoRestoreSourcePreview, MongoRestoreSourceRequest,
};
use dbx_core::mongodb_import_export::{
    self, MongoExportRequest, MongoImportPreview, MongoImportPreviewRequest, MongoImportRequest,
};
use dbx_core::query::connection_readonly_name;
use dbx_core::query_result_export::StagedExportTarget;
use serde::Deserialize;

use crate::export_tables::StagedFile;
use crate::session::{Session, Target};
use crate::tasks::Task;

#[derive(Deserialize)]
pub(crate) struct RestoreSource {
    source: String,
}

/// Tells an operation of the core whether the user has cancelled its task. A macro, as the
/// closure gives each of them a future of its own type.
macro_rules! cancelled {
    ($task:expr) => {{
        let task: Arc<Task> = Arc::clone($task);
        move |_: &str| {
            let cancelled = task.cancellation.is_cancelled();
            Box::pin(async move { cancelled }) as std::pin::Pin<Box<dyn Future<Output = bool> + Send>>
        }
    }};
}

/// The end of a dump or a restore, which the core also tells as progress.
fn ended(result: Result<MongoDatabaseDumpProgress, String>) -> Result<(), String> {
    let progress = result?;
    match progress.status.as_str() {
        "done" => Ok(()),
        _ => Err(progress.error_message.unwrap_or(progress.status)),
    }
}

impl Session {
    /// Write the documents a query finds to a file. One that fails leaves nothing there.
    pub(crate) fn export_mongo(&self, mut request: MongoExportRequest) -> Result<String, String> {
        self.start(|state, task| async move {
            let stage = StagedExportTarget::new(&request.file_path)?;
            request.export_id = uuid::Uuid::new_v4().to_string();
            request.file_path = stage.path().to_string_lossy().into_owned();
            let report = |progress| task.report(&progress);
            mongodb_import_export::export_mongodb_query_core(&state, &request, cancelled!(&task), report).await?;
            stage.commit()
        })
    }

    /// The first documents of a file.
    pub(crate) fn preview_mongo_import(
        &self,
        request: MongoImportPreviewRequest,
    ) -> Result<MongoImportPreview, String> {
        self.run(|_| mongodb_import_export::preview_mongodb_import_file_core(request))
    }

    pub(crate) fn import_mongo(&self, mut request: MongoImportRequest) -> Result<String, String> {
        self.mongo_names.forget();
        self.start(|state, task| async move {
            if let Some(name) = connection_readonly_name(&state, &request.connection_id).await {
                return Err(format!("Read-only mode: connection '{name}' has read-only protection enabled."));
            }
            request.import_id = uuid::Uuid::new_v4().to_string();
            let report = |progress| task.report(&progress);
            mongodb_import_export::import_mongodb_file_core(&state, &request, cancelled!(&task), report)
                .await
                .map(|_| ())
                .map_err(|issue| issue.display_message())
        })
    }

    /// What a dump of a database would have.
    pub(crate) fn mongo_dump_catalog(&self, target: Target) -> Result<MongoDumpCatalog, String> {
        self.run(move |state| async move {
            mongodb_dump::inspect_mongodb_database_dump(&state, &target.connection_id, &target.database).await
        })
    }

    pub(crate) fn dump_mongo(&self, mut request: MongoDatabaseDumpRequest) -> Result<String, String> {
        self.start(|state, task| async move {
            request.task_id = uuid::Uuid::new_v4().to_string();
            // The core writes over nothing, and the user has agreed to that for a file.
            let stage = match request.format {
                MongoDumpFormat::Archive => Some(StagedFile::new(&request.file_path)?),
                MongoDumpFormat::Directory => None,
            };
            if let Some(stage) = &stage {
                request.file_path = stage.path()?;
            }
            let report = |progress| task.report(&progress);
            ended(mongodb_dump::dump_mongodb_database(&state, &request, cancelled!(&task), report).await)?;
            stage.map_or(Ok(()), StagedFile::commit)
        })
    }

    /// Read a dump, to be restored by its reference and released after that.
    pub(crate) fn open_mongo_dump(
        &self,
        request: MongoRestoreSourceRequest,
    ) -> Result<MongoRestoreSourcePreview, String> {
        self.run(|_| mongodb_dump::prepare_mongodb_restore_source(request))
    }

    pub(crate) fn restore_mongo(&self, mut request: MongoDatabaseRestoreRequest) -> Result<String, String> {
        self.mongo_names.forget();
        self.start(|state, task| async move {
            if let Some(name) = connection_readonly_name(&state, &request.connection_id).await {
                return Err(format!("Read-only mode: connection '{name}' has read-only protection enabled."));
            }
            request.task_id = uuid::Uuid::new_v4().to_string();
            let report = |progress| task.report(&progress);
            ended(mongodb_dump::restore_mongodb_database(&state, &request, cancelled!(&task), report).await)
        })
    }
}

pub(crate) fn release_dump(source: RestoreSource) -> Result<bool, String> {
    Ok(mongodb_dump::release_mongodb_restore_source(&source.source))
}
