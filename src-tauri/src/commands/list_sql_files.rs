use super::external_sql::content_hash;
use dbx_core::sql::decode_sql_file_bytes;
use regex::Regex;
use serde::Serialize;
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const MAX_SCAN_DEPTH: usize = 10;
/// Database-script extensions shown by default in the SQL file panel (#14204):
/// `.sql`/`.ddl` plus the per-engine suffixes used in version-controlled repos
/// (PostgreSQL `.psql`/`.plpgsql`/`.sqlpg`, Oracle `.prc`/`.fnc`/`.pkb`/`.pks`/
/// `.pck`/`.pls`/`.plsql`/`.tps`/`.tpb`/`.trg`, SQL Server `.tsql`/`.spc`,
/// MySQL/MariaDB `.trg`/`.rout`). JS/Mongo scripts stay opt-in via the filter
/// setting. Keep in sync with `isSqlOrScriptFilePath` in the frontend
/// `sqlFileOpen.ts`, which decides editor vs. system-application open.
const DEFAULT_FILE_FILTER: &str =
    r"(?i)\.(sql|ddl|psql|plpgsql|sqlpg|prc|fnc|pkb|pks|pck|pls|plsql|tps|tpb|trg|tsql|spc|rout)$";
const MAX_SEARCH_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_SEARCH_FILE_MATCHES: usize = 100;
const MAX_SEARCH_MATCHES: usize = 1000;
const MAX_SEARCH_LINE_CHARS: usize = 200;

/// Directories that are never interesting for SQL file browsing but are huge
/// (often tens of thousands of entries), which makes a recursive scan take
/// long enough to freeze the UI. Skipped outright.
const PRUNED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".idea",
    ".vscode",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".gradle",
    ".m2",
    ".cache",
];

#[derive(Debug, Serialize)]
pub struct SqlFileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub children: Vec<SqlFileEntry>,
    pub modified_at: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileSearchSegment {
    text: String,
    matched: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileSearchContext {
    line_number: usize,
    text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileSearchMatch {
    line_number: usize,
    column: usize,
    line_text: String,
    segments: Vec<SqlFileSearchSegment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_before: Option<SqlFileSearchContext>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_after: Option<SqlFileSearchContext>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileSearchFile {
    path: String,
    matches: Vec<SqlFileSearchMatch>,
    total_matches: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_hash: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedSqlSearchFile {
    path: String,
    reason: String,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileSearchResult {
    files: Vec<SqlFileSearchFile>,
    skipped_files: Vec<SkippedSqlSearchFile>,
    truncated: bool,
}

pub(super) fn validate_file_name(file_name: &str) -> Result<&str, String> {
    let file_name = file_name.trim();
    if file_name.is_empty() || file_name == "." || file_name == ".." || file_name.contains(['/', '\\']) {
        return Err("File name must not contain a path".to_string());
    }
    Ok(file_name)
}

fn validate_directory_name(directory_name: &str) -> Result<&str, String> {
    let directory_name = directory_name.trim();
    if directory_name.is_empty()
        || directory_name == "."
        || directory_name == ".."
        || directory_name.contains(['/', '\\', '\0'])
    {
        return Err("Folder name must not contain a path".to_string());
    }
    let mut components = Path::new(directory_name).components();
    if !matches!(components.next(), Some(std::path::Component::Normal(_))) || components.next().is_some() {
        return Err("Folder name must not contain a path".to_string());
    }
    if is_pruned_dir(directory_name) {
        return Err("This folder name is excluded from the SQL file browser".to_string());
    }
    Ok(directory_name)
}

// A directory entry itself must not be a symlink: canonicalizing one would
// rename/delete its target instead of the entry the user selected.
fn managed_child_directory(root_path: &str, folder_path: &str) -> Result<PathBuf, String> {
    let metadata =
        std::fs::symlink_metadata(folder_path).map_err(|error| format!("Failed to inspect SQL folder: {error}"))?;
    if !metadata.file_type().is_dir() {
        return Err("Only directories can be managed here".to_string());
    }
    let root = canonical_directory(Path::new(root_path), "SQL root folder")?;
    let folder = managed_directory(root_path, folder_path)?;
    if folder == root {
        return Err("The opened root folder cannot be renamed or deleted".to_string());
    }
    Ok(folder)
}

fn validate_sql_file_name(file_name: &str) -> Result<&str, String> {
    let file_name = validate_file_name(file_name)?;
    if !file_name.to_ascii_lowercase().ends_with(".sql") || file_name.len() <= 4 {
        return Err("Only .sql files can be managed here".to_string());
    }
    Ok(file_name)
}

fn renamed_sql_file_display_path(file_path: &str, file_name: &str) -> Result<String, String> {
    #[cfg(windows)]
    let parent_end = file_path.rfind(['/', '\\']).map(|index| index + 1);
    #[cfg(not(windows))]
    let parent_end = file_path.rfind('/').map(|index| index + 1);

    Ok(parent_end.map_or_else(|| file_name.to_owned(), |index| format!("{}{}", &file_path[..index], file_name)))
}

fn canonical_directory(path: &Path, label: &str) -> Result<PathBuf, String> {
    let path = std::fs::canonicalize(path).map_err(|error| format!("Failed to resolve {label}: {error}"))?;
    if !path.is_dir() {
        return Err(format!("{label} is not a directory"));
    }
    Ok(path)
}

fn managed_directory(root_path: &str, directory_path: &str) -> Result<PathBuf, String> {
    let root = canonical_directory(Path::new(root_path), "SQL root folder")?;
    let directory = canonical_directory(Path::new(directory_path), "SQL folder")?;
    if !directory.starts_with(&root) {
        return Err("SQL folder is outside the opened root folder".to_string());
    }
    Ok(directory)
}

fn managed_file(root_path: &str, file_path: &str) -> Result<PathBuf, String> {
    let root = canonical_directory(Path::new(root_path), "SQL root folder")?;
    let path = Path::new(file_path);
    let parent = path.parent().filter(|parent| !parent.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."));
    let parent = canonical_directory(parent, "SQL file parent folder")?;
    if !parent.starts_with(&root) {
        return Err("File is outside the opened root folder".to_string());
    }
    // Resolve the parent only: renaming/deleting a file link must affect the
    // selected entry, while files reached through an outside folder stay blocked.
    let file_name = path.file_name().ok_or_else(|| "Failed to resolve SQL file name".to_string())?;
    let file = parent.join(file_name);
    let metadata = std::fs::metadata(&file).map_err(|error| format!("Failed to inspect SQL file: {error}"))?;
    if !metadata.is_file() {
        return Err("Only files can be managed here".to_string());
    }
    Ok(file)
}

fn is_pruned_dir(name: &str) -> bool {
    PRUNED_DIRS.iter().any(|d| name.eq_ignore_ascii_case(d))
}

fn glob_to_regex(glob: &str) -> String {
    let mut pattern = String::from("(?i)^");
    for character in glob.chars() {
        match character {
            '*' => pattern.push_str(".*"),
            '?' => pattern.push('.'),
            _ => pattern.push_str(&regex::escape(&character.to_string())),
        }
    }
    pattern.push('$');
    pattern
}

fn is_glob_filter(file_filter: &str) -> bool {
    let characters: Vec<char> = file_filter.chars().collect();
    if !characters.contains(&'*') && !characters.contains(&'?') {
        return false;
    }
    for (index, character) in characters.iter().enumerate() {
        if matches!(character, '\\' | '(' | ')' | '[' | ']' | '{' | '}' | '^' | '$' | '|' | '+') {
            return false;
        }
        // A wildcard directly after `.` is a regex quantifier (`.*`, `.?`),
        // not a glob wildcard: `.*sql` must stay a regex while `*.sql` is a glob.
        if matches!(character, '*' | '?') && index > 0 && characters[index - 1] == '.' {
            return false;
        }
    }
    true
}

fn compile_file_filter(file_filter: &str) -> Result<Regex, String> {
    let file_filter = file_filter.trim();
    let file_filter = if file_filter.is_empty() { DEFAULT_FILE_FILTER } else { file_filter };
    let pattern = if is_glob_filter(file_filter) { glob_to_regex(file_filter) } else { file_filter.to_string() };
    Regex::new(&pattern).map_err(|error| format!("Invalid file filter regular expression: {error}"))
}

fn scan_sql_files(dir: &Path, depth: usize, visited: &mut HashSet<String>, file_filter: &Regex) -> Vec<SqlFileEntry> {
    scan_sql_files_with_directories(dir, depth, visited, file_filter, false)
}

fn scan_sql_files_with_directories(
    dir: &Path,
    depth: usize,
    visited: &mut HashSet<String>,
    file_filter: &Regex,
    include_empty_directories: bool,
) -> Vec<SqlFileEntry> {
    scan_sql_files_with_diagnostics(dir, depth, visited, file_filter, include_empty_directories, None)
}

fn file_modified_at(path: &Path) -> u64 {
    std::fs::metadata(path)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn scan_sql_files_with_diagnostics(
    dir: &Path,
    depth: usize,
    visited: &mut HashSet<String>,
    file_filter: &Regex,
    include_empty_directories: bool,
    mut skipped_files: Option<&mut Vec<SkippedSqlSearchFile>>,
) -> Vec<SqlFileEntry> {
    if depth > MAX_SCAN_DEPTH {
        return vec![];
    }

    // Track the current ancestry to stop symlink loops while allowing multiple
    // display paths to the same directory to retain their own children.
    let canonical = std::fs::canonicalize(dir).ok();
    if let Some(ref c) = canonical {
        let c_str = c.to_string_lossy().to_string();
        if !visited.insert(c_str) {
            return vec![];
        }
    }

    let mut entries = Vec::new();
    let dir_entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => {
            if let Some(skipped) = skipped_files.as_deref_mut() {
                skipped.push(SkippedSqlSearchFile {
                    path: dir.to_string_lossy().into_owned(),
                    reason: "unreadable".to_string(),
                });
            }
            if let Some(ref canonical) = canonical {
                visited.remove(canonical.to_string_lossy().as_ref());
            }
            return entries;
        }
    };

    for entry in dir_entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => {
                if let Some(skipped) = skipped_files.as_deref_mut() {
                    skipped.push(SkippedSqlSearchFile {
                        path: dir.to_string_lossy().into_owned(),
                        reason: "unreadable".to_string(),
                    });
                }
                continue;
            }
        };
        let path = entry.path();
        let file_type = match entry.file_type().and_then(|file_type| {
            if file_type.is_symlink() {
                std::fs::metadata(&path).map(|metadata| metadata.file_type())
            } else {
                Ok(file_type)
            }
        }) {
            Ok(ft) => ft,
            Err(_) => {
                if let Some(skipped) = skipped_files.as_deref_mut() {
                    skipped.push(SkippedSqlSearchFile {
                        path: entry.path().to_string_lossy().into_owned(),
                        reason: "unreadable".to_string(),
                    });
                }
                continue;
            }
        };
        let name = match path.file_name().and_then(|n| n.to_str()) {
            Some(name) => name.to_string(),
            None => continue,
        };

        if file_type.is_dir() {
            if is_pruned_dir(&name) {
                continue;
            }
            let children = scan_sql_files_with_diagnostics(
                &path,
                depth + 1,
                visited,
                file_filter,
                include_empty_directories,
                skipped_files.as_deref_mut(),
            );
            if include_empty_directories || !children.is_empty() {
                entries.push(SqlFileEntry {
                    name,
                    path: path.to_string_lossy().to_string(),
                    is_dir: true,
                    children,
                    modified_at: file_modified_at(&path),
                });
            }
        } else if file_type.is_file() && file_filter.is_match(&name) {
            entries.push(SqlFileEntry {
                name,
                path: path.to_string_lossy().to_string(),
                is_dir: false,
                children: vec![],
                modified_at: file_modified_at(&path),
            });
        }
    }

    entries.sort_by(|a, b| {
        if a.is_dir != b.is_dir {
            b.is_dir.cmp(&a.is_dir)
        } else {
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        }
    });

    if let Some(ref canonical) = canonical {
        visited.remove(canonical.to_string_lossy().as_ref());
    }
    entries
}

#[tauri::command]
pub async fn list_sql_files_in_folder(
    folder_path: String,
    file_filter: Option<String>,
    include_empty_directories: Option<bool>,
) -> Result<Vec<SqlFileEntry>, String> {
    let path = Path::new(&folder_path).to_path_buf();
    let file_filter = compile_file_filter(file_filter.as_deref().unwrap_or(DEFAULT_FILE_FILTER))?;
    // Filesystem scanning is blocking work; run it on a thread pool so the
    // Tauri main thread (and thus the webview) does not freeze while large
    // folders are being walked.
    tauri::async_runtime::spawn_blocking(move || {
        if !path.is_dir() {
            return Err(format!("Path is not a directory: {}", folder_path));
        }
        let mut visited = HashSet::new();
        Ok(if include_empty_directories.unwrap_or(false) {
            scan_sql_files_with_directories(&path, 0, &mut visited, &file_filter, true)
        } else {
            scan_sql_files(&path, 0, &mut visited, &file_filter)
        })
    })
    .await
    .map_err(|e| format!("Failed to scan folder: {e}"))?
}

// Lowercasing can expand a character (for example, İ). Translate matching
// offsets back to the original text before computing editor positions.
fn original_search_range(text: &str, lower_start: usize, lower_end: usize) -> (usize, usize) {
    let mut lower_offset = 0;
    let mut original_start = None;
    for (offset, character) in text.char_indices() {
        let next_lower_offset = lower_offset + character.to_lowercase().map(char::len_utf8).sum::<usize>();
        if original_start.is_none() && next_lower_offset > lower_start {
            original_start = Some(offset);
        }
        if next_lower_offset >= lower_end {
            return (original_start.unwrap_or(offset), offset + character.len_utf8());
        }
        lower_offset = next_lower_offset;
    }
    (original_start.unwrap_or(text.len()), text.len())
}

fn search_context(text: &str, line_number: usize) -> Option<SqlFileSearchContext> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let end = text.char_indices().nth(MAX_SEARCH_LINE_CHARS).map_or(text.len(), |(offset, _)| offset);
    Some(SqlFileSearchContext {
        line_number,
        text: format!("{}{}", &text[..end], if end < text.len() { "..." } else { "" }),
    })
}

fn search_snippet(
    line: &str,
    query: &str,
    first_match: usize,
    first_match_end: usize,
) -> (String, Vec<SqlFileSearchSegment>) {
    let first_match_char = line[..first_match].chars().count();
    let start_char = first_match_char.saturating_sub(20);
    let start = line.char_indices().nth(start_char).map_or(line.len(), |(offset, _)| offset);
    let end = line[start..].char_indices().nth(MAX_SEARCH_LINE_CHARS).map_or(line.len(), |(offset, _)| start + offset);
    let snippet = &line[start..end];
    let lower = snippet.to_lowercase();
    let mut segments = Vec::new();
    if start > 0 {
        segments.push(SqlFileSearchSegment { text: "...".to_string(), matched: false });
    }
    let mut cursor = 0;
    let mut lower_cursor = 0;
    // A query itself can exceed the preview budget. Highlight the visible part
    // of its first match even though the clipped preview lacks the full query.
    if first_match_end > end {
        let match_start = first_match - start;
        if match_start > 0 {
            segments.push(SqlFileSearchSegment { text: snippet[..match_start].to_string(), matched: false });
        }
        segments.push(SqlFileSearchSegment { text: snippet[match_start..].to_string(), matched: true });
        cursor = snippet.len();
        lower_cursor = lower.len();
    }
    while let Some(relative_start) = lower[lower_cursor..].find(query) {
        let lower_start = lower_cursor + relative_start;
        let lower_end = lower_start + query.len();
        let (match_start, match_end) = original_search_range(snippet, lower_start, lower_end);
        if match_start > cursor {
            segments.push(SqlFileSearchSegment { text: snippet[cursor..match_start].to_string(), matched: false });
        }
        if match_end > cursor {
            segments.push(SqlFileSearchSegment {
                text: snippet[match_start.max(cursor)..match_end].to_string(),
                matched: true,
            });
            cursor = match_end;
        }
        lower_cursor = lower_end;
    }
    if cursor < snippet.len() {
        segments.push(SqlFileSearchSegment { text: snippet[cursor..].to_string(), matched: false });
    }
    if end < line.len() {
        segments.push(SqlFileSearchSegment { text: "...".to_string(), matched: false });
    }
    let line_text = segments.iter().map(|segment| segment.text.as_str()).collect::<String>();
    (line_text, segments)
}

fn search_sql_text(path: String, text: &str, query: &str, remaining_matches: &mut usize) -> SqlFileSearchFile {
    let mut result = SqlFileSearchFile { path, matches: Vec::new(), total_matches: 0, content_hash: None };
    let mut previous_line = None;
    let mut lines = text.split('\n').enumerate().peekable();
    while let Some((index, raw_line)) = lines.next() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if let Some(lower_start) = line.to_lowercase().find(query) {
            result.total_matches += 1;
            if result.matches.len() < MAX_SEARCH_FILE_MATCHES && *remaining_matches > 0 {
                let (start, end) = original_search_range(line, lower_start, lower_start + query.len());
                let (line_text, segments) = search_snippet(line, query, start, end);
                result.matches.push(SqlFileSearchMatch {
                    line_number: index + 1,
                    // CodeMirror/JavaScript positions count UTF-16 code units.
                    column: line[..start].encode_utf16().count() + 1,
                    line_text,
                    segments,
                    context_before: previous_line.and_then(|text| search_context(text, index)),
                    context_after: lines.peek().and_then(|(_, text)| search_context(text, index + 2)),
                });
                *remaining_matches -= 1;
            }
        }
        previous_line = Some(line);
    }
    result
}

fn read_sql_search_file(path: &Path, include_content_hash: bool) -> Result<(String, Option<Vec<u8>>), &'static str> {
    let metadata = std::fs::metadata(path).map_err(|_| "unreadable")?;
    if !metadata.file_type().is_file() {
        return Err("notRegularFile");
    }
    let file = std::fs::File::open(path).map_err(|_| "unreadable")?;
    let metadata = file.metadata().map_err(|_| "unreadable")?;
    if !metadata.is_file() {
        return Err("notRegularFile");
    }
    if metadata.len() > MAX_SEARCH_FILE_BYTES {
        return Err("tooLarge");
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_SEARCH_FILE_BYTES + 1).read_to_end(&mut bytes).map_err(|_| "unreadable")?;
    if bytes.len() as u64 > MAX_SEARCH_FILE_BYTES {
        return Err("tooLarge");
    }
    let text = decode_sql_file_bytes(&bytes).map_err(|_| "invalidEncoding")?;
    Ok((text, include_content_hash.then_some(bytes)))
}

fn search_sql_entries(
    entries: Vec<SqlFileEntry>,
    query: &str,
    visited_files: &mut HashSet<String>,
    remaining_matches: &mut usize,
    result: &mut SqlFileSearchResult,
    include_content_hash: bool,
) {
    for entry in entries {
        if entry.is_dir {
            search_sql_entries(entry.children, query, visited_files, remaining_matches, result, include_content_hash);
            continue;
        }
        // Preserve the same display-path identities as the tree, including on
        // Windows. Overlapping roots must not consume the snippet budget twice.
        if !visited_files.insert(entry.path.clone()) {
            continue;
        }
        // Candidates come only from the bounded tree scan. Follow links just
        // as opening a tree entry does, retaining its display path in results.
        match read_sql_search_file(Path::new(&entry.path), include_content_hash) {
            Ok((text, bytes)) => {
                let mut file = search_sql_text(entry.path, &text, query, remaining_matches);
                if file.total_matches > 0 {
                    file.content_hash = bytes.as_deref().map(content_hash);
                    result.truncated |= file.matches.len() < file.total_matches;
                    result.files.push(file);
                }
            }
            Err(reason) => {
                result.skipped_files.push(SkippedSqlSearchFile { path: entry.path, reason: reason.to_string() })
            }
        }
    }
}

#[tauri::command]
pub async fn search_sql_file_contents(
    roots: Vec<String>,
    file_filter: Option<String>,
    query: String,
    include_content_hash: Option<bool>,
) -> Result<SqlFileSearchResult, String> {
    let query = query.trim().to_lowercase();
    if query.is_empty() || roots.is_empty() {
        return Ok(SqlFileSearchResult::default());
    }
    let file_filter = compile_file_filter(file_filter.as_deref().unwrap_or(DEFAULT_FILE_FILTER))?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut result = SqlFileSearchResult::default();
        let mut visited_files = HashSet::new();
        let mut remaining_matches = MAX_SEARCH_MATCHES;
        for root in roots {
            if canonical_directory(Path::new(&root), "SQL root folder").is_err() {
                result.skipped_files.push(SkippedSqlSearchFile { path: root, reason: "unreadable".to_string() });
                continue;
            }
            let entries = scan_sql_files_with_diagnostics(
                Path::new(&root),
                0,
                &mut HashSet::new(),
                &file_filter,
                false,
                Some(&mut result.skipped_files),
            );
            // Even after the preview budget is exhausted, scan every candidate
            // so content-only files remain visible and line counts stay exact.
            search_sql_entries(
                entries,
                &query,
                &mut visited_files,
                &mut remaining_matches,
                &mut result,
                include_content_hash.unwrap_or_default(),
            );
        }
        result
    })
    .await
    .map_err(|error| format!("Failed to search SQL files: {error}"))
}

#[tauri::command]
pub async fn create_sql_file_in_folder(
    root_path: String,
    directory_path: String,
    file_name: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file_name = validate_sql_file_name(&file_name)?.to_owned();
        let directory = managed_directory(&root_path, &directory_path)?;
        let path = directory.join(&file_name);
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|error| format!("Failed to create SQL file: {error}"))?;
        // Keep the path form used by the file tree. `canonicalize` returns a
        // Windows extended-length path, which is a different frontend identity.
        Ok(Path::new(&directory_path).join(file_name).to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| format!("Failed to create SQL file: {error}"))?
}

#[tauri::command]
pub async fn rename_sql_file_in_folder(
    root_path: String,
    file_path: String,
    file_name: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file_name = validate_file_name(&file_name)?.to_owned();
        let display_path = renamed_sql_file_display_path(&file_path, &file_name)?;
        let file = managed_file(&root_path, &file_path)?;
        let target =
            file.parent().ok_or_else(|| "Failed to resolve SQL file parent folder".to_string())?.join(&file_name);
        match std::fs::symlink_metadata(&target) {
            Ok(metadata) => {
                if target == file {
                    return Ok(display_path);
                }
                // Keep case-only file renames, but never replace a link,
                // including a dangling link or one pointing to the source.
                if !metadata.file_type().is_file() || std::fs::canonicalize(&target).ok().as_ref() != Some(&file) {
                    return Err("A SQL file with this name already exists".to_string());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("Failed to inspect SQL file target: {error}")),
        }
        std::fs::rename(&file, &target).map_err(|error| format!("Failed to rename SQL file: {error}"))?;
        Ok(display_path)
    })
    .await
    .map_err(|error| format!("Failed to rename SQL file: {error}"))?
}

#[tauri::command]
pub async fn delete_sql_file_in_folder(root_path: String, file_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = managed_file(&root_path, &file_path)?;
        std::fs::remove_file(file).map_err(|error| format!("Failed to delete SQL file: {error}"))
    })
    .await
    .map_err(|error| format!("Failed to delete SQL file: {error}"))?
}

fn rename_file_without_replacing(source: &Path, target: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
        let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let target: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
        // Omit MOVEFILE_REPLACE_EXISTING: the OS rejects a concurrently created
        // destination. Cross-volume copies use the checked fallback below.
        if unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), 0) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let mut path = tempfile::TempPath::try_from_path(source)?;
        // The source belongs to the user; a failed move must never delete it.
        path.disable_cleanup(true);
        path.persist_noclobber(target).map_err(|error| error.error)
    }
}

#[cfg(unix)]
fn release_directory_reservation(target: &Path, reservation: &std::fs::Metadata) {
    use std::os::unix::fs::MetadataExt;

    // A different directory may now have this name. Only clean up the empty
    // placeholder if it still has the identity recorded after mkdir.
    if let Ok(current) = std::fs::symlink_metadata(target) {
        if current.is_dir() && current.dev() == reservation.dev() && current.ino() == reservation.ino() {
            let _ = std::fs::remove_dir(target);
        }
    }
}

#[cfg(unix)]
fn reserve_and_rename_directory(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;

    // mkdir reserves a previously absent name, including against dangling
    // links. POSIX rename can replace the empty reservation, but cannot
    // overwrite a nonempty directory. Never recursively clean up a failure.
    std::fs::DirBuilder::new().mode(0o700).create(target)?;
    let reservation = std::fs::symlink_metadata(target)?;
    if let Err(error) = std::fs::rename(source, target) {
        release_directory_reservation(target, &reservation);
        return Err(error);
    }
    Ok(())
}

fn rename_directory_without_replacing(source: &Path, target: &Path) -> std::io::Result<()> {
    let result = rename_file_without_replacing(source, target);
    // Without native no-replace renames, tempfile falls back to hard_link,
    // which Unix filesystems reject for directories (typically EPERM).
    #[cfg(unix)]
    if let Err(error) = &result {
        if matches!(error.kind(), std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::Unsupported) {
            return reserve_and_rename_directory(source, target);
        }
    }
    result
}

// The scanner can display a directory at MAX_SCAN_DEPTH + 1 as an empty leaf,
// but will never enumerate files inside it. Check the displayed path as well
// as its canonical location, since a folder can be reached through a link.
fn sql_transfer_destination(target_root_path: &str, directory_path: &str) -> Result<(PathBuf, usize), String> {
    let directory = managed_directory(target_root_path, directory_path)?;
    let root = canonical_directory(Path::new(target_root_path), "SQL root folder")?;
    let canonical_depth = directory.strip_prefix(root).map_err(|e| e.to_string())?.components().count();
    let depth = Path::new(directory_path)
        .strip_prefix(target_root_path)
        .map(|relative| relative.components().count().max(canonical_depth))
        .unwrap_or(canonical_depth);
    if depth > MAX_SCAN_DEPTH {
        return Err("The maximum SQL folder depth has been reached".into());
    }
    Ok((directory, depth))
}

fn move_managed_sql_file(
    root_path: &str,
    file_path: &str,
    target_root_path: &str,
    directory_path: &str,
) -> Result<String, String> {
    let file = managed_file(root_path, file_path)?;
    if !std::fs::symlink_metadata(&file).map_err(|e| e.to_string())?.file_type().is_file() {
        return Err("Only files can be managed here".to_string());
    }
    let (directory, _) = sql_transfer_destination(target_root_path, directory_path)?;
    let name = Path::new(file_path).file_name().ok_or("Failed to resolve SQL file name")?;
    let target = directory.join(name);
    let display_path = Path::new(directory_path).join(name).to_string_lossy().into_owned();
    if file == target {
        return Ok(display_path);
    }
    match std::fs::symlink_metadata(&target) {
        Ok(_) => return Err("A SQL file with this name already exists".to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("Failed to inspect SQL file target: {e}")),
    }
    if let Err(error) = rename_file_without_replacing(&file, &target) {
        if error.kind() != std::io::ErrorKind::CrossesDevices {
            return Err(format!("Failed to move SQL file: {error}"));
        }
        let temporary =
            tempfile::NamedTempFile::new_in(&directory).map_err(|e| format!("Failed to move SQL file: {e}"))?;
        std::fs::copy(&file, temporary.path()).map_err(|e| format!("Failed to move SQL file: {e}"))?;
        temporary.persist_noclobber(&target).map_err(|e| format!("Failed to move SQL file: {}", e.error))?;
        if let Err(error) = std::fs::remove_file(&file) {
            let _ = std::fs::remove_file(&target);
            return Err(format!("Failed to move SQL file: {error}"));
        }
    }
    Ok(display_path)
}

// Stage a complete copy next to the destination so that a failed copy never
// leaves a partial destination or overwrites an existing entry. A directory
// transfer covers all its contents, including files hidden by the panel filter.
fn walk_sql_directory(
    source: &Path,
    target: Option<&Path>,
    depth: usize,
    modes: &mut Vec<(PathBuf, std::fs::Permissions)>,
) -> std::io::Result<()> {
    if depth > MAX_SCAN_DEPTH {
        return Err(std::io::Error::other("The maximum SQL folder depth has been reached"));
    }
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let child = target.map(|dir| dir.join(entry.file_name()));
        if kind.is_dir() {
            if let Some(to) = &child {
                std::fs::create_dir(to)?;
            }
            walk_sql_directory(&entry.path(), child.as_deref(), depth + 1, modes)?;
        } else if let Some(to) = child {
            if !kind.is_file() {
                return Err(std::io::Error::other("Cannot copy links or special files in a SQL folder"));
            }
            std::fs::copy(entry.path(), to)?;
        }
    }
    // Collect modes from leaves to root. A cut only checks the depth.
    if cfg!(unix) {
        if let Some(to) = target {
            modes.push((to.to_owned(), source.metadata()?.permissions()));
        }
    }
    Ok(())
}

fn copy_sql_directory(source: &Path, directory: &Path, target: &Path, depth: usize) -> std::io::Result<()> {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    #[cfg(unix)]
    let stage = tempfile::Builder::new().permissions(std::fs::Permissions::from_mode(0o700)).tempdir_in(directory)?;
    #[cfg(not(unix))]
    let stage = tempfile::tempdir_in(directory)?;

    let mut modes = Vec::new();
    walk_sql_directory(source, Some(stage.path()), depth, &mut modes)?;
    // Populate even read-only directories before setting their access bits.
    // Keep the temporary root private until all of its children are ready.
    let publish = || {
        #[cfg(unix)]
        for (path, permissions) in &modes {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(permissions.mode() & 0o777))?;
        }
        rename_directory_without_replacing(stage.path(), target)
    };
    let result = publish();
    #[cfg(unix)]
    if result.is_err() {
        // Restore parent access first so TempDir can remove the whole staging tree.
        for (path, _) in modes.iter().rev() {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
        }
    }
    result?;
    let _ = stage.keep();
    Ok(())
}

fn transfer_sql_entry(
    root_path: &str,
    source_path: &str,
    target_root_path: &str,
    directory_path: &str,
    is_directory: bool,
    cut: bool,
) -> Result<String, String> {
    if !is_directory && cut {
        return move_managed_sql_file(root_path, source_path, target_root_path, directory_path);
    }
    let source = if is_directory {
        managed_child_directory(root_path, source_path)?
    } else {
        let file = managed_file(root_path, source_path)?;
        if !std::fs::symlink_metadata(&file).map_err(|e| e.to_string())?.file_type().is_file() {
            return Err("Only regular files can be copied".into());
        }
        file
    };
    let (directory, directory_depth) = sql_transfer_destination(target_root_path, directory_path)?;
    if is_directory && directory.starts_with(&source) {
        return Err("A folder cannot be pasted into itself or a descendant".into());
    }
    let name = source.file_name().ok_or("Missing SQL entry name")?;
    let target = directory.join(name);
    let display_path = Path::new(directory_path).join(name).to_string_lossy().into_owned();
    if source == target && cut {
        return Ok(display_path);
    }
    match std::fs::symlink_metadata(&target) {
        Ok(_) => return Err("A file or folder with this name already exists".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    if cut {
        // Validate the full subtree before moving the source. Never delete a user folder to emulate a cross-device rename.
        walk_sql_directory(&source, None, directory_depth + 1, &mut Vec::new()).map_err(|e| e.to_string())?;
        rename_directory_without_replacing(&source, &target).map_err(|e| e.to_string())?;
    } else if is_directory {
        copy_sql_directory(&source, &directory, &target, directory_depth + 1).map_err(|e| e.to_string())?;
    } else {
        let stage = tempfile::NamedTempFile::new_in(&directory).map_err(|e| e.to_string())?;
        std::fs::copy(&source, stage.path()).map_err(|e| e.to_string())?;
        stage.persist_noclobber(&target).map_err(|e| e.error.to_string())?;
    }
    Ok(display_path)
}

#[tauri::command]
pub async fn transfer_sql_entry_in_folder(
    root_path: String,
    source_path: String,
    target_root_path: String,
    directory_path: String,
    is_directory: bool,
    cut: bool,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        transfer_sql_entry(&root_path, &source_path, &target_root_path, &directory_path, is_directory, cut)
    })
    .await
    .map_err(|e| format!("Failed to transfer SQL entry: {e}"))?
}

#[tauri::command]
pub async fn move_sql_file_in_folder(
    root_path: String,
    file_path: String,
    target_root_path: String,
    directory_path: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        move_managed_sql_file(&root_path, &file_path, &target_root_path, &directory_path)
    })
    .await
    .map_err(|e| format!("Failed to move SQL file: {e}"))?
}

struct SqlFileWatcher {
    _watcher: std::sync::Mutex<notify::RecommendedWatcher>,
}
impl tauri::Resource for SqlFileWatcher {}

fn create_sql_file_watcher(
    folder_path: &str,
    recursive: bool,
    on_change: impl Fn() + Send + 'static,
) -> Result<notify::RecommendedWatcher, String> {
    use notify::Watcher;
    let folder = canonical_directory(Path::new(folder_path), "SQL root folder")?;
    let root = folder.clone();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if let Ok(event) = event {
            if !event.kind.is_access()
                && (event.need_rescan()
                    || event.paths.is_empty()
                    || event.paths.iter().any(|path| {
                        path.strip_prefix(&root).is_ok_and(|path| {
                            !path.components().any(|part| is_pruned_dir(&part.as_os_str().to_string_lossy()))
                        })
                    }))
            {
                on_change();
            }
        }
    })
    .map_err(|e| format!("Failed to watch SQL folder: {e}"))?;
    fn watch_directory(
        watcher: &mut notify::RecommendedWatcher,
        folder: &Path,
        recursive: bool,
        depth: usize,
    ) -> Result<(), String> {
        watcher
            .watch(folder, notify::RecursiveMode::NonRecursive)
            .map_err(|e| format!("Failed to watch SQL folder: {e}"))?;
        if recursive && depth < MAX_SCAN_DEPTH {
            for entry in std::fs::read_dir(folder).map_err(|e| e.to_string())?.flatten() {
                if entry.file_type().is_ok_and(|kind| kind.is_dir())
                    && !is_pruned_dir(&entry.file_name().to_string_lossy())
                {
                    let _ = watch_directory(watcher, &entry.path(), true, depth + 1);
                }
            }
        }
        Ok(())
    }
    // Match the browser's depth/exclusion rules instead of watching build caches
    // and dependency directories recursively. The UI rebinds when directories change.
    watch_directory(&mut watcher, &folder, recursive, 0)?;
    Ok(watcher)
}

#[tauri::command]
pub async fn watch_sql_file_folder(
    webview: tauri::Webview,
    folder_path: String,
    recursive: bool,
    on_change: tauri::ipc::Channel<()>,
) -> Result<tauri::ResourceId, String> {
    use tauri::Manager;
    let watcher = tauri::async_runtime::spawn_blocking(move || {
        create_sql_file_watcher(&folder_path, recursive, move || {
            let _ = on_change.send(());
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    let resource_id = webview.resources_table().add(SqlFileWatcher { _watcher: std::sync::Mutex::new(watcher) });
    Ok(resource_id)
}

#[tauri::command]
pub async fn create_sql_folder_in_folder(
    root_path: String,
    directory_path: String,
    folder_name: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let folder_name = validate_directory_name(&folder_name)?.to_owned();
        let directory = managed_directory(&root_path, &directory_path)?;
        let root = canonical_directory(Path::new(&root_path), "SQL root folder")?;
        if directory.strip_prefix(&root).map_err(|error| error.to_string())?.components().count() >= MAX_SCAN_DEPTH {
            return Err("The maximum SQL folder depth has been reached".to_string());
        }
        let path = directory.join(&folder_name);
        std::fs::create_dir(&path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "A file or folder with this name already exists".to_string()
            } else {
                format!("Failed to create SQL folder: {error}")
            }
        })?;
        Ok(Path::new(&directory_path).join(folder_name).to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| format!("Failed to create SQL folder: {error}"))?
}

#[tauri::command]
pub async fn rename_sql_folder_in_folder(
    root_path: String,
    folder_path: String,
    folder_name: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let folder_name = validate_directory_name(&folder_name)?.to_owned();
        let folder = managed_child_directory(&root_path, &folder_path)?;
        let parent = folder.parent().ok_or_else(|| "Failed to resolve SQL folder parent".to_string())?;
        let target = parent.join(&folder_name);
        // symlink_metadata also detects dangling links; never overwrite those.
        match std::fs::symlink_metadata(&target) {
            Ok(metadata) => {
                if target == folder {
                    return Ok(folder_path);
                }
                // Permit case-only renames on case-insensitive filesystems,
                // but never replace another directory or a symlink.
                if !metadata.file_type().is_dir() || std::fs::canonicalize(&target).ok().as_ref() != Some(&folder) {
                    return Err("A file or folder with this name already exists".to_string());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("Failed to inspect SQL folder target: {error}")),
        }
        std::fs::rename(&folder, &target).map_err(|error| format!("Failed to rename SQL folder: {error}"))?;
        let parent_display = Path::new(&folder_path).parent().map(Path::to_path_buf).unwrap_or_default();
        Ok(parent_display.join(folder_name).to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| format!("Failed to rename SQL folder: {error}"))?
}

#[tauri::command]
pub async fn delete_sql_folder_in_folder(root_path: String, folder_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let folder = managed_child_directory(&root_path, &folder_path)?;
        std::fs::remove_dir_all(&folder).map_err(|error| format!("Failed to delete SQL folder: {error}"))
    })
    .await
    .map_err(|error| format!("Failed to delete SQL folder: {error}"))?
}

#[cfg(test)]
mod transfer_tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn directory_copy_preserves_root_and_nested_modes_after_copying_the_contents() {
        use std::os::unix::fs::PermissionsExt;

        let from = tempfile::tempdir().unwrap();
        let to = tempfile::tempdir().unwrap();
        let root = from.path().to_str().unwrap();
        let destination = to.path().to_str().unwrap();
        for root_mode in [0o755, 0o710, 0o555] {
            let name = format!("scripts-{root_mode:o}");
            let source = from.path().join(&name);
            let target = to.path().join(&name);
            let directories = [("private/empty", 0o750), ("private", 0o700), ("locked", 0o500), ("", root_mode)];
            std::fs::create_dir_all(source.join("private/empty")).unwrap();
            std::fs::create_dir(source.join("locked")).unwrap();
            std::fs::write(source.join("locked/query.sql"), "SELECT 1").unwrap();
            for (subdir, mode) in directories {
                std::fs::set_permissions(source.join(subdir), std::fs::Permissions::from_mode(mode)).unwrap();
            }
            transfer_sql_entry(root, source.to_str().unwrap(), destination, destination, true, false).unwrap();
            for dir in [&source, &target] {
                assert_eq!(std::fs::read_to_string(dir.join("locked/query.sql")).unwrap(), "SELECT 1");
                for (subdir, mode) in directories {
                    let path = dir.join(subdir);
                    assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, mode, "{path:?}");
                    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
                }
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn conflicting_copy_removes_read_only_staging_directories() {
        use std::os::unix::fs::PermissionsExt;

        let from = tempfile::tempdir().unwrap();
        let to = tempfile::tempdir().unwrap();
        let locked = from.path().join("locked");
        let existing = to.path().join("existing");
        std::fs::create_dir(&locked).unwrap();
        std::fs::write(locked.join("query.sql"), "SELECT 1").unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o500)).unwrap();
        std::fs::write(&existing, "keep").unwrap();
        assert!(copy_sql_directory(from.path(), to.path(), &existing, 1).is_err());
        assert_eq!(std::fs::read_to_string(existing).unwrap(), "keep");
        assert_eq!(std::fs::read_dir(to.path()).unwrap().count(), 1);
        assert_eq!(locked.metadata().unwrap().permissions().mode() & 0o777, 0o500);
        std::fs::set_permissions(locked, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[test]
    fn copies_and_cuts_across_roots_without_clobbering() {
        let from = tempfile::tempdir().unwrap();
        let to = tempfile::tempdir().unwrap();
        let root = from.path().to_str().unwrap();
        let destination = to.path().to_str().unwrap();
        let dir = from.path().join("scripts");
        let file = dir.join("one.sql");
        std::fs::create_dir_all(dir.join("sub/empty")).unwrap();
        std::fs::write(&file, [0xff, 0x00]).unwrap();
        std::fs::write(dir.join("sub/readme.txt"), "notes").unwrap();
        for source in [&file, &dir] {
            let path = source.to_str().unwrap();
            let target = to.path().join(source.file_name().unwrap());
            let transfer = |cut| transfer_sql_entry(root, path, destination, destination, source == &dir, cut);
            assert_eq!(transfer(false).unwrap(), target.to_str().unwrap());
            assert!(source.exists());
            assert!(transfer(false).is_err());
            assert!(transfer(true).is_err());
            assert!(source.exists());
            if source == &dir {
                assert!(target.join("sub/empty").is_dir());
                assert_eq!(std::fs::read_to_string(target.join("sub/readme.txt")).unwrap(), "notes");
                std::fs::remove_dir_all(&target).unwrap();
            } else {
                assert_eq!(std::fs::read(&target).unwrap(), [0xff, 0x00]);
                std::fs::remove_file(&target).unwrap();
            }
            transfer(true).unwrap();
            assert!(!source.exists());
            assert!(target.exists());
        }
    }

    #[test]
    fn rejects_recursive_pastes_root_moves_and_unmanaged_destinations() {
        let from = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = from.path().to_str().unwrap();
        let other = outside.path().to_str().unwrap();
        let parent = from.path().join("scripts");
        let child = parent.join("child");
        std::fs::create_dir_all(&child).unwrap();
        let path = parent.to_str().unwrap();
        for cut in [false, true] {
            for (src, dst) in [(root, other), (path, path), (path, child.to_str().unwrap()), (path, other)] {
                assert!(transfer_sql_entry(root, src, root, dst, true, cut).is_err());
            }
            assert!(transfer_sql_entry(root, root, other, other, true, cut).is_err());
        }
        assert!(child.exists());
    }

    #[test]
    fn file_pastes_stop_at_the_last_scanned_directory() {
        let from = tempfile::tempdir().unwrap();
        let to = tempfile::tempdir().unwrap();
        let root = from.path().to_str().unwrap();
        let target_root = to.path().to_str().unwrap();
        let mut visible = to.path().to_owned();
        for _ in 0..MAX_SCAN_DEPTH {
            visible.push("d");
        }
        let hidden = visible.join("overflow");
        std::fs::create_dir_all(&hidden).unwrap();
        for cut in [false, true] {
            let name = if cut { "move.sql" } else { "copy.sql" };
            let file = from.path().join(name);
            std::fs::write(&file, "SELECT 1").unwrap();
            let paste = |dest: &Path| {
                transfer_sql_entry(root, file.to_str().unwrap(), target_root, dest.to_str().unwrap(), false, cut)
            };
            assert!(paste(&hidden).is_err());
            assert!(!hidden.join(name).exists());
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "SELECT 1");
            paste(&visible).unwrap();
            assert_eq!(std::fs::read_to_string(visible.join(name)).unwrap(), "SELECT 1");
            assert_eq!(file.exists(), !cut);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_shallow_link_target_does_not_bypass_the_display_depth_limit() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_str().unwrap();
        let source = tmp.path().join("one.sql");
        std::fs::write(&source, "SELECT 1").unwrap();
        let shallow = tmp.path().join("shallow");
        std::fs::create_dir(&shallow).unwrap();
        let mut deep = tmp.path().to_owned();
        for _ in 0..MAX_SCAN_DEPTH {
            deep.push("d");
        }
        std::fs::create_dir_all(&deep).unwrap();
        let alias = deep.join("alias");
        std::os::unix::fs::symlink(&shallow, &alias).unwrap();
        assert!(move_managed_sql_file(root, source.to_str().unwrap(), root, alias.to_str().unwrap()).is_err());
        assert!(source.exists());
        assert!(!shallow.join("one.sql").exists());
    }

    #[test]
    fn rejects_transfers_that_would_hide_a_subfolder_beyond_the_scan_limit() {
        let from = tempfile::tempdir().unwrap();
        let root = from.path().to_str().unwrap();
        let folder = from.path().join("scripts");
        std::fs::create_dir_all(folder.join("nested")).unwrap();
        let mut destination = from.path().to_owned();
        for _ in 1..MAX_SCAN_DEPTH {
            destination.push("dir");
        }
        std::fs::create_dir_all(&destination).unwrap();
        for cut in [false, true] {
            assert!(transfer_sql_entry(root, folder.to_str().unwrap(), root, destination.to_str().unwrap(), true, cut)
                .is_err());
            assert!(folder.join("nested").exists());
            assert!(!destination.join("scripts").exists());

            // One level shallower puts the last subfolder exactly at the scan limit.
            let visible = destination.parent().unwrap();
            transfer_sql_entry(root, folder.to_str().unwrap(), root, visible.to_str().unwrap(), true, cut).unwrap();
            assert!(visible.join("scripts/nested").is_dir());
            assert_eq!(folder.exists(), !cut);
            std::fs::remove_dir_all(visible.join("scripts")).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn rollback_leaves_a_replaced_or_populated_directory_intact() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("target");
        std::fs::create_dir(&target).unwrap();
        let reservation = std::fs::symlink_metadata(&target).unwrap();
        std::fs::write(target.join("keep.sql"), "SELECT 2").unwrap();
        release_directory_reservation(&target, &reservation);
        assert_eq!(std::fs::read_to_string(target.join("keep.sql")).unwrap(), "SELECT 2");

        std::fs::rename(&target, root.path().join("moved")).unwrap();
        std::fs::create_dir(&target).unwrap();
        release_directory_reservation(&target, &reservation);
        assert!(target.is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn directory_rename_fallback_reserves_names_and_rolls_back_only_its_empty_reservation() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        let target = root.path().join("target");
        std::fs::create_dir(&source).unwrap();
        std::fs::write(source.join("one.sql"), "SELECT 1").unwrap();

        std::fs::create_dir(&target).unwrap();
        assert_eq!(
            reserve_and_rename_directory(&source, &target).unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert!(std::fs::read_dir(&target).unwrap().next().is_none());
        std::fs::remove_dir(&target).unwrap();
        std::fs::write(&target, "existing").unwrap();
        assert!(reserve_and_rename_directory(&source, &target).is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "existing");
        std::fs::remove_file(&target).unwrap();
        std::os::unix::fs::symlink(root.path().join("missing"), &target).unwrap();
        assert!(reserve_and_rename_directory(&source, &target).is_err());
        assert!(target.is_symlink());
        std::fs::remove_file(&target).unwrap();

        assert!(reserve_and_rename_directory(&root.path().join("missing"), &target).is_err());
        assert!(!target.exists());
        reserve_and_rename_directory(&source, &target).unwrap();
        assert!(!source.exists());
        assert_eq!(std::fs::read_to_string(target.join("one.sql")).unwrap(), "SELECT 1");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_aborts_the_copy_without_leaving_partial_entries() {
        let from = tempfile::tempdir().unwrap();
        let to = tempfile::tempdir().unwrap();
        let root = from.path().to_str().unwrap();
        let destination = to.path().to_str().unwrap();
        let dir = from.path().join("scripts");
        std::fs::create_dir(&dir).unwrap();
        std::os::unix::fs::symlink(from.path(), dir.join("loop")).unwrap();
        assert!(transfer_sql_entry(root, dir.to_str().unwrap(), destination, destination, true, false).is_err());
        assert_eq!(std::fs::read_dir(to.path()).unwrap().count(), 0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moves_files_between_opened_folders_without_changing_contents() {
        let base = tempfile::tempdir().unwrap();
        let source_root = base.path().join("source");
        let target_root = base.path().join("target");
        std::fs::create_dir_all(&source_root).unwrap();
        std::fs::create_dir_all(&target_root).unwrap();
        let source = source_root.join("example.sql");
        std::fs::write(&source, b"SELECT 'unchanged';\r\n").unwrap();
        let moved = move_managed_sql_file(
            source_root.to_str().unwrap(),
            source.to_str().unwrap(),
            target_root.to_str().unwrap(),
            target_root.to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(Path::new(&moved), target_root.join("example.sql"));
        assert!(!source.exists());
        assert_eq!(std::fs::read(moved).unwrap(), b"SELECT 'unchanged';\r\n");
    }

    #[test]
    fn moving_a_file_never_overwrites_an_existing_destination() {
        let base = tempfile::tempdir().unwrap();
        let target = base.path().join("target");
        std::fs::create_dir(&target).unwrap();
        let source = base.path().join("example.sql");
        std::fs::write(&source, "source").unwrap();
        std::fs::write(target.join("example.sql"), "destination").unwrap();
        assert!(move_managed_sql_file(
            base.path().to_str().unwrap(),
            source.to_str().unwrap(),
            base.path().to_str().unwrap(),
            target.to_str().unwrap()
        )
        .is_err());
        assert_eq!(std::fs::read_to_string(&source).unwrap(), "source");
        assert_eq!(std::fs::read_to_string(target.join("example.sql")).unwrap(), "destination");
    }

    #[cfg(windows)]
    #[test]
    fn moves_between_workspace_and_system_temporary_folders() {
        // These roots can live on different drives on Windows (for example D: and C:).
        let source_root = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
        let target_root = tempfile::tempdir().unwrap();
        let source = source_root.path().join("example.sql");
        let content = b"\xef\xbb\xbfSELECT 1;\r\n";
        std::fs::write(&source, content).unwrap();
        let moved = move_managed_sql_file(
            source_root.path().to_str().unwrap(),
            source.to_str().unwrap(),
            target_root.path().to_str().unwrap(),
            target_root.path().to_str().unwrap(),
        )
        .unwrap();
        assert!(!source.exists());
        assert_eq!(std::fs::read(moved).unwrap(), content);
    }

    #[test]
    fn moving_a_file_rejects_source_and_destination_outside_their_roots() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("opened");
        std::fs::create_dir(&root).unwrap();
        let source = root.join("example.sql");
        std::fs::write(&source, "source").unwrap();
        let outside = base.path().join("outside.sql");
        std::fs::write(&outside, "outside").unwrap();
        assert!(move_managed_sql_file(
            root.to_str().unwrap(),
            outside.to_str().unwrap(),
            root.to_str().unwrap(),
            root.to_str().unwrap()
        )
        .is_err());
        assert!(move_managed_sql_file(
            root.to_str().unwrap(),
            source.to_str().unwrap(),
            root.to_str().unwrap(),
            base.path().to_str().unwrap()
        )
        .is_err());
        assert!(source.exists());
        assert!(outside.exists());
    }

    #[test]
    fn native_sql_folder_watcher_reports_file_changes() {
        let root = tempfile::tempdir().unwrap();
        let nested = root.path().join("nested");
        std::fs::create_dir(&nested).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let _watcher = create_sql_file_watcher(root.path().to_str().unwrap(), true, move || {
            let _ = tx.send(());
        })
        .unwrap();
        std::fs::write(nested.join("example.sql"), "SELECT 1;").unwrap();
        rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
    }

    #[test]
    fn sql_folder_watcher_does_not_watch_excluded_directories() {
        let root = tempfile::tempdir().unwrap();
        let excluded = root.path().join("node_modules");
        std::fs::create_dir(&excluded).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let _watcher = create_sql_file_watcher(root.path().to_str().unwrap(), true, move || {
            let _ = tx.send(());
        })
        .unwrap();
        std::fs::write(excluded.join("ignored.sql"), "SELECT 1;").unwrap();
        assert!(rx.recv_timeout(std::time::Duration::from_millis(150)).is_err());
        std::fs::write(root.path().join("visible.sql"), "SELECT 2;").unwrap();
        rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn file_link_mutations_preserve_the_link_targets() {
        use std::os::unix::fs::symlink;

        let base = std::env::temp_dir().join(format!("dbx-sql-file-links-{}", uuid::Uuid::new_v4()));
        let root = base.join("root");
        std::fs::create_dir_all(&root).unwrap();
        let root_string = root.to_string_lossy().into_owned();
        for (label, target, link_target) in [
            ("inside-relative", root.join("target.sql"), PathBuf::from("target.sql")),
            ("outside-relative", base.join("target.sql"), PathBuf::from("../target.sql")),
            ("inside-absolute", root.join("target.sql"), root.join("target.sql")),
            ("outside-absolute", base.join("target.sql"), base.join("target.sql")),
        ] {
            std::fs::write(&target, "SELECT 1;").unwrap();
            let link = root.join(format!("{label}-link.sql"));
            symlink(&link_target, &link).unwrap();

            let renamed = rename_sql_file_in_folder(
                root_string.clone(),
                link.to_string_lossy().into_owned(),
                format!("{label}-renamed.sql"),
            )
            .await
            .unwrap();
            assert!(std::fs::symlink_metadata(&renamed).unwrap().file_type().is_symlink());
            assert_eq!(std::fs::read_link(&renamed).unwrap(), link_target);
            assert!(std::fs::symlink_metadata(&link).is_err());
            assert_eq!(std::fs::read_to_string(&target).unwrap(), "SELECT 1;");

            delete_sql_file_in_folder(root_string.clone(), renamed.clone()).await.unwrap();
            assert!(std::fs::symlink_metadata(&renamed).is_err());
            assert_eq!(std::fs::read_to_string(&target).unwrap(), "SELECT 1;");
        }
        std::fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn file_renames_do_not_replace_symbolic_links() {
        use std::os::unix::fs::symlink;

        let root = std::env::temp_dir().join(format!("dbx-sql-file-link-target-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let source = root.join("source.sql");
        std::fs::write(&source, "SELECT 1;").unwrap();
        for (name, target) in [("dangling.sql", "missing.sql"), ("alias.sql", "source.sql")] {
            let link = root.join(name);
            symlink(target, &link).unwrap();
            let result = rename_sql_file_in_folder(
                root.to_string_lossy().into_owned(),
                source.to_string_lossy().into_owned(),
                name.to_string(),
            )
            .await;
            assert!(result.is_err());
            assert_eq!(std::fs::read_link(&link).unwrap(), Path::new(target));
            assert_eq!(std::fs::read_to_string(&source).unwrap(), "SELECT 1;");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn linked_directories_keep_file_management_within_the_root() {
        use std::os::unix::fs::symlink;

        let base = std::env::temp_dir().join(format!("dbx-sql-folder-link-manage-{}", uuid::Uuid::new_v4()));
        let root = base.join("root");
        let outside = base.join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("target.sql"), "SELECT 1;").unwrap();
        let link = root.join("linked");
        symlink(&outside, &link).unwrap();
        let root_string = root.to_string_lossy().into_owned();
        let link_string = link.to_string_lossy().into_owned();
        let file_string = link.join("target.sql").to_string_lossy().into_owned();

        assert!(create_sql_file_in_folder(root_string.clone(), link_string.clone(), "new.sql".into()).await.is_err());
        assert!(rename_sql_file_in_folder(root_string.clone(), file_string.clone(), "renamed.sql".into())
            .await
            .is_err());
        assert!(delete_sql_file_in_folder(root_string.clone(), file_string).await.is_err());
        assert!(rename_sql_folder_in_folder(root_string.clone(), link_string.clone(), "renamed".into()).await.is_err());
        assert!(delete_sql_folder_in_folder(root_string, link_string).await.is_err());
        assert_eq!(std::fs::read_to_string(outside.join("target.sql")).unwrap(), "SELECT 1;");
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 1);
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn content_search_groups_matching_lines_and_uses_utf16_editor_columns() {
        let mut remaining = MAX_SEARCH_MATCHES;
        let result = search_sql_text(
            "query.sql".into(),
            "-- context\r\n😀İ needle needle\r\nSELECT 1",
            "needle",
            &mut remaining,
        );
        assert_eq!(result.total_matches, 1);
        assert_eq!(result.matches.len(), 1);
        assert_eq!(result.matches[0].line_number, 2);
        assert_eq!(result.matches[0].column, 5);
        assert_eq!(result.matches[0].segments.iter().filter(|segment| segment.matched).count(), 2);
        assert_eq!(result.matches[0].context_before.as_ref().unwrap().line_number, 1);
        assert_eq!(result.matches[0].context_after.as_ref().unwrap().line_number, 3);

        let expanded_case = search_sql_text("query.sql".into(), "İ needle", "needle", &mut remaining);
        assert_eq!(expanded_case.matches[0].column, 3);
    }

    #[test]
    fn content_search_limits_previews_without_losing_counts_or_later_files() {
        let text = vec!["SELECT needle"; 150].join("\n");
        let mut remaining = MAX_SEARCH_FILE_MATCHES + 1;
        let first = search_sql_text("first.sql".into(), &text, "needle", &mut remaining);
        assert_eq!(first.total_matches, 150);
        assert_eq!(first.matches.len(), MAX_SEARCH_FILE_MATCHES);
        let second = search_sql_text("second.sql".into(), &text, "needle", &mut remaining);
        assert_eq!(second.total_matches, 150);
        assert_eq!(second.matches.len(), 1);
        let third = search_sql_text("third.sql".into(), &text, "needle", &mut remaining);
        assert_eq!(third.total_matches, 150);
        assert!(third.matches.is_empty());
    }

    #[test]
    fn content_search_centers_long_snippets_around_the_original_match() {
        let text = format!("{}needle trailing", "长".repeat(250));
        let mut remaining = MAX_SEARCH_MATCHES;
        let result = search_sql_text("query.sql".into(), &text, "needle", &mut remaining);
        let snippet = &result.matches[0];
        assert_eq!(snippet.column, 251);
        assert!(snippet.line_text.starts_with("..."));
        assert!(snippet.line_text.chars().count() <= MAX_SEARCH_LINE_CHARS + 6);
        assert_eq!(
            snippet
                .segments
                .iter()
                .filter(|segment| segment.matched)
                .map(|segment| segment.text.as_str())
                .collect::<Vec<_>>(),
            vec!["needle"]
        );
    }

    #[tokio::test]
    async fn content_search_preserves_tree_filters_decoding_and_skipped_reasons() {
        let root = std::env::temp_dir().join(format!("dbx-sql-content-search-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::fs::write(root.join(".gitignore"), "*.sql").unwrap();
        std::fs::write(root.join("README"), "请求方式").unwrap();
        std::fs::write(root.join(".hidden.sql"), "请求方式").unwrap();
        std::fs::write(root.join("ignored.txt"), "请求方式").unwrap();
        std::fs::write(root.join("node_modules/excluded.sql"), "请求方式").unwrap();
        let mut utf16 = vec![0xff, 0xfe];
        for unit in "请求方式".encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        std::fs::write(root.join("utf16.sql"), &utf16).unwrap();
        std::fs::write(root.join("gbk.sql"), [0xc7, 0xeb, 0xc7, 0xf3, 0xb7, 0xbd, 0xca, 0xbd]).unwrap();
        std::fs::File::create(root.join("large.sql")).unwrap().set_len(MAX_SEARCH_FILE_BYTES + 1).unwrap();
        let root_string = root.to_string_lossy().into_owned();
        let result = search_sql_file_contents(
            vec![root_string.clone(), root_string.clone()],
            Some(r"(?i)(\.sql$|^README$)".into()),
            "请求方式".into(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(result.files.len(), 4);
        assert!(result.files.iter().all(|file| file.total_matches == 1 && file.content_hash.is_none()));
        assert_eq!(result.skipped_files.len(), 1);
        assert_eq!(result.skipped_files[0].reason, "tooLarge");
        assert!(!result.truncated);

        let versioned = search_sql_file_contents(vec![root_string], None, "请求方式".into(), Some(true)).await.unwrap();
        let utf16_hit = versioned.files.iter().find(|file| file.path.ends_with("utf16.sql")).unwrap();
        assert_eq!(utf16_hit.content_hash.as_ref(), Some(&content_hash(&utf16)));
        std::fs::remove_dir_all(root).unwrap();
    }

    fn collect_file_names(entries: &[SqlFileEntry], names: &mut Vec<String>) {
        for entry in entries {
            if entry.is_dir {
                collect_file_names(&entry.children, names);
            } else {
                names.push(entry.name.clone());
            }
        }
    }

    fn collect_file_mtimes(entries: &[SqlFileEntry], mtimes: &mut Vec<u64>) {
        for entry in entries {
            if entry.is_dir {
                collect_file_mtimes(&entry.children, mtimes);
            } else {
                mtimes.push(entry.modified_at);
            }
        }
    }

    #[test]
    fn scan_sql_files_skips_pruned_metadata_directories() {
        let root = std::env::temp_dir().join(format!("dbx-sql-folder-scan-{}", uuid::Uuid::new_v4()));
        let idea = root.join(".idea");
        let nested = root.join("queries");
        std::fs::create_dir_all(&idea).unwrap();
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(root.join("root.sql"), "SELECT 1;").unwrap();
        std::fs::write(nested.join("nested.SQL"), "SELECT 2;").unwrap();
        std::fs::write(nested.join("notes.txt"), "ignored").unwrap();
        std::fs::write(idea.join("workspace.sql"), "SELECT 3;").unwrap();
        // Per-engine script suffixes are part of the default whitelist (#14204).
        std::fs::write(root.join("add_salary.prc"), "CREATE PROCEDURE ...").unwrap();
        std::fs::write(root.join("audit_trg.trg"), "CREATE TRIGGER ...").unwrap();
        std::fs::write(root.join("pkg_body.pkb"), "CREATE OR REPLACE PACKAGE BODY ...").unwrap();
        std::fs::write(root.join("schema_dump.psql"), "SELECT 4;").unwrap();

        let mut visited = HashSet::new();
        let filter = compile_file_filter(DEFAULT_FILE_FILTER).unwrap();
        let entries = scan_sql_files(&root, 0, &mut visited, &filter);
        let mut names = Vec::new();
        collect_file_names(&entries, &mut names);
        names.sort();
        let mut mtimes = Vec::new();
        collect_file_mtimes(&entries, &mut mtimes);
        assert!(mtimes.iter().all(|modified_at| *modified_at > 0));

        assert_eq!(
            names,
            vec!["add_salary.prc", "audit_trg.trg", "nested.SQL", "pkg_body.pkb", "root.sql", "schema_dump.psql"]
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn scan_sql_files_accepts_user_regular_expressions() {
        let root = std::env::temp_dir().join(format!("dbx-file-folder-scan-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("query.sql"), "SELECT 1;").unwrap();
        std::fs::write(root.join("script.sh"), "echo hello").unwrap();
        std::fs::write(root.join("tool.py"), "print('hello')").unwrap();

        let mut visited = HashSet::new();
        let filter = compile_file_filter(r"\.(sql|sh|py)$").unwrap();
        let entries = scan_sql_files(&root, 0, &mut visited, &filter);
        let mut names = Vec::new();
        collect_file_names(&entries, &mut names);
        names.sort();

        assert_eq!(names, vec!["query.sql", "script.sh", "tool.py"]);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    fn relative_file_paths(root: &Path, entries: &[SqlFileEntry]) -> Vec<String> {
        fn collect(root: &Path, entries: &[SqlFileEntry], paths: &mut Vec<String>) {
            for entry in entries {
                if entry.is_dir {
                    collect(root, &entry.children, paths);
                } else {
                    paths.push(Path::new(&entry.path).strip_prefix(root).unwrap().to_string_lossy().into_owned());
                }
            }
        }
        let mut paths = Vec::new();
        collect(root, entries, &mut paths);
        paths.sort();
        paths
    }

    #[cfg(unix)]
    #[test]
    fn scan_sql_files_follows_link_targets_without_losing_directory_aliases() {
        use std::os::unix::fs::symlink;

        let workspace = std::env::temp_dir().join(format!("dbx-sql-links-{}", uuid::Uuid::new_v4()));
        let root = workspace.join("root");
        let shared = workspace.join("shared");
        std::fs::create_dir_all(root.join("inside")).unwrap();
        std::fs::create_dir_all(&shared).unwrap();
        std::fs::write(root.join("normal.sql"), "SELECT 1;").unwrap();
        std::fs::write(root.join("inside/internal.sql"), "SELECT 2;").unwrap();
        std::fs::write(shared.join("linked.sql"), "SELECT 3;").unwrap();
        symlink("../shared", root.join("relative-folder")).unwrap();
        symlink(&shared, root.join("absolute-folder")).unwrap();
        symlink("../shared/linked.sql", root.join("relative-file.sql")).unwrap();
        symlink(shared.join("linked.sql"), root.join("absolute-file.sql")).unwrap();
        symlink("inside", root.join("internal-folder")).unwrap();
        symlink("inside/internal.sql", root.join("internal-file.sql")).unwrap();

        let filter = compile_file_filter(DEFAULT_FILE_FILTER).unwrap();
        let entries = scan_sql_files_with_directories(&root, 0, &mut HashSet::new(), &filter, true);

        assert_eq!(
            relative_file_paths(&root, &entries),
            vec![
                "absolute-file.sql",
                "absolute-folder/linked.sql",
                "inside/internal.sql",
                "internal-file.sql",
                "internal-folder/internal.sql",
                "normal.sql",
                "relative-file.sql",
                "relative-folder/linked.sql",
            ]
        );
        std::fs::remove_dir_all(workspace).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn scan_sql_files_stops_link_cycles_and_skips_broken_and_pruned_links() {
        use std::os::unix::fs::symlink;

        let workspace = std::env::temp_dir().join(format!("dbx-sql-link-cycles-{}", uuid::Uuid::new_v4()));
        let root = workspace.join("root");
        let shared = workspace.join("shared");
        std::fs::create_dir_all(root.join("nested")).unwrap();
        std::fs::create_dir_all(&shared).unwrap();
        std::fs::write(root.join("normal.sql"), "SELECT 1;").unwrap();
        std::fs::write(root.join("nested/child.sql"), "SELECT 2;").unwrap();
        std::fs::write(shared.join("excluded.sql"), "SELECT 3;").unwrap();
        symlink(".", root.join("self")).unwrap();
        symlink("..", root.join("nested/parent")).unwrap();
        symlink("missing.sql", root.join("broken.sql")).unwrap();
        symlink("missing-folder", root.join("broken-folder")).unwrap();
        symlink(&shared, root.join("node_modules")).unwrap();

        let filter = compile_file_filter(DEFAULT_FILE_FILTER).unwrap();
        let entries = scan_sql_files_with_directories(&root, 0, &mut HashSet::new(), &filter, true);

        assert_eq!(relative_file_paths(&root, &entries), vec!["nested/child.sql", "normal.sql"]);
        assert!(!entries
            .iter()
            .any(|entry| matches!(entry.name.as_str(), "broken.sql" | "broken-folder" | "node_modules")));
        std::fs::remove_dir_all(workspace).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn content_search_follows_links_and_keeps_tree_display_paths() {
        use std::os::unix::fs::symlink;

        let workspace = std::env::temp_dir().join(format!("dbx-sql-link-search-{}", uuid::Uuid::new_v4()));
        let root = workspace.join("root");
        let shared = workspace.join("shared");
        std::fs::create_dir_all(root.join("inside")).unwrap();
        std::fs::create_dir_all(&shared).unwrap();
        std::fs::write(root.join("normal.sql"), "SELECT needle;").unwrap();
        std::fs::write(root.join("inside/internal.sql"), "SELECT needle;").unwrap();
        std::fs::write(shared.join("linked.sql"), "SELECT needle;").unwrap();
        symlink("../shared", root.join("relative-folder")).unwrap();
        symlink(&shared, root.join("absolute-folder")).unwrap();
        symlink("../shared/linked.sql", root.join("relative-file.sql")).unwrap();
        symlink(shared.join("linked.sql"), root.join("absolute-file.sql")).unwrap();
        symlink("inside", root.join("internal-folder")).unwrap();
        symlink("normal.sql", root.join("internal-file.sql")).unwrap();

        let result = search_sql_file_contents(vec![root.to_string_lossy().into_owned()], None, "needle".into(), None)
            .await
            .unwrap();
        let mut paths = result
            .files
            .iter()
            .map(|file| Path::new(&file.path).strip_prefix(&root).unwrap().to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        paths.sort();
        assert_eq!(
            paths,
            vec![
                "absolute-file.sql",
                "absolute-folder/linked.sql",
                "inside/internal.sql",
                "internal-file.sql",
                "internal-folder/internal.sql",
                "normal.sql",
                "relative-file.sql",
                "relative-folder/linked.sql",
            ]
        );
        assert!(result.files.iter().all(|file| file.total_matches == 1));
        assert!(result.skipped_files.is_empty());
        std::fs::remove_dir_all(workspace).unwrap();
    }

    #[test]
    fn compile_file_filter_accepts_glob_patterns() {
        let filter = compile_file_filter("*.sh").unwrap();

        assert!(filter.is_match("script.sh"));
        assert!(filter.is_match("SCRIPT.SH"));
        assert!(!filter.is_match("script.py"));
    }

    #[test]
    fn compile_file_filter_keeps_dot_prefixed_wildcards_as_regex() {
        // `.*sql` is a regex ("anything ending in sql"), not a glob that would
        // match only literal dots before "sql".
        let filter = compile_file_filter(".*sql").unwrap();

        assert!(filter.is_match("notes.sql"));
        assert!(filter.is_match("mysql-dump.txt"));
        assert!(!filter.is_match("readme.txt"));
    }

    #[test]
    fn compile_file_filter_accepts_question_mark_globs() {
        let filter = compile_file_filter("file?.sql").unwrap();

        assert!(filter.is_match("file1.sql"));
        assert!(!filter.is_match("file12.sql"));
    }

    #[test]
    fn validates_single_sql_file_names() {
        assert_eq!(validate_sql_file_name("query.sql").unwrap(), "query.sql");
        assert!(validate_sql_file_name("query.txt").is_err());
        assert!(validate_sql_file_name("nested/query.sql").is_err());
        assert!(validate_sql_file_name("nested\\query.sql").is_err());
        assert_eq!(validate_file_name("script.py").unwrap(), "script.py");
        assert_eq!(renamed_sql_file_display_path("draft.sql", "report.sql").unwrap(), "report.sql");
    }

    #[tokio::test]
    async fn renames_and_deletes_filtered_text_files_within_the_opened_root() {
        let root = std::env::temp_dir().join(format!("dbx-text-file-manage-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let source = root.join("script.sh");
        std::fs::write(&source, "echo hello").unwrap();

        let renamed = rename_sql_file_in_folder(
            root.to_string_lossy().into_owned(),
            source.to_string_lossy().into_owned(),
            "script.py".to_string(),
        )
        .await
        .unwrap();
        assert!(Path::new(&renamed).is_file());

        delete_sql_file_in_folder(root.to_string_lossy().into_owned(), renamed.clone()).await.unwrap();
        assert!(!Path::new(&renamed).exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn manages_sql_files_within_the_opened_root() {
        let root = std::env::temp_dir().join(format!("dbx-sql-file-manage-{}", uuid::Uuid::new_v4()));
        let nested = root.join("queries");
        std::fs::create_dir_all(&nested).unwrap();

        let created = create_sql_file_in_folder(
            root.to_string_lossy().into_owned(),
            nested.to_string_lossy().into_owned(),
            "draft.sql".to_string(),
        )
        .await
        .unwrap();
        assert!(Path::new(&created).is_file());

        let renamed = rename_sql_file_in_folder(root.to_string_lossy().into_owned(), created, "report.sql".to_string())
            .await
            .unwrap();
        assert!(Path::new(&renamed).is_file());

        delete_sql_file_in_folder(root.to_string_lossy().into_owned(), renamed.clone()).await.unwrap();
        assert!(!Path::new(&renamed).exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn keeps_the_file_tree_path_representation_for_managed_files() {
        let root = std::env::temp_dir().join(format!("dbx-sql-file-path-{}", uuid::Uuid::new_v4()));
        let nested = root.join("queries");
        let displayed_root = root.join(".");
        let displayed_directory = nested.join(".");
        std::fs::create_dir_all(&nested).unwrap();

        let created = create_sql_file_in_folder(
            displayed_root.to_string_lossy().into_owned(),
            displayed_directory.to_string_lossy().into_owned(),
            "draft.sql".to_string(),
        )
        .await
        .unwrap();
        assert_eq!(created, displayed_directory.join("draft.sql").to_string_lossy());

        let renamed =
            rename_sql_file_in_folder(displayed_root.to_string_lossy().into_owned(), created, "report.sql".to_string())
                .await
                .unwrap();
        assert_eq!(renamed, displayed_directory.join("report.sql").to_string_lossy());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn renames_files_when_only_the_case_changes() {
        let root = std::env::temp_dir().join(format!("dbx-sql-file-case-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let source = root.join("draft.sql");
        std::fs::write(&source, "SELECT 1;").unwrap();

        let renamed = rename_sql_file_in_folder(
            root.to_string_lossy().into_owned(),
            source.to_string_lossy().into_owned(),
            "DRAFT.sql".to_string(),
        )
        .await
        .unwrap();

        assert!(Path::new(&renamed).is_file());
        assert_eq!(Path::new(&renamed).file_name().unwrap(), "DRAFT.sql");
        std::fs::remove_dir_all(root).unwrap();
    }
}
