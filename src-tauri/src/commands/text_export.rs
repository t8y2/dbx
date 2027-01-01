use dbx_core::data_grid_extractors::DataGridTransposedMarkdownLabels;
use dbx_core::dbf_export::{format_dbf, DbfExportData};
use dbx_core::text_export::{
    format_html, format_json, format_markdown, format_transposed_markdown_with_comments, MarkdownColumnComments,
    QueryResultTextExportData,
};
use serde::Deserialize;
use serde_json::Value;
use tauri::State;
use tauri_plugin_fs::FsExt;

use super::table_export::TableExportTasks;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResultTextExportRequest {
    pub file_path: String,
    #[serde(default)]
    pub title: Option<String>,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    #[serde(default)]
    pub transposed_markdown: Option<DataGridTransposedMarkdownLabels>,
}

impl QueryResultTextExportRequest {
    fn into_data(self) -> QueryResultTextExportData {
        QueryResultTextExportData { title: self.title, columns: self.columns, rows: self.rows }
    }
}

fn write_query_result_json(tasks: &TableExportTasks, request: QueryResultTextExportRequest) -> Result<(), String> {
    let output = tasks.stage_output(&request.file_path)?;
    let content = format_json(&request.into_data())?;
    std::fs::write(output.path(), content).map_err(|err| err.to_string())?;
    output.commit()
}

#[tauri::command]
pub async fn export_query_result_json(
    tasks: State<'_, TableExportTasks>,
    request: QueryResultTextExportRequest,
) -> Result<(), String> {
    let tasks = tasks.inner().clone();
    tauri::async_runtime::spawn_blocking(move || write_query_result_json(&tasks, request))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn export_query_result_markdown(
    tasks: State<'_, TableExportTasks>,
    mut request: QueryResultTextExportRequest,
    column_comments: Option<MarkdownColumnComments>,
) -> Result<(), String> {
    let tasks = tasks.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let output = tasks.stage_output(&request.file_path)?;
        let labels = request.transposed_markdown.take();
        let data = request.into_data();
        let content = match labels {
            Some(labels) => {
                format_transposed_markdown_with_comments(&data, &labels.field, &labels.data, column_comments.as_ref())
            }
            None => format_markdown(&data),
        };
        std::fs::write(output.path(), format!("\u{FEFF}{content}")).map_err(|err| err.to_string())?;
        output.commit()
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn export_query_result_dbf(
    tasks: State<'_, TableExportTasks>,
    file_path: String,
    request: DbfExportData,
) -> Result<(), String> {
    let tasks = tasks.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let output = tasks.stage_output(&file_path)?;
        let bytes = format_dbf(request)?;
        std::fs::write(output.path(), bytes).map_err(|err| err.to_string())?;
        output.commit()
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn export_query_result_html(
    tasks: State<'_, TableExportTasks>,
    request: QueryResultTextExportRequest,
) -> Result<(), String> {
    let tasks = tasks.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let output = tasks.stage_output(&request.file_path)?;
        let content = format_html(&request.into_data());
        std::fs::write(output.path(), content).map_err(|err| err.to_string())?;
        output.commit()
    })
    .await
    .map_err(|err| err.to_string())?
}

fn write_query_result_text(tasks: &TableExportTasks, file_path: &str, content: &str) -> Result<(), String> {
    let output = tasks.stage_output(file_path)?;
    std::fs::write(output.path(), content).map_err(|err| err.to_string())?;
    output.commit()
}

#[tauri::command]
pub async fn export_query_result_text(
    app: tauri::AppHandle,
    tasks: State<'_, TableExportTasks>,
    file_path: String,
    content: String,
) -> Result<(), String> {
    // Keep the save dialog's filesystem grant when moving the write out of plugin-fs.
    if !app.fs_scope().is_allowed(&file_path) {
        return Err("Export path is outside the allowed filesystem scope".into());
    }
    let tasks = tasks.inner().clone();
    tauri::async_runtime::spawn_blocking(move || write_query_result_text(&tasks, &file_path, &content))
        .await
        .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::{write_query_result_json, QueryResultTextExportRequest, TableExportTasks};

    #[test]
    fn text_export_preserves_existing_file_on_conflict_and_replaces_on_success() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("result.sql");
        std::fs::write(&file, "previous").unwrap();
        let tasks = TableExportTasks::default();
        let path = file.to_str().unwrap();
        let pending = tasks.stage_output(path).unwrap();
        std::fs::write(pending.path(), "unfinished").unwrap();
        assert!(super::write_query_result_text(&tasks, path, "other").is_err());
        drop(pending);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "previous");
        super::write_query_result_text(&tasks, path, "SELECT '中文';\r\n").unwrap();
        assert_eq!(std::fs::read_to_string(file).unwrap(), "SELECT '中文';\r\n");
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn writes_json_without_utf8_bom() {
        let path = std::env::temp_dir().join(format!("dbx-json-export-{}.json", uuid::Uuid::new_v4()));
        write_query_result_json(
            &TableExportTasks::default(),
            QueryResultTextExportRequest {
                file_path: path.to_string_lossy().into_owned(),
                title: None,
                columns: vec!["id".to_string(), "name".to_string()],
                rows: vec![vec![json!(1), json!("Ada")]],
                transposed_markdown: None,
            },
        )
        .unwrap();

        let bytes = std::fs::read(&path).unwrap();
        let _ = std::fs::remove_file(&path);

        assert!(!bytes.starts_with(b"\xEF\xBB\xBF"));
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), json!([{ "id": 1, "name": "Ada" }]));
    }
}
