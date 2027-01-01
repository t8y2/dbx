use super::*;
use crate::csv_export::{CsvEncoding, CsvWriter};

enum Output {
    Text(CsvWriter<BufWriter<File>>, String),
    Json(JsonStreamWriter),
    Sql(Box<SqlInsertWriter>),
    Xlsx(Option<Box<StreamingXlsxWriter<BufWriter<File>>>>),
}

pub(super) struct QueryResultExportWriter<'a> {
    request: &'a QueryResultExportRequest,
    format: String,
    output: Output,
    columns: Vec<String>,
    column_types: Vec<String>,
    initialized: bool,
}

impl<'a> QueryResultExportWriter<'a> {
    pub(super) fn new(request: &'a QueryResultExportRequest, externally_staged: bool) -> Result<Self, String> {
        let format = request.format.to_lowercase();
        let output = match format.as_str() {
            "csv" | "txt" => {
                let file = BufWriter::new(
                    File::create(&request.file_path).map_err(|e| format!("Failed to create file: {e}"))?,
                );
                let encoding = if format == "csv" {
                    CsvEncoding::resolve(request.csv_encoding, request.csv_without_bom)
                } else {
                    CsvEncoding::Utf8Bom
                };
                Output::Text(encoding.writer(file)?, String::new())
            }
            "json" => Output::Json(JsonStreamWriter::create_for_export(request, externally_staged)?),
            "sql" => Output::Sql(Box::new(SqlInsertWriter::create_for_export(request, externally_staged)?)),
            "xlsx" => Output::Xlsx(None),
            _ => return Err(format!("Unsupported streaming query-result export format: {format}")),
        };
        Ok(Self { request, format, output, columns: Vec::new(), column_types: Vec::new(), initialized: false })
    }

    pub(super) fn set_columns(
        &mut self,
        columns: &[String],
        column_types: &[String],
        spatial_columns: &[SpatialColumn],
    ) -> Result<(), String> {
        if self.initialized {
            return Ok(());
        }
        self.columns = columns.to_vec();
        self.column_types =
            resolve_export_column_types(columns, column_types, self.request.export_column_types.as_deref());
        match &mut self.output {
            Output::Text(file, _) => {
                let header = format_text_export_header(
                    &self.format,
                    columns,
                    self.request.csv_quote_mode,
                    csv_null_literal(&self.request.null_literal),
                );
                file.write_all(header.as_bytes()).map_err(|e| format!("Failed to write export header: {e}"))?;
            }
            Output::Sql(writer) => {
                writer.set_columns(columns.to_vec(), &self.column_types, spatial_columns, self.request)?;
            }
            Output::Xlsx(writer) => {
                let file =
                    File::create(&self.request.file_path).map_err(|e| format!("Failed to create XLSX file: {e}"))?;
                *writer = Some(Box::new(start_query_result_xlsx_workbook(
                    BufWriter::new(file),
                    self.request,
                    columns,
                    &self.column_types,
                )?));
            }
            Output::Json(writer) => writer.set_columns(columns),
        }
        self.initialized = true;
        Ok(())
    }

    pub(super) fn write_row(
        &mut self,
        row: &[Value],
        column_types: Option<&[String]>,
        spatial_values: Option<Vec<Option<u32>>>,
    ) -> Result<(), String> {
        if !self.initialized {
            self.set_columns(&[], &[], &[])?;
        }
        let formatted = crate::temporal_format::format_temporal_export_row_with_string_types_cow(
            row,
            column_types.unwrap_or(&self.column_types),
            self.request.date_time_format.as_deref(),
        );
        match &mut self.output {
            Output::Text(file, buffer) => write_text_export_row(
                file,
                &self.format,
                formatted.as_ref(),
                buffer,
                self.request.csv_quote_mode,
                csv_null_literal(&self.request.null_literal),
            ),
            Output::Json(writer) => writer.write_row(&self.columns, formatted.as_ref()),
            Output::Sql(writer) => writer.write_row(formatted.into_owned(), spatial_values),
            Output::Xlsx(Some(writer)) => {
                writer.write_row(formatted.as_ref()).map_err(|e| format!("Failed to write XLSX row: {e}"))
            }
            Output::Xlsx(None) => Err("XLSX export writer missing".to_string()),
        }
    }

    pub(super) fn finish(mut self, xlsx_font_family: Option<&str>) -> Result<(), String> {
        if !self.initialized {
            self.set_columns(&[], &[], &[])?;
        }
        match self.output {
            Output::Text(mut file, _) => file.flush().map_err(|e| format!("Failed to flush text export file: {e}")),
            Output::Json(writer) => writer.finish(),
            Output::Sql(writer) => (*writer).finish(),
            Output::Xlsx(Some(writer)) => {
                let mut file = finish_streaming_xlsx_workbook(writer.with_font_family(xlsx_font_family))
                    .map_err(|e| format!("Failed to finalize XLSX file: {e}"))?;
                file.flush().map_err(|e| format!("Failed to flush XLSX file: {e}"))
            }
            Output::Xlsx(None) => Err("XLSX export writer missing".to_string()),
        }
    }
}
