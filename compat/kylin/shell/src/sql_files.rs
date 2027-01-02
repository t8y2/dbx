//! SQL file operations scoped to directories and files selected in GTK.
//! Filesystem work runs on a single worker, away from the GTK event loop.
mod manage;
mod search;
mod watch;

use base64::{engine::general_purpose::STANDARD, Engine};
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const MAX_FOLDER_DEPTH: usize = 10;
const LIMIT: u64 = 64 * 1024 * 1024;
const EXTENSIONS: &str =
    r"(?i)\.(sql|ddl|psql|plpgsql|sqlpg|prc|fnc|pkb|pks|pck|pls|plsql|tps|tpb|trg|tsql|spc|rout|js|mjs)$";

fn file_filter(filter: &str) -> Result<Regex> {
    let filter = filter.trim();
    if filter.is_empty() || filter == r"(?i)\.(sql|ddl)$" {
        return Ok(Regex::new(&EXTENSIONS.replace("|js|mjs", ""))?);
    }
    let glob = filter.contains(['*', '?'])
        && !filter.contains(['\\', '(', ')', '[', ']', '{', '}', '^', '$', '|', '+'])
        && !filter.contains(".*")
        && !filter.contains(".?");
    if glob {
        let pattern = regex::escape(filter).replace(r"\*", ".*").replace(r"\?", ".");
        return Ok(Regex::new(&format!("(?i)^{pattern}$"))?);
    }
    Regex::new(filter).map_err(|error| format!("Invalid file filter regular expression: {error}").into())
}

fn pruned(name: &str) -> bool {
    name.starts_with('.') || matches!(name, "target" | "dist" | "build" | "node_modules" | "venv" | "__pycache__")
}

fn scan(dir: &Path, filter: &Regex, depth: usize, remaining: &mut usize) -> Result<Vec<Value>> {
    let mut entries = vec![];
    let items = match fs::read_dir(dir) {
        Ok(items) => items,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => return Ok(entries),
        Err(error) => return Err(error.into()),
    };
    for item in items {
        let item = match item {
            Ok(item) => item,
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => continue,
            Err(error) => return Err(error.into()),
        };
        let ty = match item.file_type() {
            Ok(ty) => ty,
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => continue,
            Err(error) => return Err(error.into()),
        };
        if !ty.is_file() && !ty.is_dir() {
            continue;
        }
        let Ok(name) = item.file_name().into_string() else { continue };
        if pruned(&name) || (ty.is_dir() && depth >= MAX_FOLDER_DEPTH) || (ty.is_file() && !filter.is_match(&name)) {
            continue;
        }
        *remaining = remaining.checked_sub(1).ok_or("目录项目过多，请选择更小的子目录")?;
        let path = item.path();
        let children = if ty.is_dir() {
            match scan(&path, filter, depth + 1, remaining) {
                Ok(children) => children,
                Err(error)
                    if error
                        .downcast_ref::<io::Error>()
                        .is_some_and(|error| error.kind() == io::ErrorKind::PermissionDenied) =>
                {
                    vec![]
                }
                Err(error) => return Err(error),
            }
        } else {
            vec![]
        };
        entries.push(json!({"name":name,"path":path,"is_dir":ty.is_dir(),"children":children,
            "modified_at":modified(&item.metadata()?)/1_000_000}));
    }
    entries.sort_by(|a, b| {
        b["is_dir"].as_bool().cmp(&a["is_dir"].as_bool()).then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
    });
    Ok(entries)
}

fn modified(meta: &fs::Metadata) -> u64 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos() as u64)
}
fn version(meta: &fs::Metadata, bytes: &[u8]) -> Value {
    json!({"modifiedNs":modified(meta).to_string(),"sizeBytes":bytes.len(),"contentHash":format!("{:x}",Sha256::digest(bytes))})
}
fn read(path: &Path, max: u64) -> Result<(Vec<u8>, Value)> {
    let file = fs::File::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > max {
        return Err(format!("请选择不超过 {} MiB 的脚本文件", max / 1024 / 1024).into());
    }
    let mut bytes = Vec::new();
    file.take(max + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max {
        return Err("脚本超过编辑器大小限制".into());
    }
    let v = version(&meta, &bytes);
    Ok((bytes, v))
}
fn decode(bytes: &[u8]) -> Result<(String, &'static str)> {
    if let Some(bytes) = bytes.strip_prefix(&[239, 187, 191]) {
        return Ok((std::str::from_utf8(bytes)?.into(), "utf8Bom"));
    }
    for (bom, codec, name) in
        [([255, 254], encoding_rs::UTF_16LE, "utf16le"), ([254, 255], encoding_rs::UTF_16BE, "utf16be")]
    {
        if let Some(rest) = bytes.strip_prefix(&bom) {
            let value = codec.decode_without_bom_handling_and_without_replacement(rest).ok_or("无效的 UTF-16 文件")?;
            return Ok((value.into_owned(), name));
        }
    }
    if bytes.contains(&0) {
        return Err("无法打开二进制文件".into());
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Ok((text.into(), "utf8"));
    }
    let text = encoding_rs::GBK.decode_without_bom_handling_and_without_replacement(bytes).ok_or("不支持的脚本编码")?;
    Ok((text.into_owned(), "gbk"))
}
fn encode(text: &str, encoding: &str) -> Result<Vec<u8>> {
    match encoding {
        "auto" | "utf8" => Ok(text.as_bytes().to_vec()),
        "utf8Bom" => Ok([&[239, 187, 191][..], text.as_bytes()].concat()),
        "utf16le" | "utf16be" => Ok(std::iter::once(0xfeff)
            .chain(text.encode_utf16())
            .flat_map(|c| if encoding == "utf16le" { c.to_le_bytes() } else { c.to_be_bytes() })
            .collect()),
        "gbk" => {
            let (bytes, _, errors) = encoding_rs::GBK.encode(text);
            if errors {
                return Err("部分字符无法保存为 GBK".into());
            }
            Ok(bytes.into_owned())
        }
        _ => Err("不支持的脚本编码".into()),
    }
}

fn atomic_write(path: &Path, bytes: &[u8], new_only: bool) -> Result<Value> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or("无效路径")?)?;
    if let Ok(meta) = path.symlink_metadata() {
        if !meta.is_file() || meta.permissions().readonly() {
            return Err("目标不是可写的普通文件".into());
        }
        tmp.as_file().set_permissions(meta.permissions())?;
    }
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    let file = if new_only { tmp.persist_noclobber(path)? } else { tmp.persist(path)? };
    Ok(version(&file.metadata()?, bytes))
}

pub struct Files {
    grants: PathBuf,
    roots: BTreeSet<PathBuf>,
    files: BTreeSet<PathBuf>,
    scripts: Regex,
}
impl Files {
    pub fn new(data: &Path) -> Self {
        let grants = data.join("sql-folders.json");
        let roots = fs::read(&grants).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { grants, roots, files: BTreeSet::new(), scripts: Regex::new(EXTENSIONS).unwrap() }
    }
    fn check(&self, path: &Path) -> Result<()> {
        if !self.scripts.is_match(path.to_str().ok_or("无效路径")?) {
            return Err("仅支持 SQL 和脚本文件".into());
        }
        let parent = path.parent().ok_or("无效路径")?;
        if parent.canonicalize()? != parent
            || path.file_name().is_none()
            || (!self.files.contains(path) && !self.roots.iter().any(|r| path.starts_with(r)))
        {
            return Err("请先用「打开文件夹」选择脚本所在目录".into());
        }
        match path.symlink_metadata() {
            Ok(meta) if !meta.is_file() => Err("仅支持普通文件".into()),
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }
    pub fn handle(&mut self, req: &Value, chosen: Option<PathBuf>) -> Result<Value> {
        let op = req["op"].as_str().ok_or("无效操作")?;
        let options = &req["options"];
        if op == "folder" || op == "save" || op == "archive" {
            let Some(path) = chosen else { return Ok(Value::Null) };
            if op == "folder" {
                let root = path.canonicalize()?;
                if !root.is_dir() {
                    return Err("所选文件夹不存在".into());
                }
                let mut roots = self.roots.clone();
                roots.insert(root.clone());
                self.save_roots(roots)?;
                return Ok(json!(root));
            }
            let content = req["content"].as_str().ok_or("缺少导出内容")?;
            let bytes = if op == "archive" {
                STANDARD.decode(content)?
            } else {
                encode(content, req["encoding"].as_str().unwrap_or("utf8"))?
            };
            let v = atomic_write(&path, &bytes, false)?;
            if op == "save" {
                self.files.insert(path.clone());
            }
            return Ok(json!({"path":path,"version":v}));
        }
        let path = Path::new(req["path"].as_str().ok_or("缺少路径")?);
        if matches!(op, "create" | "mkdir" | "rename" | "renameDir" | "delete" | "deleteDir" | "move" | "transfer") {
            return self.manage(req, op);
        }
        if op == "forget" {
            let mut roots = self.roots.clone();
            roots.remove(path);
            self.save_roots(roots)?;
            return Ok(Value::Null);
        }
        if matches!(op, "reveal" | "openDefault") {
            use gio::prelude::FileExt;
            if !self.roots.iter().any(|r| path.starts_with(r)) || path.canonicalize()? != path {
                return Err("请先选择文件夹".into());
            }
            let target = if op == "openDefault" {
                self.check(path)?;
                path
            } else if path.is_dir() {
                path
            } else {
                path.parent().ok_or("无效目录")?
            };
            let uri = gio::File::for_path(target).uri();
            gio::AppInfo::launch_default_for_uri(&uri, None::<&gio::AppLaunchContext>)?;
            return Ok(Value::Null);
        }
        if op == "list" {
            if !self.roots.contains(path) || path.canonicalize()? != path {
                return Err("请重新选择此文件夹".into());
            }
            let filter = file_filter(req["filter"].as_str().unwrap_or(""))?;
            let mut budget = 20000;
            return Ok(Value::Array(scan(path, &filter, 0, &mut budget)?));
        }
        self.check(path)?;
        match op {
            "inspect" => match path.metadata() {
                Ok(m) => Ok(json!({"kind":"present","modifiedNs":modified(&m).to_string(),"sizeBytes":m.len()})),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(json!({"kind":"missing"})),
                Err(e) => Err(e.into()),
            },
            "read" => {
                let (bytes, v) = read(path, req["max"].as_u64().unwrap_or(LIMIT).min(LIMIT))?;
                let (content, encoding) = decode(&bytes)?;
                Ok(json!({"content":content,"encoding":encoding,"version":v}))
            }
            "write" => {
                let new_only = options["expectedMissing"] == true;
                if path.try_exists()? {
                    let (_, current) = read(path, LIMIT)?;
                    if new_only || options["expectedContentHash"] != current["contentHash"] {
                        return Ok(json!({"kind":"conflict","currentVersion":current}));
                    }
                } else if !new_only {
                    return Ok(json!({"kind":"missing"}));
                }
                let bytes = encode(
                    req["content"].as_str().ok_or("缺少文件内容")?,
                    options["encoding"].as_str().unwrap_or("utf8"),
                )?;
                let v = atomic_write(path, &bytes, new_only)?;
                Ok(json!({"kind":"written","version":v}))
            }
            _ => Err("未知文件操作".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn filtered_tree_and_conflicts() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().canonicalize()?;
        let root = dir.join("queries");
        fs::create_dir(&root)?;
        let path = root.join("示例.sql");
        fs::write(&path, "SELECT 1;")?;
        fs::write(root.join("x.txt"), "ignored")?;
        symlink(&path, root.join("link.sql"))?;
        let mut db = Files::new(&dir);
        let read = json!({"op":"read","path":path});
        assert!(db.handle(&read, None).is_err());
        db.handle(&json!({"op":"folder"}), Some(root.clone()))?;
        let mut db = Files::new(&dir);
        let entries = db.handle(&json!({"op":"list","path":root,"filter":"*.sql"}), None)?;
        assert_eq!(entries.as_array().unwrap().len(), 1);
        assert!(db.handle(&json!({"op":"read","path":root.join("link.sql")}), None).is_err());
        let snapshot = db.handle(&read, None)?;
        let write = json!({"op":"write","path":path,"content":"SELECT 2;","options":{"expectedContentHash":snapshot["version"]["contentHash"]}});
        assert_eq!(db.handle(&write, None)?["kind"], "written");
        fs::write(&path, "external")?;
        assert_eq!(db.handle(&write, None)?["kind"], "conflict");
        assert_eq!(fs::read_to_string(&path)?, "external");
        Ok(())
    }

    #[test]
    fn cancellation_failure_and_encodings() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let mut db = Files::new(tmp.path());
        let req = json!({"op":"save","content":"SELECT 1;"});
        assert!(db.handle(&req, None)?.is_null());
        assert!(db.handle(&req, Some(tmp.path().join("missing/out.sql"))).is_err());
        for codec in ["utf8", "utf8Bom", "utf16le", "utf16be", "gbk"] {
            let text = "SELECT '麒麟';";
            assert_eq!(decode(&encode(text, codec)?)?, (text.to_owned(), codec));
        }
        Ok(())
    }
}

#[cfg(test)]
mod workspace_tests {
    use super::*;
    use std::{os::unix::fs::symlink, sync::atomic::AtomicBool};

    #[test]
    fn mutations_are_scoped_and_never_replace_existing_files() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let data = tmp.path().canonicalize()?;
        let root = data.join("docs");
        let other = data.join("other");
        fs::create_dir(&root)?;
        fs::create_dir(&other)?;
        let mut db = Files::new(&data);
        db.handle(&json!({"op":"folder"}), Some(root.clone()))?;
        let mut call = |op: &str, path: &Path, name: &str| {
            db.handle(&json!({"op":op,"root":root,"path":path,"name":name,"targetRoot":other,"to":other}), None)
        };
        let dir = root.join("临时");
        call("mkdir", &root, "临时")?;
        assert!(call("create", &dir, "../bad.sql").is_err());
        assert!(call("deleteDir", &root, "").is_err());
        symlink(&other, dir.join("link"))?;
        assert!(call("create", &dir.join("link"), "bad.sql").is_err());
        assert!(call("deleteDir", &dir.join("link"), "").is_err());
        call("create", &dir, "a.sql")?;
        let path = dir.join("a.sql");
        fs::write(&path, "hello")?;
        fs::write(dir.join("b.sql"), "old")?;
        assert!(call("rename", &path, "b.sql").is_err());
        assert!(call("move", &path, "").is_err());
        call("rename", &path, "c.sql")?;
        call("renameDir", &dir, "new")?;
        assert_eq!(fs::read_to_string(root.join("new/b.sql"))?, "old");
        call("deleteDir", &root.join("new"), "")?;
        assert!(other.is_dir());
        Ok(())
    }

    #[test]
    fn search_context_encoding_limits_and_cancellation() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().canonicalize()?;
        let mut db = Files::new(&dir);
        db.handle(&json!({"op":"folder"}), Some(dir.clone()))?;
        fs::write(dir.join("a.sql"), encode("before\n🌟中Needle\nafter", "utf16le")?)?;
        fs::write(dir.join("b.sql"), encode("麒麟NEEDLE\n".repeat(101).as_str(), "gbk")?)?;
        fs::File::create(dir.join("large.sql"))?.set_len(33 * 1024 * 1024)?;
        let mut req = json!({"op":"search","roots":[dir,dir],"query":"needle"});
        let result = db.search(&req, &AtomicBool::new(false))?;
        assert_eq!(result["files"].as_array().unwrap().len(), 2);
        let hit = &result["files"][0]["matches"][0];
        assert_eq!(hit["column"], 4);
        assert_eq!(hit["contextBefore"]["text"], "before");
        assert_eq!(hit["contextAfter"]["text"], "after");
        assert_eq!(result["files"][1]["totalMatches"], 101);
        assert_eq!(result["files"][1]["matches"].as_array().unwrap().len(), 100);
        assert_eq!(result["truncated"], true);
        assert_eq!(result["skippedFiles"][0]["reason"], "tooLarge");
        req["op"] = json!("global");
        assert_eq!(db.search(&req, &AtomicBool::new(true))?["matches"], json!([]));
        assert_eq!(db.search(&req, &AtomicBool::new(false))?["matches"][0]["editorColumn"], 4);
        Ok(())
    }
}
