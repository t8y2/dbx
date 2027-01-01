//! Writing results to files, in the formats of the web client.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use dbx_core::connection::{AppState, task_client_session_id};
use dbx_core::csv_export::{CsvQuoteMode, format_query_result_csv_with_options, format_tsv, push_tsv_row};
use dbx_core::database_export::{
    BuildExportInsertStatementsOptions, BuildExportSqlInsertOptions, SqlInsertMode, build_export_sql_insert,
};
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::QueryExecutionOptions;
use dbx_core::query::execute_multi_core_with_options_for_client_typed;
use dbx_core::query_result_export::{QueryResultExportRequest, StagedExportTarget, export_query_result_with_cleanup};
use dbx_core::sql_risk::{NOT_REPEATED, repeating_changes_data};
use dbx_core::text_export::{QueryResultTextExportData, format_html, format_json, format_markdown};
use dbx_core::types::SqlExportColumnSelection;
use dbx_core::xlsx_export::{XlsxWorksheetData, build_xlsx_workbook_multi_with_font_family};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::elastic::speaks_elastic;
use crate::elastic_editor;
use crate::mongo_export::{Found, Pages, Shown};
use crate::partiql;
use crate::query::{query_error, statement_error};
use crate::session::{Session, Target};
use crate::tasks::Task;

/// NULL in tab-separated text, as the web client writes it. Its CSV of a query leaves
/// NULL empty.
const TSV_NULL: &str = "\\N";

/// Rows read at a time, the web client's default.
const BATCH_ROWS: usize = 2_000;

pub(crate) const CANCELLED: &str = "Export cancelled.";

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Format {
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
    path: String,
    format: Format,
    /// The statement of the result. It runs again when there are no `rows`.
    sql: String,
    rows: Option<Vec<Vec<Value>>>,
    /// The open transaction of the tab, which sees what is not committed.
    #[serde(default)]
    transaction_id: Option<String>,
    /// What the `rows` of a result of MongoDB were made of.
    #[serde(default)]
    shown: Option<Shown>,
    /// Of MongoDB, instead of the statement.
    #[serde(default)]
    documents: Option<Found>,
    columns: Vec<String>,
    column_types: Vec<String>,
    /// The title of an HTML page, and the table of INSERT statements.
    table: String,
    sheet: String,
    #[serde(flatten)]
    workbook: WorkbookOptions,
    #[serde(default)]
    insert_mode: SqlInsertMode,
    /// The schema their table is named with, if any.
    #[serde(default)]
    insert_schema: Option<String>,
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

/// The rows of several results, for a workbook with a sheet for each.
#[derive(Deserialize)]
pub(crate) struct SheetsRequest {
    path: String,
    sheets: Vec<Sheet>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sheet {
    name: String,
    columns: Vec<String>,
    column_types: Vec<String>,
    rows: Vec<Vec<Value>>,
}

pub(crate) fn write_sheets(request: SheetsRequest) -> Result<(), String> {
    let stage = StagedExportTarget::new(&request.path)?;
    let sheets = request.sheets.into_iter().map(|sheet| XlsxWorksheetData {
        column_types: sheet.column_types,
        numeric_column_right_align: true,
        ..XlsxWorksheetData::new(Some(sheet.name), sheet.columns, sheet.rows)
    });
    let content = build_xlsx_workbook_multi_with_font_family(&sheets.collect::<Vec<_>>(), false, None, false, None)?;
    std::fs::write(stage.path(), content).map_err(|error| error.to_string())?;
    stage.commit()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportProgress {
    pub(crate) rows: u64,
}

impl Session {
    /// Write a result to a file, as a task that reports how many rows are in it. Nothing is
    /// left at the path when it fails.
    pub(crate) fn export(&self, mut request: ExportRequest) -> Result<String, String> {
        let database_type = self.database_type(&request.target.connection_id)?;
        self.start(move |state, task| async move {
            let stage = StagedExportTarget::new(&request.path)?;
            let rows = if let Some(rows) = &mut request.rows {
                if let Some(shown) = request.shown.take() {
                    shown.fill(rows, &request.columns, request.format)?;
                }
                write_rows(request, stage.path(), database_type)?
            } else if let Some(found) = request.documents.take() {
                write_documents(&state, request, &found, stage.path(), &task).await?
            } else if repeating_changes_data(&request.sql, database_type) {
                return Err(NOT_REPEATED.into());
            } else if partiql::is_select(&request.sql, database_type) {
                let (columns, rows) = tokio::select! {
                    _ = task.cancellation.cancelled() => return Err(CANCELLED.into()),
                    all = partiql::read_all(&state, &request.target, &request.sql, &request.columns) => all?,
                };
                request.column_types.resize(columns.len(), String::new());
                if let Some(headers) = &mut request.workbook.headers {
                    headers.resize(columns.len(), None);
                }
                write_rows(ExportRequest { rows: Some(rows), columns, ..request }, stage.path(), database_type)?
            } else if matches!(request.format, Format::Markdown | Format::Html) {
                // These are laid out as a whole, so the core has no writer that streams them.
                let rows = tokio::select! {
                    _ = task.cancellation.cancelled() => return Err(CANCELLED.into()),
                    rows = async {
                        match speaks_elastic(database_type) {
                            true => elastic_editor::read_all(&state, &request.target, &request.sql).await,
                            false => read_all(&state, &request.target, &request.sql).await,
                        }
                    } => rows?,
                };
                write_rows(ExportRequest { rows: Some(rows), ..request }, stage.path(), database_type)?
            } else {
                write_query(&state, request, database_type, stage.path_string()?, &task).await?
            };
            stage.commit()?;
            task.report(&ExportProgress { rows });
            Ok(())
        })
    }
}

/// Read the documents of a result again and write them. Texts are written while they
/// arrive; other files are made as a whole.
async fn write_documents(
    state: &AppState,
    mut request: ExportRequest,
    found: &Found,
    path: &Path,
    task: &Task,
) -> Result<u64, String> {
    let (target, columns) = (request.target.clone(), request.columns.clone());
    let progress = |rows| task.report(&ExportProgress { rows });
    if !matches!(request.format, Format::Csv | Format::Txt | Format::Json) {
        let mut rows = Vec::new();
        let add = |page| {
            rows.extend(page);
            Ok(())
        };
        found.write(state, &target, &columns, request.format, BATCH_ROWS, task, add, progress).await?;
        request.rows = Some(rows);
        return write_rows(request, path, DatabaseType::MongoDb);
    }
    let mut pages = Pages::new(path, request.format, text_of(request.format, &columns, &[])?)?;
    let add = |page: Vec<_>| pages.add(&text_of(request.format, &columns, &page)?);
    let count = found.write(state, &target, &columns, request.format, BATCH_ROWS, task, add, progress).await?;
    pages.finish()?;
    Ok(count)
}

/// Rows in one of the formats that are plain text.
fn text_of(format: Format, columns: &[String], rows: &[Vec<Value>]) -> Result<String, String> {
    Ok(match format {
        Format::Csv => {
            // Excel takes a file without the mark for the encoding of the system.
            format!("\u{FEFF}{}", format_query_result_csv_with_options(columns, rows, CsvQuoteMode::All, None))
        }
        Format::Txt => {
            let mut lines = format_tsv(columns, &[]);
            for (index, row) in rows.iter().enumerate() {
                if index > 0 {
                    lines.push('\n');
                }
                push_tsv_row(&mut lines, row, Some(TSV_NULL));
            }
            lines
        }
        _ => format_json(&QueryResultTextExportData { title: None, columns: columns.to_vec(), rows: rows.to_vec() })?,
    })
}

/// Run the statement again for all of its rows.
pub(crate) async fn read_all(state: &AppState, target: &Target, sql: &str) -> Result<Vec<Vec<Value>>, String> {
    let results = execute_multi_core_with_options_for_client_typed(
        state,
        &target.connection_id,
        &target.database,
        sql,
        target.schema.as_deref(),
        None,
        QueryExecutionOptions::default(),
    )
    .await
    .map_err(query_error)?;
    // What a server says while a statement runs comes as results of its own.
    let result = results.into_iter().find(|item| !item.server_message).ok_or("The statement returned no result")?;
    if result.execution_error {
        return Err(statement_error(&result));
    }
    Ok(result.result.rows)
}

/// Run the statement again and write its rows while they arrive.
async fn write_query(
    state: &AppState,
    request: ExportRequest,
    database_type: DatabaseType,
    path: String,
    task: &Task,
) -> Result<u64, String> {
    let id = uuid::Uuid::new_v4().to_string();
    // Built from JSON as the web client sends it: most of the fields have defaults.
    let export: QueryResultExportRequest = serde_json::from_value(json!({
        "exportId": id,
        "connectionId": request.target.connection_id,
        "database": request.target.database,
        "schema": request.target.schema,
        "sql": request.sql,
        "queryBaseSql": request.sql,
        "databaseType": database_type,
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
        "txnSessionId": request.transaction_id,
        "exportSchema": request.insert_schema,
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
    let rows = AtomicU64::new(0);
    let written = |progress: dbx_core::table_export::TableExportProgress| {
        rows.store(progress.rows_exported, Ordering::Relaxed);
        task.report(&ExportProgress { rows: progress.rows_exported });
    };
    let token = task.cancellation.clone();
    let completion = export_query_result_with_cleanup(state, &export, Some(token), written, true, None, None).await;
    if task.cancellation.is_cancelled() {
        return Err(CANCELLED.into());
    }
    completion.result.map(|()| rows.into_inner())
}

/// Write rows that are in memory.
fn write_rows(request: ExportRequest, path: &Path, database_type: DatabaseType) -> Result<u64, String> {
    let rows = request.rows.unwrap_or_default();
    let count = rows.len() as u64;
    let columns = request.columns;
    let text = |rows| QueryResultTextExportData { title: Some(request.table.clone()), columns: columns.clone(), rows };
    let content = match request.format {
        Format::Csv | Format::Json | Format::Txt => text_of(request.format, &columns, &rows)?.into_bytes(),
        Format::Markdown => format_markdown(&text(rows)).into_bytes(),
        Format::Html => format_html(&text(rows)).into_bytes(),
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
                database_type: Some(database_type),
                table_name: Some(request.table),
                columns,
                column_types: request.column_types.into_iter().map(Some).collect(),
                rows,
                batch_size: mode,
                identifier_quote: None,
                schema: request.insert_schema,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_make_the_file_that_all_rows_would() {
        let columns = ["a", "b"].map(String::from);
        let rows: Vec<Vec<Value>> = (0..5).map(|n| vec![json!(n), json!(format!("x\n\"{n}\""))]).collect();
        let place = std::env::temp_dir().join(format!("dbx-viva-pages-{}", std::process::id()));
        for format in [Format::Csv, Format::Txt, Format::Json] {
            for rows in [&rows[..], &rows[..0]] {
                let mut pages = Pages::new(&place, format, text_of(format, &columns, &[]).unwrap()).unwrap();
                for page in rows.chunks(2).chain([&rows[..0]]) {
                    pages.add(&text_of(format, &columns, page).unwrap()).unwrap();
                }
                pages.finish().unwrap();
                let written = std::fs::read_to_string(&place).unwrap();
                assert_eq!(written, text_of(format, &columns, rows).unwrap());
            }
        }
        std::fs::remove_file(place).unwrap();
    }
}
