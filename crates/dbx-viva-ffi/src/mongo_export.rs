//! Writing all documents that a query finds to a file, as the grid shows them.

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;

use dbx_core::connection::AppState;
use dbx_core::document_ops::find_documents_core;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::elastic_documents;
use crate::export::Format;
use crate::mongo_documents::{Conditions, Source};
use crate::mongo_script;
use crate::mongo_shell::read_found;
use crate::session::Target;
use crate::tasks::Task;

/// What finds the documents.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Found {
    /// The conditions over a collection.
    Collection(Conditions),
    /// A find() of the shell.
    Command(String),
    /// The conditions over an index of Elasticsearch.
    Index(elastic_documents::Conditions),
}

impl Found {
    /// The documents after the first `skip`, or from a cursor on, and whether there are more.
    async fn page(
        &self,
        state: &AppState,
        target: &Target,
        skip: usize,
        limit: usize,
        cursor: &mut Option<String>,
    ) -> Result<(Source, bool), String> {
        let (id, database) = (&target.connection_id, &target.database);
        let source = match self {
            Self::Collection(conditions) => {
                let query = conditions.query(skip as u64, limit as i64)?;
                let (filter, sort) = (query.filter.as_deref(), query.sort.as_deref());
                let (name, skip, limit) = (&conditions.name, skip as u64, limit as i64);
                let found =
                    find_documents_core(state, id, database, name, skip, limit, filter, None, sort, None, None, false);
                Source::from(found.await?)
            }
            Self::Command(text) => read_found(state, id, database, text, skip, limit).await?,
            Self::Index(conditions) => {
                let (source, next) = conditions.read(state, id, limit, cursor.as_deref()).await?;
                let more = next.is_some();
                if more {
                    *cursor = next;
                }
                return Ok((source, more));
            }
        };
        let more = source.len() >= limit;
        Ok((source, more))
    }

    /// Write the documents page by page and return their number. The columns are those the
    /// user sees: a field that only later documents have is not among them, as in the web
    /// client.
    pub(crate) async fn write(
        &self,
        state: &AppState,
        target: &Target,
        columns: &[String],
        format: Format,
        limit: usize,
        task: &Task,
        mut write: impl FnMut(Vec<Vec<Value>>) -> Result<(), String>,
        progress: impl Fn(u64),
    ) -> Result<u64, String> {
        let mut read = 0;
        let mut cursor = None;
        let result = loop {
            let page = tokio::select! {
                _ = task.cancellation.cancelled() => break Err(crate::export::CANCELLED.into()),
                page = self.page(state, target, read, limit, &mut cursor) => page,
            };
            let written = page.and_then(|(source, more)| {
                write(exported(&source, columns, format, false)?)?;
                read += source.len();
                Ok(more)
            });
            progress(read as u64);
            match written {
                Ok(true) => {}
                Ok(false) => break Ok(read as u64),
                Err(error) => break Err(error),
            }
        };
        if let Some(cursor) = cursor {
            elastic_documents::release(state, &target.connection_id, &cursor).await;
        }
        result
    }
}

/// `shown` is what the grid shows; see `exported` in js/mongo-shell.ts.
fn exported(source: &Source, columns: &[String], format: Format, shown: bool) -> Result<Vec<Vec<Value>>, String> {
    #[derive(Serialize)]
    struct Request<'a> {
        #[serde(flatten)]
        source: &'a Source,
        columns: &'a [String],
        json: bool,
        shown: bool,
    }
    let request = Request { source, columns, json: format == Format::Json, shown };
    if !source.is_text() {
        return mongo_script::call("exported", &request);
    }
    let mut rows: Vec<Vec<Value>> = mongo_script::call("elasticRows", &request)?;
    for cell in rows.iter_mut().flatten() {
        // JSON with the numbers that the script has no place for; see js/elastic.ts.
        if let Value::Object(whole) = cell {
            let text = whole.remove("raw").unwrap_or_default();
            *cell = text.as_str().and_then(|text| serde_json::from_str(text).ok()).unwrap_or(text);
        }
    }
    Ok(rows)
}

/// The documents that rows of a grid were made of.
#[derive(Deserialize)]
pub(crate) struct Shown {
    #[serde(flatten)]
    source: Source,
    /// The document of each row, or none for one the user added.
    places: Vec<Option<usize>>,
    /// The rows and columns of the cells the user changed.
    edited: HashSet<(usize, usize)>,
}

impl Shown {
    /// Put the values of the documents in place of what the grid shows for them.
    pub(crate) fn fill(&self, rows: &mut [Vec<Value>], columns: &[String], format: Format) -> Result<(), String> {
        let mut values = exported(&self.source, columns, format, true)?;
        for (row, (cells, place)) in rows.iter_mut().zip(&self.places).enumerate() {
            let Some(values) = place.and_then(|place| values.get_mut(place)) else { continue };
            for (column, (cell, value)) in cells.iter_mut().zip(values).enumerate() {
                if !self.edited.contains(&(row, column)) {
                    *cell = value.take();
                }
            }
        }
        Ok(())
    }
}

/// A file made of the texts of pages of rows. Each text is what the page alone would be.
pub(crate) struct Pages {
    file: BufWriter<File>,
    format: Format,
    /// The text of no rows, which the texts of the pages begin with.
    empty: String,
    /// How the file ends so far.
    end: Option<char>,
}

impl Pages {
    pub(crate) fn new(path: &Path, format: Format, empty: String) -> Result<Self, String> {
        let file = BufWriter::new(File::create(path).map_err(|error| error.to_string())?);
        Ok(Self { file, format, empty, end: None })
    }

    fn put(&mut self, text: &str) -> Result<(), String> {
        self.end = text.chars().next_back().or(self.end);
        self.file.write_all(text.as_bytes()).map_err(|error| error.to_string())
    }

    pub(crate) fn add(&mut self, text: &str) -> Result<(), String> {
        if self.format == Format::Json {
            let Some(rows) = text.strip_prefix('[').and_then(|text| text.strip_suffix("\n]")) else { return Ok(()) };
            self.put(if self.end.is_none() { "[" } else { "," })?;
            return self.put(rows);
        }
        if self.end.is_none() {
            return self.put(text);
        }
        let rows = text.strip_prefix(&self.empty).unwrap_or(text);
        if !rows.is_empty() && !rows.starts_with('\n') && self.end != Some('\n') {
            self.put("\n")?;
        }
        self.put(rows)
    }

    pub(crate) fn finish(mut self) -> Result<(), String> {
        match (self.format == Format::Json, self.end) {
            (true, None) => self.put("[]")?,
            (true, _) => self.put("\n]")?,
            _ => {}
        }
        self.file.flush().map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rows_are_exported_as_the_documents_have_them() {
        let shown: Shown = serde_json::from_value(json!({
            "documents": [{"_id": {"$oid": "65f0c0ffee00000000000001"}, "a": [1, "x"]}, {"_id": 7, "b": null}],
            "typed": [{"_id": {"$oid": "65f0c0ffee00000000000001"}, "a": [{"$numberInt": "1"}, "x"]}, {"_id": {"$numberInt": "7"}, "b": null}],
            "places": [1, null, 0],
            "edited": [[2, 0]],
        }))
        .unwrap();
        let columns = ["a", "_id"].map(String::from);
        let grid = vec![vec![json!("shown"); 2]; 3];
        for (format, first, last) in [
            (Format::Csv, json!(["", 7]), json!(["shown", "{\"$oid\":\"65f0c0ffee00000000000001\"}"])),
            (Format::Json, json!([null, {"$numberInt": "7"}]), json!(["shown", {"$oid": "65f0c0ffee00000000000001"}])),
        ] {
            let mut rows = grid.clone();
            shown.fill(&mut rows, &columns, format).unwrap();
            assert_eq!(json!(rows), json!([first, ["shown", "shown"], last]));
        }
    }
}
