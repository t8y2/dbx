//! The "File content" search of Quick Open: dbx-core walks the folders, and which folders
//! and kinds of file is kept where the desktop client keeps it.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use dbx_core::file_search::{self, GlobalSearchRequest, GlobalSearchResponse};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::session::Session;

/// The file of the desktop client, which has more of the settings of Quick Open.
const SETTINGS: &str = "global-search-settings.json";

/// The number of matches a search stops at, as in the desktop client.
const LIMIT: usize = 500;

#[derive(Serialize, Deserialize)]
pub(crate) struct SearchFolders {
    #[serde(default)]
    roots: Vec<String>,
    #[serde(default)]
    extensions: Vec<String>,
}

#[derive(Deserialize)]
pub(crate) struct Query {
    query: String,
}

/// The search that runs, which the next one cancels.
#[derive(Default)]
pub(crate) struct FileSearches(Mutex<Arc<AtomicBool>>);

impl FileSearches {
    fn next(&self) -> Arc<AtomicBool> {
        let mut running = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        running.store(true, Ordering::Relaxed);
        *running = Arc::default();
        Arc::clone(&running)
    }
}

/// The settings as the file has them, or none where there is no file yet.
fn settings(data_dir: &Path) -> Result<Map<String, Value>, String> {
    let path = data_dir.join(SETTINGS);
    match std::fs::read(&path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|error| format!("Failed to parse {}: {error}", path.display()))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(format!("Failed to read {}: {error}", path.display())),
    }
}

/// Texts without the blanks around them, each once.
fn tidy(texts: Vec<String>, clean: impl Fn(&str) -> String) -> Vec<String> {
    let mut kept = Vec::new();
    for text in texts {
        let text = clean(text.trim());
        if !text.is_empty() && !kept.contains(&text) {
            kept.push(text);
        }
    }
    kept
}

/// SQL files are searched unless the user names other kinds.
fn normal(folders: SearchFolders) -> SearchFolders {
    let roots = tidy(folders.roots, str::to_owned);
    let mut extensions = tidy(folders.extensions, |name| name.trim_start_matches('.').to_lowercase());
    if extensions.is_empty() {
        extensions.push("sql".to_owned());
    }
    SearchFolders { roots, extensions }
}

impl Session {
    pub(crate) fn search_folders(&self) -> Result<SearchFolders, String> {
        let kept = Value::Object(settings(&self.data_dir)?);
        let folders = serde_json::from_value(kept).map_err(|error| format!("{SETTINGS}: {error}"))?;
        Ok(normal(folders))
    }

    /// Returns the folders as they are kept. What else the file has stays.
    pub(crate) fn keep_search_folders(&self, folders: SearchFolders) -> Result<SearchFolders, String> {
        let folders = normal(folders);
        let mut kept = settings(&self.data_dir)?;
        kept.insert("roots".to_owned(), folders.roots.clone().into());
        kept.insert("extensions".to_owned(), folders.extensions.clone().into());
        let bytes = serde_json::to_vec_pretty(&kept).map_err(|error| error.to_string())?;
        let path = self.data_dir.join(SETTINGS);
        std::fs::write(&path, bytes).map_err(|error| format!("Failed to write {}: {error}", path.display()))?;
        Ok(folders)
    }

    /// Searches the folders for the query, on the caller's thread. One that a later search
    /// cancels returns what it has found, which the caller no longer shows.
    pub(crate) fn search_files(&self, request: Query) -> Result<GlobalSearchResponse, String> {
        let cancelled = self.file_searches.next();
        let folders = self.search_folders()?;
        let request = GlobalSearchRequest {
            roots: folders.roots,
            query: request.query,
            extensions: Some(folders.extensions),
            case_sensitive: None,
            use_regex: None,
            whole_word: None,
            limit: Some(LIMIT),
            respect_ignore_rules: None,
            max_depth: None,
            search_id: None,
        };
        Ok(file_search::search(&request, &cancelled))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn folders_are_kept_beside_the_other_settings_and_searched() {
        let root = std::env::temp_dir().join(format!("dbx-viva-files-{}", uuid::Uuid::new_v4()));
        let scripts = root.join("scripts");
        std::fs::create_dir_all(&scripts).unwrap();
        std::fs::write(scripts.join("report.sql"), "SELECT *\nFROM pilgrims;\n").unwrap();
        std::fs::write(scripts.join("notes.md"), "pilgrims\n").unwrap();
        let session =
            Session::open(serde_json::from_value(json!({"stateDir": &root, "connections": []})).unwrap()).unwrap();
        let find = || session.search_files(serde_json::from_value(json!({"query": "PILGRIMS"})).unwrap()).unwrap();

        let none = session.search_folders().unwrap();
        assert_eq!((none.roots.len(), none.extensions), (0, vec!["sql".to_owned()]));
        assert!(find().matches.is_empty());

        std::fs::write(root.join(SETTINGS), r#"{"matchMode":"enhanced"}"#).unwrap();
        let scripts = scripts.to_string_lossy().into_owned();
        let kept = session
            .keep_search_folders(SearchFolders { roots: vec![format!(" {scripts} "), scripts], extensions: vec![] })
            .unwrap();
        assert_eq!(kept.roots.len(), 1);
        assert_eq!(settings(&root).unwrap()["matchMode"], "enhanced");
        let found = find();
        assert_eq!(found.matches.len(), 1, "only SQL files");
        assert_eq!((found.matches[0].line, found.matches[0].column), (2, 6));

        session
            .keep_search_folders(SearchFolders { roots: kept.roots, extensions: vec![".MD".into(), "sql".into()] })
            .unwrap();
        assert_eq!(find().matches.len(), 2);
        session.close();
        std::fs::remove_dir_all(root).unwrap();
    }
}
