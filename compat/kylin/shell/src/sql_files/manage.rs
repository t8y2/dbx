//! Keep mutations within the selected root. Never replace an existing entry,
//! including a dangling link, even if it appeared after the UI was refreshed.
use super::*;
use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;

fn move_entry(source: &Path, target: &Path) -> Result<()> {
    if source == target {
        return Ok(());
    }
    let from = CString::new(source.as_os_str().as_bytes())?;
    let to = CString::new(target.as_os_str().as_bytes())?;
    // Also works on systems whose libc predates the renameat2 wrapper.
    let rc = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if rc == 0 {
        return Ok(());
    }
    let err = io::Error::last_os_error();
    if err.kind() == io::ErrorKind::AlreadyExists {
        return Err("已存在同名文件或文件夹".into());
    }
    if err.kind() != io::ErrorKind::CrossesDevices || !source.is_file() {
        return Err(err.into());
    }
    let tmp = tempfile::NamedTempFile::new_in(target.parent().ok_or("无效的目标路径")?)?;
    fs::copy(source, tmp.path())?;
    tmp.as_file().sync_all()?;
    tmp.persist_noclobber(target)?;
    // If removing the original fails, leave both intact and report it.
    fs::remove_file(source).map_err(|e| format!("目标已复制，源文件仍保留：{e}"))?;
    Ok(())
}

fn name(req: &Value) -> Result<&str> {
    let name = req["name"].as_str().unwrap_or_default().trim();
    if name.is_empty() || name.starts_with('.') || name.contains(['/', '\\', '\0']) {
        return Err("请输入有效的名称，不支持路径或隐藏文件".into());
    }
    Ok(name)
}

impl Files {
    pub(super) fn root<'a>(&self, path: &'a Path) -> Result<&'a Path> {
        if !self.roots.contains(path) || !path.is_dir() || path.canonicalize()? != path {
            return Err("请重新选择此文件夹".into());
        }
        Ok(path)
    }
    fn managed(&self, root: &Path, path: &Path, directory: bool) -> Result<()> {
        self.root(root)?;
        if !path.starts_with(root) || path.canonicalize()? != path || path.is_dir() != directory {
            return Err("路径无效或不在已打开的目录中".into());
        }
        if !directory {
            self.check(path)?;
        }
        Ok(())
    }
    pub(super) fn manage(&mut self, req: &Value, op: &str) -> Result<Value> {
        let root = Path::new(req["root"].as_str().ok_or("未指定目录")?);
        let path = Path::new(req["path"].as_str().ok_or("未指定路径")?);
        let is_dir = matches!(op, "mkdir" | "create" | "renameDir" | "deleteDir");
        self.managed(root, path, is_dir)?;
        if op == "create" || op == "mkdir" {
            let target = path.join(name(req)?);
            if op == "mkdir" {
                fs::create_dir(&target)?;
            } else {
                if !name(req)?.to_ascii_lowercase().ends_with(".sql") {
                    return Err("只允许新建 SQL 文件".into());
                }
                fs::File::create_new(&target)?;
            }
            return Ok(json!(target));
        }
        if is_dir && path == root {
            return Err("不能重命名或删除打开的根目录".into());
        }
        let target = match op {
            "delete" => {
                fs::remove_file(path)?;
                return Ok(Value::Null);
            }
            "deleteDir" => {
                fs::remove_dir_all(path)?;
                None
            }
            "move" => {
                let to = Path::new(req["to"].as_str().ok_or("缺少目标目录")?);
                self.managed(Path::new(req["targetRoot"].as_str().ok_or("未指定目标根目录")?), to, true)?;
                Some(to.join(path.file_name().ok_or("无效文件名")?))
            }
            "rename" | "renameDir" => {
                let target = path.with_file_name(name(req)?);
                if !is_dir && !self.scripts.is_match(name(req)?) {
                    return Err("请保留数据库脚本扩展名".into());
                }
                Some(target)
            }
            _ => return Err("未知操作".into()),
        };
        if let Some(ref to) = target {
            move_entry(path, to)?;
        }
        if is_dir && self.roots.iter().any(|p| p.starts_with(path)) {
            let roots = self
                .roots
                .iter()
                .filter_map(|p| match p.strip_prefix(path) {
                    Ok(rel) => target.as_ref().map(|to| to.join(rel)),
                    Err(_) => Some(p.clone()),
                })
                .collect();
            self.save_roots(roots)?;
        }
        Ok(json!(target))
    }

    pub(super) fn save_roots(&mut self, roots: BTreeSet<PathBuf>) -> Result<()> {
        atomic_write(&self.grants, &serde_json::to_vec(&roots)?, false)?;
        self.roots = roots;
        Ok(())
    }
}
