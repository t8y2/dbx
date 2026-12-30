use std::io::{BufWriter, Write};
use std::sync::Arc;

use crate::commands::connection::AppState;
use dbx_core::csv_export::{
    csv_null_literal, default_query_result_csv_null_literal, export_table_data_csv_core,
    format_query_result_csv_with_options, push_query_result_csv_row_with_options, CsvEncoding, CsvQuoteMode,
    TableCsvExportOptions,
};
use serde::Deserialize;
use serde_json::Value;
use tauri::State;

use super::table_export::TableExportTasks;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResultCsvExportRequest {
    pub file_path: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    #[serde(default)]
    pub csv_quote_mode: CsvQuoteMode,
    #[serde(default)]
    pub csv_encoding: Option<CsvEncoding>,
    #[serde(default)]
    pub csv_without_bom: bool,
    /// CSV 里 NULL 写成什么。默认空字符串：查询结果导出不参与「导出再导入」的往返，
    /// NULL 写空字段才和 Navicat 等工具一致；`\N` 字面量只在整表导出里保留
    /// （那里靠它区分 NULL 与空字符串），调用方要 MySQL dump 风格时显式传入。
    #[serde(default = "default_query_result_csv_null_literal")]
    pub null_literal: String,
}

#[tauri::command]
pub async fn export_query_result_csv(
    tasks: State<'_, TableExportTasks>,
    request: QueryResultCsvExportRequest,
) -> Result<(), String> {
    let tasks = tasks.inner().clone();
    tauri::async_runtime::spawn_blocking(move || write_query_result_csv(&tasks, request))
        .await
        .map_err(|err| err.to_string())?
}

fn write_query_result_csv(tasks: &TableExportTasks, request: QueryResultCsvExportRequest) -> Result<(), String> {
    let output = tasks.stage_output(&request.file_path)?;
    {
        let file = std::fs::File::create(output.path()).map_err(|err| err.to_string())?;
        let mut writer =
            CsvEncoding::resolve(request.csv_encoding, request.csv_without_bom).writer(BufWriter::new(file))?;
        let null = csv_null_literal(&request.null_literal);
        // 空结果格式化后已含表头换行；后续只在两行数据之间追加换行。
        let mut buffer = format_query_result_csv_with_options(&request.columns, &[], request.csv_quote_mode, null);
        writer.write_all(buffer.as_bytes()).map_err(|e| e.to_string())?;
        for (index, row) in request.rows.into_iter().enumerate() {
            buffer.clear();
            if index > 0 {
                buffer.push('\n');
            }
            push_query_result_csv_row_with_options(&mut buffer, &row, request.csv_quote_mode, null);
            writer.write_all(buffer.as_bytes()).map_err(|e| e.to_string())?;
        }
        writer.flush().map_err(|e| e.to_string())?;
    }
    output.commit()
}

#[tauri::command]
pub async fn export_table_data_csv(
    state: State<'_, Arc<AppState>>,
    tasks: State<'_, TableExportTasks>,
    mut request: TableCsvExportOptions,
) -> Result<u64, String> {
    let output = tasks.stage_output(&request.file_path)?;
    request.file_path =
        output.path().to_str().ok_or_else(|| "Temporary export path is not valid UTF-8".to_string())?.to_owned();
    let rows = export_table_data_csv_core(&state, request).await?;
    tauri::async_runtime::spawn_blocking(move || output.commit()).await.map_err(|error| error.to_string())??;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_encoding_file_preserves_format_and_rejects_loss_before_commit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rows.csv");
        let tasks = TableExportTasks::default();
        let mut request: QueryResultCsvExportRequest = serde_json::from_value(serde_json::json!({
            "filePath": path, "columns": ["中"], "rows": [["文"], ["a,\"b\n"]], "csvWithoutBom": true
        }))
        .unwrap();
        write_query_result_csv(&tasks, request.clone()).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "\"中\"\n\"文\"\n\"a,\"\"b\n\"");
        request.csv_encoding = Some(CsvEncoding::Gbk);
        write_query_result_csv(&tasks, request.clone()).unwrap();
        let expected = b"\"\xD6\xD0\"\n\"\xCE\xC4\"\n\"a,\"\"b\n\"";
        assert_eq!(std::fs::read(&path).unwrap(), expected.as_slice());
        request.rows.push(vec![Value::from("😀")]);
        assert!(write_query_result_csv(&tasks, request).unwrap_err().contains("GBK"));
        assert_eq!(std::fs::read(&path).unwrap(), expected.as_slice());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    /// #16284：查询结果导出默认不再把 NULL 写成 `\N`，否则普通用户看到的
    /// 就是 MySQL dump 的约定，与 Navicat 这类工具的空白不一致。
    #[test]
    fn query_result_export_defaults_to_an_empty_null_field() {
        let request: QueryResultCsvExportRequest =
            serde_json::from_str(r#"{"filePath":"out.csv","columns":["a"],"rows":[[null]]}"#)
                .expect("request deserializes");
        assert_eq!(request.null_literal, "");
        assert_eq!(csv_null_literal(&request.null_literal), None);
    }

    #[test]
    fn query_result_export_writes_nulls_as_empty_fields() {
        let csv =
            format_query_result_csv_with_options(&["a".to_string()], &[vec![Value::Null]], CsvQuoteMode::All, None);
        assert!(!csv.contains(r"\N"), "unexpected marker in {csv:?}");
        assert_eq!(csv, "\"a\"\n");
    }

    #[test]
    fn query_result_export_still_honours_an_explicit_marker() {
        let csv = format_query_result_csv_with_options(
            &["a".to_string()],
            &[vec![Value::Null]],
            CsvQuoteMode::All,
            csv_null_literal("\\N"),
        );
        assert_eq!(csv, "\"a\"\n\\N");
    }
}
