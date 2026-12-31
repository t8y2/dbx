//! Writing results to files, in the formats of the web client.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, PoisonError};

use dbx_core::connection::task_client_session_id;
use dbx_core::csv_export::{CsvQuoteMode, format_query_result_csv_with_options, format_tsv, push_tsv_row};
use dbx_core::database_export::{
    BuildExportInsertStatementsOptions, BuildExportSqlInsertOptions, SqlInsertMode, build_export_sql_insert,
};
use dbx_core::query_cancel::RunningTaskMetadata;
use dbx_core::query_result_export::{QueryResultExportRequest, StagedExportTarget, export_query_result_with_cleanup};
use dbx_core::text_export::{QueryResultTextExportData, format_html, format_json, format_markdown};
use dbx_core::types::SqlExportColumnSelection;
use dbx_core::xlsx_export::{XlsxWorksheetData, build_xlsx_workbook_multi_with_font_family};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::query::QueryRequest;
use crate::safety::writes;
use crate::session::{Session, Target};

/// NULL in tab-separated text, as the web client writes it. Its CSV of a query leaves
/// NULL empty.
const TSV_NULL: &str = "\\N";

/// Rows read at a time, the web client's default.
const BATCH_ROWS: usize = 2_000;

/// How many rows each export that runs has written.
static WRITTEN: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Format {
    Csv,
    Xlsx,
    Json,
    Markdown,
    Html,
    Txt,
    Sql,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportRequest {
    #[serde(flatten)]
    target: Target,
    /// Names the export for `progress` and `cancel`.
    id: String,
    path: String,
    format: Format,
    /// The statement of the result. It runs again when there are no `rows`.
    sql: String,
    rows: Option<Vec<Vec<Value>>>,
    columns: Vec<String>,
    column_types: Vec<String>,
    /// The title of an HTML page, and the table of INSERT statements.
    table: String,
    sheet: String,
    #[serde(flatten)]
    workbook: WorkbookOptions,
    #[serde(default)]
    insert_mode: SqlInsertMode,
    /// The columns of INSERT statements, when not all of them are wanted.
    #[serde(default)]
    selected_columns: Option<Vec<SqlExportColumnSelection>>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct WorkbookOptions {
    /// Takes the place of a column's name in the header, or stands in a second row.
    headers: Option<Vec<Option<String>>>,
    header_rows: bool,
    auto_filter: bool,
    bigint_as_text: bool,
    /// Adds a sheet with the statement.
    include_sql: bool,
}

#[derive(Deserialize)]
pub(crate) struct ExportId {
    id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportReply {
    rows: u64,
}

impl Session {
    /// Write a result to a file. Nothing is left at the path when it fails.
    pub(crate) fn export(&self, request: ExportRequest) -> Result<ExportReply, String> {
        let stage = StagedExportTarget::new(&request.path)?;
        let rows = if request.rows.is_some() {
            write_rows(request, stage.path(), self)?
        } else if writes(&request.sql, self.database_type(&request.target.connection_id)?) {
            return Err("This statement changes data. It does not run again for an export.".into());
        } else if matches!(request.format, Format::Markdown | Format::Html) {
            // These are laid out as a whole, so the core has no writer that streams them.
            let run = self.query(QueryRequest::whole(request.target.clone(), request.sql.clone()))?;
            let result = run.into_result()?;
            write_rows(ExportRequest { rows: Some(result.rows), ..request }, stage.path(), self)?
        } else {
            self.write_query(request, stage.path_string()?)?
        };
        stage.commit()?;
        Ok(ExportReply { rows })
    }

    /// Run the statement again and write its rows while they arrive.
    fn write_query(&self, request: ExportRequest, path: String) -> Result<u64, String> {
        let id = request.id;
        // Built from JSON as the web client sends it: most of the fields have defaults.
        let export: QueryResultExportRequest = serde_json::from_value(json!({
            "exportId": id,
            "connectionId": request.target.connection_id,
            "database": request.target.database,
            "schema": request.target.schema,
            "sql": request.sql,
            "queryBaseSql": request.sql,
            "databaseType": self.database_type(&request.target.connection_id)?,
            "filePath": path,
            "format": match request.format {
                Format::Csv => "csv",
                Format::Xlsx => "xlsx",
                Format::Json => "json",
                Format::Sql => "sql",
                _ => "txt",
            },
            "insertMode": request.insert_mode,
            "nullLiteral": if request.format == Format::Csv { "" } else { TSV_NULL },
            "includeSqlSheet": request.workbook.include_sql,
            "pageSize": BATCH_ROWS,
            "keysetOptimizationEnabled": true,
            "clientSessionId": task_client_session_id("query-result-export", &id),
            "executionId": id,
            "exportTableName": (request.format == Format::Sql).then_some(request.table),
            "exportColumnTypes": matches!(request.format, Format::Sql | Format::Xlsx).then_some(request.column_types),
            "selectedColumns": request.selected_columns,
            "numericColumnRightAlign": true,
            "columnComments": request.workbook.headers,
            "headerCommentRows": request.workbook.header_rows,
            "bigintAsText": request.workbook.bigint_as_text,
            "autoFilter": request.workbook.auto_filter,
        }))
        .map_err(|error| error.to_string())?;
        note(&id, 0);
        let result = self.run(move |state| async move {
            let task = RunningTaskMetadata::query(
                export.connection_id.clone(),
                export.database.clone(),
                export.client_session_id.clone(),
            );
            let running = state.running_queries.register_task(export.export_id.clone(), task);
            let written = |progress: dbx_core::table_export::TableExportProgress| {
                note(&progress.export_id, progress.rows_exported);
            };
            let completion =
                export_query_result_with_cleanup(&state, &export, Some(running.token()), written, true, None, None)
                    .await;
            match (running.token().is_cancelled(), completion.result) {
                (true, _) => Err("Export cancelled.".into()),
                (false, result) => result,
            }
        });
        let rows = forget(&id);
        result.map(|()| rows)
    }

    /// How many rows of an export that runs are in its file.
    pub(crate) fn export_progress(&self, export: ExportId) -> Result<ExportReply, String> {
        let written = WRITTEN.lock().unwrap_or_else(PoisonError::into_inner);
        Ok(ExportReply { rows: written.as_ref().and_then(|written| written.get(&export.id)).copied().unwrap_or(0) })
    }

    pub(crate) fn cancel_export(&self, export: ExportId) -> Result<bool, String> {
        self.run(move |state| async move { Ok(state.running_queries.cancel(&export.id)) })
    }
}

fn note(id: &str, rows: u64) {
    let mut written = WRITTEN.lock().unwrap_or_else(PoisonError::into_inner);
    written.get_or_insert_default().insert(id.into(), rows);
}

fn forget(id: &str) -> u64 {
    let mut written = WRITTEN.lock().unwrap_or_else(PoisonError::into_inner);
    written.get_or_insert_default().remove(id).unwrap_or(0)
}

/// Write rows that are in memory.
fn write_rows(request: ExportRequest, path: &Path, session: &Session) -> Result<u64, String> {
    let rows = request.rows.unwrap_or_default();
    let count = rows.len() as u64;
    let columns = request.columns;
    let text = |rows| QueryResultTextExportData { title: Some(request.table.clone()), columns: columns.clone(), rows };
    let content = match request.format {
        Format::Csv => {
            // Excel takes a file without the mark for the encoding of the system.
            let csv = format_query_result_csv_with_options(&columns, &rows, CsvQuoteMode::All, None);
            format!("\u{FEFF}{csv}").into_bytes()
        }
        Format::Json => format_json(&text(rows))?.into_bytes(),
        Format::Markdown => format_markdown(&text(rows)).into_bytes(),
        Format::Html => format_html(&text(rows)).into_bytes(),
        Format::Txt => {
            let mut lines = format_tsv(&columns, &[]);
            for (index, row) in rows.iter().enumerate() {
                if index > 0 {
                    lines.push('\n');
                }
                push_tsv_row(&mut lines, row, Some(TSV_NULL));
            }
            lines.into_bytes()
        }
        Format::Xlsx => {
            let mut sheets = vec![XlsxWorksheetData {
                column_types: request.column_types,
                column_comments: request.workbook.headers.unwrap_or_default(),
                numeric_column_right_align: true,
                auto_filter: Some(request.workbook.auto_filter),
                header_comment_rows: request.workbook.header_rows,
                ..XlsxWorksheetData::new(Some(request.sheet), columns, rows)
            }];
            if request.workbook.include_sql {
                let statement = vec![vec![Value::String(request.sql)]];
                sheets.push(XlsxWorksheetData {
                    auto_filter: Some(false),
                    ..XlsxWorksheetData::new(Some("SQL".into()), vec!["SQL".into()], statement)
                });
            }
            let WorkbookOptions { auto_filter, bigint_as_text, .. } = request.workbook;
            build_xlsx_workbook_multi_with_font_family(&sheets, auto_filter, None, bigint_as_text, None)?
        }
        Format::Sql => {
            let mode = match request.insert_mode {
                SqlInsertMode::Single => Some(1),
                SqlInsertMode::Batch => None,
            };
            let insert = BuildExportInsertStatementsOptions {
                database_type: Some(session.database_type(&request.target.connection_id)?),
                table_name: Some(request.table),
                columns,
                column_types: request.column_types.into_iter().map(Some).collect(),
                rows,
                batch_size: mode,
                identifier_quote: None,
                schema: None,
                qualified_table_name: None,
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                preserve_original_language: false,
            };
            let options =
                BuildExportSqlInsertOptions { insert, insert_dialect: Default::default(), exclude_columns: Vec::new() };
            build_export_sql_insert(options)?.into_bytes()
        }
    };
    std::fs::write(path, content).map_err(|error| error.to_string())?;
    Ok(count)
}
