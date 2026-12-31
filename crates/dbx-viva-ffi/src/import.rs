//! Importing files into tables.

use std::future::ready;

use dbx_core::models::connection::DatabaseType;
use dbx_core::query::connection_readonly_name;
use dbx_core::table_import::{
    ParsedImportFile, TableImportColumnMapping, TableImportCreateTablePreviewRequest, TableImportPreview,
    TableImportPreviewRequest, TableImportRequest, TableImportSqlPreview, TableImportSqlPreviewRequest,
    build_import_create_table_plan, import_table_file_core, preview_table_import_create_sql,
    preview_table_import_file_with_state, preview_table_import_write_sql,
};
use dbx_core::transfer::get_db_type;
use serde::Serialize;

use crate::session::Session;

/// The first rows of a file, and the types its columns would have in a new table.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportPreview {
    #[serde(flatten)]
    file: TableImportPreview,
    column_types: Vec<String>,
}

impl Session {
    pub(crate) fn preview_import(&self, request: TableImportPreviewRequest) -> Result<ImportPreview, String> {
        let database_type = self.database_type(request.connection_id.as_deref().unwrap_or_default())?;
        self.run(move |state| async move {
            let file = preview_table_import_file_with_state(&state, request).await?;
            let column_types = column_types(&file, database_type);
            Ok(ImportPreview { file, column_types })
        })
    }

    /// The statement that would create the table of an import.
    pub(crate) fn preview_import_table(&self, request: TableImportCreateTablePreviewRequest) -> Result<String, String> {
        self.run(move |state| async move { preview_table_import_create_sql(&state, request).await })
    }

    /// The statements that would write the first rows.
    pub(crate) fn preview_import_rows(
        &self,
        request: TableImportSqlPreviewRequest,
    ) -> Result<TableImportSqlPreview, String> {
        self.run(move |state| async move { preview_table_import_write_sql(&state, &request).await })
    }

    pub(crate) fn import_file(&self, mut request: TableImportRequest) -> Result<String, String> {
        self.start(|state, task| async move {
            if let Some(name) = connection_readonly_name(&state, &request.connection_id).await {
                return Err(format!(
                    "Read-only mode: connection '{name}' has read-only protection enabled. Import blocked."
                ));
            }
            request.import_id = uuid::Uuid::new_v4().to_string();
            let database_type = get_db_type(&state, &request.connection_id).await?;
            let pool = state.get_or_create_pool(&request.connection_id, Some(&request.database)).await?;
            import_table_file_core(
                &state,
                &request,
                &database_type,
                &pool,
                |_| Box::pin(ready(task.cancellation.is_cancelled())),
                |progress| task.report(&progress),
            )
            .await?;
            Ok(())
        })
    }
}

fn column_types(file: &TableImportPreview, database_type: DatabaseType) -> Vec<String> {
    let rows = file.rows.iter().chain(&file.additional_inference_rows).cloned().collect();
    let mappings: Vec<_> = file
        .columns
        .iter()
        .map(|column| TableImportColumnMapping {
            source_column: column.clone(),
            target_column: column.clone(),
            target_data_type: None,
            generator: None,
        })
        .collect();
    let data = ParsedImportFile::from_rows(file.columns.clone(), rows);
    build_import_create_table_plan(&data, &mappings, "t", "", &database_type)
        .map(|plan| plan.columns.into_iter().map(|column| column.data_type).collect())
        .unwrap_or_default()
}
