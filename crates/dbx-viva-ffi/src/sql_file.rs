//! Running SQL files.

use std::path::Path;
use std::time::Instant;

use dbx_core::query::connection_readonly_name;
use dbx_core::sql::{SqlFileEncoding, SqlFileRequest, SqlFileStatus};
use dbx_core::sql_file_import::{
    SqlFileProgressEmitter, execute_sql_file_paths, mysql_like_sql_file_bootstrap_analysis,
    read_sql_file_preview_with_encoding,
};
use serde::{Deserialize, Serialize};

use crate::session::Session;

/// How much of a file is read to judge it, and how much of that is shown.
const READ_CHARS: usize = 1_000_000;
const SHOWN_CHARS: usize = 20_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SqlFilePreviewRequest {
    file_path: String,
    encoding: SqlFileEncoding,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SqlFilePreview {
    text: String,
    truncated: bool,
    size: u64,
    /// The file says itself which database it is for.
    names_database: bool,
}

impl Session {
    pub(crate) fn preview_sql_file(&self, request: SqlFilePreviewRequest) -> Result<SqlFilePreview, String> {
        self.run(|_| async move {
            let path = Path::new(&request.file_path);
            let size = tokio::fs::metadata(path).await.map_err(|error| error.to_string())?.len();
            let content = read_sql_file_preview_with_encoding(path, READ_CHARS, request.encoding).await?;
            let names_database = mysql_like_sql_file_bootstrap_analysis(&content).can_execute_without_selected_database;
            let text: String = content.chars().take(SHOWN_CHARS).collect();
            Ok(SqlFilePreview { truncated: text.len() < content.len(), text, size, names_database })
        })
    }

    pub(crate) fn run_sql_file(&self, request: SqlFileRequest) -> Result<String, String> {
        self.start(|state, task| async move {
            if let Some(name) = connection_readonly_name(&state, &request.connection_id).await {
                return Err(format!(
                    "Read-only mode: connection '{name}' has read-only protection enabled. SQL file execution blocked."
                ));
            }
            let mut cancelled = false;
            let mut progress = SqlFileProgressEmitter::new(|progress| match progress.status {
                SqlFileStatus::StatementFailed => task.tell(&progress),
                status => {
                    cancelled = status == SqlFileStatus::Cancelled;
                    task.report(&progress);
                }
            });
            let paths = [Path::new(&request.file_path)];
            let token = task.cancellation.clone();
            execute_sql_file_paths(&state, &request, &paths, token, Instant::now(), |update| progress.emit(update))
                .await?;
            // dbx-core does not call a cancelled run an error.
            if cancelled { Err("SQL file execution cancelled".into()) } else { Ok(()) }
        })
    }
}
