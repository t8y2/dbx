//! Both search surfaces use the same authorized tree and script decoder.
//! Quick Open columns count characters, the file panel uses UTF-16 offsets.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

fn context(line: Option<&str>, number: usize) -> Value {
    let text = line.unwrap_or_default().trim();
    if text.is_empty() {
        return Value::Null;
    }
    json!({"text":text.chars().take(200).collect::<String>(),"lineNumber":number})
}

fn snippet(line: &str, first: usize, pattern: &Regex) -> (String, Vec<Value>) {
    let start = line[..first].char_indices().rev().nth(19).map_or(0, |(i, _)| i);
    let end = line[start..].char_indices().nth(200).map_or(line.len(), |(i, _)| start + i);
    let mut parts = vec![];
    let mut cursor = start;
    if start > 0 {
        parts.push(json!({"text":"...","matched":false}));
    }
    for m in pattern.find_iter(&line[start..]) {
        let pos = start + m.start();
        if pos >= end {
            break;
        }
        if cursor < pos {
            parts.push(json!({"text":&line[cursor..pos],"matched":false}));
        }
        cursor = (start + m.end()).min(end);
        parts.push(json!({"text":&line[pos..cursor],"matched":true}));
        if cursor == end {
            break;
        }
    }
    if cursor < end {
        parts.push(json!({"text":&line[cursor..end],"matched":false}));
    }
    if end < line.len() {
        parts.push(json!({"text":"...","matched":false}));
    }
    (parts.iter().filter_map(|p| p["text"].as_str()).collect(), parts)
}

fn load(path: &Path) -> std::result::Result<String, &'static str> {
    let f = fs::File::open(path).map_err(|_| "unreadable")?;
    let limit = 32 * 1024 * 1024;
    let meta = f.metadata().map_err(|_| "unreadable")?;
    if !meta.is_file() {
        return Err("notRegularFile");
    }
    if meta.len() > limit {
        return Err("tooLarge");
    }
    let mut bytes = Vec::new();
    f.take(limit + 1).read_to_end(&mut bytes).map_err(|_| "unreadable")?;
    if bytes.len() as u64 > limit {
        return Err("tooLarge");
    }
    decode(&bytes).map(|(text, _)| text).map_err(|_| "invalidEncoding")
}

fn collect(entries: &[Value], paths: &mut BTreeSet<PathBuf>) {
    for entry in entries {
        if entry["is_dir"] == true {
            if let Some(items) = entry["children"].as_array() {
                collect(items, paths)
            }
        } else if let Some(p) = entry["path"].as_str() {
            paths.insert(p.into());
        }
    }
}

impl Files {
    pub fn search(&self, req: &Value, cancel: &AtomicBool) -> Result<Value> {
        let global = req["op"] == "global";
        let query = req["query"].as_str().unwrap_or("").trim();
        let mut needle = if global && req["useRegex"] == true { query.into() } else { regex::escape(query) };
        if global && req["wholeWord"] == true {
            needle = format!(r"\b(?:{needle})\b")
        }
        let pattern = regex::RegexBuilder::new(&needle).case_insensitive(req["caseSensitive"] != true).build()?;
        let filter = if global {
            let extensions = req["extensions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|s| regex::escape(s.trim_start_matches('.')))
                .collect::<Vec<_>>();
            if extensions.is_empty() {
                self.scripts.clone()
            } else {
                Regex::new(&format!(r"(?i)\.(?:{})$", extensions.join("|")))?
            }
        } else {
            file_filter(req["filter"].as_str().unwrap_or(""))?
        };
        let mut paths = BTreeSet::new();
        let mut skipped = vec![];
        let mut files = vec![];
        let mut hits = vec![];
        let mut truncated = false;
        let mut budget = 20000;
        let mut remaining = if global { req["limit"].as_u64().unwrap_or(500).min(5000) as usize } else { 1000 };
        for root in req["roots"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            if query.is_empty() || cancel.load(Ordering::Relaxed) {
                break;
            }
            let dir = Path::new(root);
            if self.root(dir).is_err() {
                skipped.push(json!({"path":root,"reason":"unreadable","message":"目录不可用或未授权"}));
                continue;
            }
            let entries = scan(dir, &filter, 0, &mut budget)?;
            collect(&entries, &mut paths);
        }
        for path in paths {
            if cancel.load(Ordering::Relaxed) || (global && remaining == 0) {
                break;
            }
            if self.check(&path).is_err() {
                skipped.push(json!({"path":path,"reason":"outsideRoot","message":"不支持的脚本路径"}));
                continue;
            }
            let text = match load(&path) {
                Ok(t) => t,
                Err(reason) => {
                    skipped.push(json!({"path":path,"reason":reason,"message":reason}));
                    continue;
                }
            };
            let name = path.file_name().and_then(|v| v.to_str()).unwrap_or_default();
            let mut lines = text.lines().enumerate().peekable();
            let mut before = None;
            let mut matches = vec![];
            let mut total = 0;
            let previous = hits.len();
            while let Some((i, line)) = lines.next() {
                if cancel.load(Ordering::Relaxed) {
                    break;
                }
                if global {
                    for m in pattern.find_iter(line) {
                        if remaining == 0 {
                            break;
                        }
                        let preview = line.chars().take(2048).collect::<String>();
                        hits.push(json!({"path":path,"fileName":name,"line":i+1,"column":line[..m.start()].chars().count()+1,"editorColumn":line[..m.start()].encode_utf16().count()+1,"matchText":m.as_str(),"lineText":preview}));
                        remaining -= 1;
                    }
                    if remaining == 0 {
                        break;
                    }
                } else if let Some(m) = pattern.find(line) {
                    total += 1;
                    if remaining > 0 && matches.len() < 100 {
                        let (preview, segments) = snippet(line, m.start(), &pattern);
                        matches.push(json!({"lineNumber":i+1,"column":line[..m.start()].encode_utf16().count()+1,
                            "lineText":preview,"segments":segments,"contextBefore":context(before,i),
                            "contextAfter":context(lines.peek().map(|(_,s)|*s),i+2)}));
                        remaining -= 1;
                    } else {
                        truncated = true
                    }
                }
                before = Some(line);
            }
            if total > 0 {
                files.push(json!({"path":path,"totalMatches":total,"matches":matches}));
            }
            if global && previous == hits.len() && remaining > 0 {
                if let Some(m) = pattern.find(name) {
                    hits.push(json!({"path":path,"fileName":name,"line":0,"column":name[..m.start()].chars().count()+1,"matchText":m.as_str(),"lineText":name}));
                    remaining -= 1;
                }
            }
        }
        Ok(if global {
            json!({"matches":hits,"errors":skipped})
        } else {
            json!({"files":files,"skippedFiles":skipped,"truncated":truncated})
        })
    }
}
