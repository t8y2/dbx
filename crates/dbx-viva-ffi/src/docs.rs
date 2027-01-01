//! The data dictionary of a database as a file: PDF, Word, Markdown, Excel or HTML. The web
//! client's own code makes it, bundled in js/web-docs.js, from what is read here.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use base64::Engine;
use dbx_core::connection::AppState;
use dbx_core::docs::annotations::{apply_annotations, load_annotations, resolve_notes_path};
use dbx_core::docs::{CollectOptions, EXPORT_LANGUAGES, collect_snapshot_with_concurrency, to_standalone_html};
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::schema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::export_tables::StagedFile;
use crate::hosted::{Asked, Hosted, read};
use crate::session::{Session, Target, configured};
use crate::tables::{self, argument, for_script};
use crate::tasks::Task;

pub(crate) const SOURCE: &str = include_str!("../js/web-docs.js");
/// Tables that are read at once, as the web client has it, so that queries get through.
const TABLES_AT_ONCE: usize = 2;

/// See `dictionary` in js/web-docs.ts for the rest.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Dictionary {
    connection_id: String,
    path: String,
    /// Whether a file that is there may be replaced.
    overwrite: bool,
    #[serde(flatten)]
    request: serde_json::Map<String, Value>,
}

#[derive(Deserialize)]
pub(crate) struct Template {
    id: String,
    texts: Value,
}

#[derive(Deserialize)]
struct Written {
    file: String,
    warnings: usize,
}

/// How far a dictionary is: how many of its objects are read, or that it is being written.
#[derive(Serialize)]
#[serde(rename_all = "camelCase", tag = "phase")]
enum DictionaryNews<'a> {
    Reading { completed: usize, total: usize, object: &'a str },
    Writing,
    Written { warnings: usize },
}

pub(crate) fn dictionary_template(request: Template) -> Result<Value, String> {
    let texts = request.texts.to_string();
    read(Hosted::load(SOURCE, "webDocs", 1 << 20)?.call("template", (request.id, texts))?)
}

/// The pages about a database that the web client exports as one file.
#[derive(Deserialize)]
pub(crate) struct Documentation {
    #[serde(flatten)]
    target: Target,
    path: String,
    language: String,
}

impl Session {
    /// Write the structure of a database with the notes on it as a page for the browser.
    pub(crate) fn write_documentation(&self, request: Documentation) -> Result<String, String> {
        self.start(move |state, task| async move {
            let connection = configured(&state, &request.target.connection_id).await?;
            let options = CollectOptions {
                project_name: connection.name.clone(),
                database: request.target.database.clone(),
                schemas: request.target.schema.into_iter().filter(|schema| !schema.is_empty()).collect(),
                tables: Vec::new(),
            };
            let report = |progress: dbx_core::docs::CollectProgress| {
                let object = progress.current.as_str();
                task.report(&DictionaryNews::Reading { completed: progress.completed, total: progress.total, object });
            };
            let stopped = AtomicBool::new(false);
            let read =
                collect_snapshot_with_concurrency(&state, &connection, &options, &report, &stopped, TABLES_AT_ONCE);
            let mut snapshot = task.until_cancelled(read, async || stopped.store(true, Ordering::Relaxed)).await?;
            task.report(&DictionaryNews::Writing);
            let notes =
                resolve_notes_path(&connection.id, connection.docs_notes_path.as_deref(), state.storage.data_dir());
            let notes = match load_annotations(&notes)? {
                Some(notes) => notes,
                None => serde_json::from_value(serde_json::json!({"formatVersion": 1})).expect("no notes are notes"),
            };
            apply_annotations(&mut snapshot, &notes, connection.db_type);
            // The page has fewer languages than this client.
            let known = EXPORT_LANGUAGES.contains(&request.language.as_str());
            let html = to_standalone_html(&snapshot, &notes, if known { &request.language } else { "en" })?;
            std::fs::write(&request.path, html).map_err(|error| error.to_string())
        })
    }

    pub(crate) fn write_dictionary(&self, dictionary: Dictionary) -> Result<String, String> {
        self.start(move |state, task| async move {
            if !dictionary.overwrite && std::path::Path::new(&dictionary.path).exists() {
                return Err("The file already exists.".into());
            }
            let connection = configured(&state, &dictionary.connection_id).await?;
            let mut request = dictionary.request;
            request.insert("connection".into(), for_script(&connection)?);
            let script = Hosted::load(SOURCE, "webDocs", 1 << 20)?;
            let stopped = AtomicBool::new(false);
            let write = script.complete(Value::from(request).to_string(), async |asked| {
                answer(&state, &task, &connection, &stopped, asked).await
            });
            let written = task.until_cancelled(write, async || stopped.store(true, Ordering::Relaxed)).await?;
            let written: Written = read(written)?;
            if task.cancellation.is_cancelled() {
                return Err("Export cancelled".into());
            }
            let bytes = base64::engine::general_purpose::STANDARD.decode(written.file);
            let stage = StagedFile::new(&dictionary.path)?;
            std::fs::write(stage.path()?, bytes.map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?;
            stage.commit()?;
            task.tell(&DictionaryNews::Written { warnings: written.warnings });
            Ok(())
        })
    }
}

async fn answer(
    state: &Arc<AppState>,
    task: &Task,
    connection: &ConnectionConfig,
    stopped: &AtomicBool,
    asked: &Asked,
) -> Result<Value, String> {
    if stopped.load(Ordering::Relaxed) {
        return Err("Export cancelled".into());
    }
    let notes = || resolve_notes_path(&connection.id, connection.docs_notes_path.as_deref(), state.storage.data_dir());
    match asked.method.as_str() {
        "told" => {
            let phase = asked.args.first().map(|changes| &changes["dictionaryPhase"]);
            if phase.is_some_and(|phase| *phase == "generating") {
                task.report(&DictionaryNews::Writing);
            }
            Ok(Value::Null)
        }
        "collectDocsSnapshotForExport" => {
            let database = asked.text(1).to_string();
            let options = CollectOptions {
                project_name: database.clone(),
                database,
                schemas: argument(asked, 2)?,
                tables: argument(asked, 3)?,
            };
            let report = |progress: dbx_core::docs::CollectProgress| {
                let object = progress.current.as_str();
                task.report(&DictionaryNews::Reading { completed: progress.completed, total: progress.total, object });
            };
            let snapshot =
                collect_snapshot_with_concurrency(state, connection, &options, &report, stopped, TABLES_AT_ONCE);
            serde_json::to_value(snapshot.await?).map_err(|error| error.to_string())
        }
        "loadDocsAnnotations" => serde_json::to_value(load_annotations(&notes())?).map_err(|error| error.to_string()),
        "applyDocsAnnotations" => {
            let mut snapshot = argument(asked, 1)?;
            apply_annotations(&mut snapshot, &argument(asked, 2)?, connection.db_type);
            serde_json::to_value(snapshot).map_err(|error| error.to_string())
        }
        "listObjects" => {
            let (database, schema) = (asked.text(1), asked.text(2));
            let kinds: Option<Vec<String>> = argument(asked, 3)?;
            let objects = schema::list_objects_core(
                state,
                &connection.id,
                database,
                schema,
                None,
                None,
                None,
                kinds.as_deref(),
                None,
            );
            serde_json::to_value(objects.await?).map_err(|error| error.to_string())
        }
        _ => tables::answer(state, connection, asked).await,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn every_format_is_written_from_what_was_read() {
        let layout = dictionary_template(Template {
            id: "standard".into(),
            texts: json!({"title": "Shop", "introduction": "中文", "detailedIntroduction": "", "leftFooter": ""}),
        })
        .unwrap();
        assert_eq!((&layout["title"], &layout["paper"]), (&json!("Shop"), &json!("A4")));
        let table = json!({
            "schema": "s", "name": "boats", "kind": "TABLE", "note": "all boats", "columnNotes": {}, "indexes": [], "foreignKeys": [],
            "columns": [{"name": "id", "data_type": "integer", "is_nullable": false, "column_default": null, "is_primary_key": true,
                "extra": null, "comment": "the number", "numeric_precision": null, "numeric_scale": null, "character_maximum_length": null}],
        });
        let names = "object warnings column type length precision scale primaryKey nullable unique defaultValue extra comment indexName \
                     indexColumns indexType constraintName refSchema refTable refColumn onUpdate onDelete yes no indexesHeading \
                     foreignKeysHeading contentsHeading kindTable kindView kindMaterializedView";
        let labels: serde_json::Map<String, Value> =
            names.split_whitespace().map(|name| (name.into(), name.into())).collect();
        for (format, begins) in
            [("pdf", "%PDF"), ("docx", "PK"), ("xlsx", "PK"), ("md", "# Shop"), ("html", "<!doctype html>")]
        {
            let request = json!({
                "connection": {"id": "c", "db_type": "postgres"}, "databases": ["shop"], "schemas": [{"database": "shop", "name": "s"}],
                "objects": [{"database": "shop", "schema": "s", "name": "boats", "kind": "TABLE"}], "layout": layout, "labels": labels,
                "texts": {"skipped": "{table}: {reason}", "procedures": "Procedures", "functions": "Functions", "triggers": "Triggers"},
                "format": format, "lang": "en", "continueOnError": false,
            });
            let script = Hosted::load(SOURCE, "webDocs", 1 << 20).unwrap();
            let written = futures::executor::block_on(script.complete(request.to_string(), async |asked| {
                Ok(match asked.method.as_str() {
                    "collectDocsSnapshotForExport" => {
                        json!({"project": {"database": "shop"}, "tables": [table], "warnings": []})
                    }
                    "applyDocsAnnotations" => asked.args[1].clone(),
                    "listObjects" | "listTriggers" => json!([]),
                    _ => Value::Null,
                })
            }));
            let written: Written = read(written.unwrap()).unwrap();
            let bytes = base64::engine::general_purpose::STANDARD.decode(written.file).unwrap();
            assert!(bytes.starts_with(begins.as_bytes()), "{format}");
            if matches!(format, "md" | "html") {
                let text = String::from_utf8(bytes).unwrap();
                assert!(text.contains("boats") && text.contains("the number") && text.contains("int4"), "{text}");
            }
        }
    }
}
