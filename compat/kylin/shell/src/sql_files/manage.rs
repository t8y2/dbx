//! Keep mutations within the selected root. Never replace an existing entry,
//! including a dangling link, even if it appeared after the UI was refreshed.
use super::*;
use std::ffi::CString;
use std::os::unix::{
    ffi::OsStrExt,
    fs::{DirBuilderExt, PermissionsExt},
};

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

// Validate the full tree before a move. A copy is built privately beside
// its destination, then published with the same no-replace rename as a move.
fn walk_transfer(
    source: &Path,
    destination: Option<&Path>,
    depth: usize,
    modes: &mut Vec<(PathBuf, fs::Permissions)>,
) -> Result<()> {
    if depth > MAX_FOLDER_DEPTH {
        return Err("超出 SQL 文件夹最大层级".into());
    }
    for child in fs::read_dir(source)? {
        let child = child?;
        let kind = child.file_type()?;
        let target = destination.map(|dir| dir.join(child.file_name()));
        if kind.is_dir() {
            if let Some(dir) = &target {
                fs::DirBuilder::new().mode(0o700).create(dir)?;
            }
            walk_transfer(&child.path(), target.as_deref(), depth + 1, modes)?;
        } else if kind.is_file() {
            if let Some(target) = target {
                fs::copy(child.path(), target)?;
            }
        } else if destination.is_some() {
            return Err("文件夹包含链接或特殊文件，无法复制".into());
        }
    }
    if let Some(dir) = destination {
        modes.push((dir.to_owned(), fs::Permissions::from_mode(source.metadata()?.permissions().mode() & 0o777)));
    }
    Ok(())
}

fn transfer_entry(source: &Path, target: &Path, depth: usize, directory: bool, cut: bool) -> Result<()> {
    if cut && source == target {
        return Ok(());
    }
    if depth > MAX_FOLDER_DEPTH || (directory && target.starts_with(source)) {
        return Err("无效的目标文件夹或超出最大层级".into());
    }
    // Avoid staging a large tree on a known conflict. The final
    // no-replace operation still handles a concurrent creation.
    match target.symlink_metadata() {
        Ok(_) => return Err("已存在同名文件或文件夹".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let parent = target.parent().ok_or("无效的目标路径")?;
    if cut {
        if directory {
            walk_transfer(source, None, depth + 1, &mut Vec::new())?;
        }
        // A cross-device directory move must fail without removing the source.
        move_entry(source, target)?;
    } else if directory {
        let stage = tempfile::Builder::new().permissions(fs::Permissions::from_mode(0o700)).tempdir_in(parent)?;
        let mut modes = Vec::new();
        walk_transfer(source, Some(stage.path()), depth + 1, &mut modes)?;
        // Set permissions from leaves to root, so even a read-only parent
        // can be populated. Restore write access for cleanup on failure.
        let publish = || -> Result<()> {
            for (dir, mode) in &modes {
                fs::set_permissions(dir, mode.clone())?;
            }
            move_entry(stage.path(), target)
        };
        if let Err(error) = publish() {
            for (dir, _) in modes.iter().rev() {
                let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
            }
            return Err(error);
        }
        let _ = stage.keep();
    } else {
        let stage = tempfile::NamedTempFile::new_in(parent)?;
        fs::copy(source, stage.path())?;
        stage.as_file().sync_all()?;
        stage.persist_noclobber(target)?;
    }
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
        let is_dir = if op == "transfer" {
            req["isDirectory"].as_bool().ok_or("未指定传输类型")?
        } else {
            matches!(op, "mkdir" | "create" | "renameDir" | "deleteDir")
        };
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
            return Err("不能直接操作打开的根目录".into());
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
            "move" | "transfer" => {
                let to = Path::new(req["to"].as_str().ok_or("缺少目标目录")?);
                let target_root = Path::new(req["targetRoot"].as_str().ok_or("未指定目标根目录")?);
                self.managed(target_root, to, true)?;
                let target = to.join(path.file_name().ok_or("无效文件名")?);
                let cut = op == "move" || req["cut"].as_bool().ok_or("未指定复制或剪切")?;
                transfer_entry(path, &target, to.strip_prefix(target_root)?.components().count(), is_dir, cut)?;
                if !cut || target == path {
                    return Ok(json!(target));
                }
                Some(target)
            }
            "rename" | "renameDir" => {
                let target = path.with_file_name(name(req)?);
                if !is_dir && !self.scripts.is_match(name(req)?) {
                    return Err("请保留数据库脚本扩展名".into());
                }
                move_entry(path, &target)?;
                Some(target)
            }
            _ => return Err("未知操作".into()),
        };
        if is_dir && self.roots.iter().any(|p| p.starts_with(path)) {
            let roots = self
                .roots
                .iter()
                .filter_map(|p| match p.strip_prefix(path) {
                    Ok(rel) => target.as_ref().map(|to| to.join(rel)),
                    Err(_) => Some(p.clone()),
                })
                .collect();
            if let Err(error) = self.save_roots(roots) {
                // A cut is only complete when separately opened subfolders
                // point at the new location. Never replace a new source entry.
                if op == "transfer" {
                    if let Some(ref moved) = target {
                        move_entry(moved, path).map_err(|rollback| {
                            format!(
                                "更新目录授权失败（{error}），无法恢复原位置（{rollback}），请重新打开 {}",
                                moved.display()
                            )
                        })?;
                    }
                }
                return Err(error);
            }
        }
        Ok(json!(target))
    }

    pub(super) fn save_roots(&mut self, roots: BTreeSet<PathBuf>) -> Result<()> {
        atomic_write(&self.grants, &serde_json::to_vec(&roots)?, false)?;
        self.roots = roots;
        Ok(())
    }
}

#[cfg(test)]
mod transfer_tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn transfer_files_and_directories_between_open_roots() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let data = tmp.path().canonicalize()?;
        let root = data.join("source");
        let other = data.join("destination");
        let folder = root.join("资料");
        let dir = folder.join("nested");
        fs::create_dir_all(&dir)?;
        fs::create_dir(&other)?;
        fs::write(dir.join("a.sql"), "select 1")?;
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o750))?;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
        let mut files = Files::new(&data);
        let transfer = |path: &Path, directory: bool, cut: bool| {
            json!({
                "op":"transfer", "root":root, "path":path, "targetRoot":other, "to":other, "isDirectory":directory, "cut":cut
            })
        };
        files.handle(&json!({"op":"folder"}), Some(root.clone()))?;
        assert!(files.handle(&transfer(&folder, true, false), None).is_err());
        files.handle(&json!({"op":"folder"}), Some(other.clone()))?;
        files.handle(&json!({"op":"folder"}), Some(dir.clone()))?;
        let to = other.join("资料");
        let copy = transfer(&folder, true, false);
        assert_eq!(files.handle(&copy, None)?, json!(to));
        assert!(files.roots.contains(&dir));
        assert!(!files.roots.contains(&to.join("nested")));
        assert_eq!(to.metadata()?.permissions().mode() & 0o777, 0o750);
        assert_eq!(to.join("nested").metadata()?.permissions().mode() & 0o777, 0o700);
        assert_eq!(fs::read_to_string(to.join("nested/a.sql"))?, "select 1");
        let file = dir.join("a.sql");
        fs::write(&file, "select 2")?;
        assert!(files.handle(&copy, None).is_err());
        assert_eq!(fs::read_dir(&other)?.count(), 1);
        assert_eq!(fs::read_to_string(to.join("nested/a.sql"))?, "select 1");
        files.handle(&transfer(&file, false, false), None)?;
        assert!(files.handle(&transfer(&file, false, true), None).is_err());
        assert!(file.exists());
        fs::remove_file(other.join("a.sql"))?;
        files.handle(&transfer(&file, false, true), None)?;
        assert!(!file.exists());
        assert_eq!(fs::read_to_string(other.join("a.sql"))?, "select 2");
        fs::remove_dir_all(&to)?;
        files.handle(&transfer(&folder, true, true), None)?;
        assert!(!folder.exists());
        assert!(files.roots.contains(&to.join("nested")));
        assert!(!files.roots.contains(&dir));
        Ok(())
    }

    #[test]
    fn a_failed_grant_update_rolls_back_a_cut_with_an_open_subfolder() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let source = root.join("source");
        let nested = source.join("open");
        let to = root.join("other");
        fs::create_dir_all(&nested)?;
        fs::create_dir(&to)?;
        fs::write(nested.join("note.sql"), "original")?;
        let mut files = Files::new(&root);
        for path in [&root, &nested] {
            files.handle(&json!({"op":"folder"}), Some(path.clone()))?;
        }
        fs::set_permissions(&files.grants, fs::Permissions::from_mode(0o400))?;
        let req =
            json!({"op":"transfer","root":root,"path":source,"targetRoot":root,"to":to,"isDirectory":true,"cut":true});
        assert!(files.handle(&req, None).is_err());
        assert_eq!(fs::read_to_string(nested.join("note.sql"))?, "original");
        assert!(!to.join("source").exists());
        assert!(files.roots.contains(&nested));
        assert_eq!(Files::new(&root).roots, files.roots);
        Ok(())
    }

    #[test]
    fn refuses_incomplete_requests_and_leaves_failed_transfers_untouched() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let source = root.join("original");
        let to = root.join("paste");
        fs::create_dir(&source)?;
        fs::create_dir(&to)?;
        let mut files = Files::new(&root);
        files.handle(&json!({"op":"folder"}), Some(root.clone()))?;
        let mut req = json!({"op":"transfer", "root":root, "path":source, "targetRoot":root, "to":to});
        assert!(files.handle(&req, None).is_err());
        req["isDirectory"] = json!(true);
        assert!(files.handle(&req, None).is_err());
        req["cut"] = json!(false);
        for (path, dest) in [(&root, &to), (&source, &source)] {
            req["path"] = json!(path);
            req["to"] = json!(dest);
            assert!(files.handle(&req, None).is_err());
        }
        req["to"] = json!(to);
        symlink(&to, source.join("link"))?;
        assert!(files.handle(&req, None).is_err());
        assert_eq!(fs::read_dir(&to)?.count(), 0);
        fs::remove_file(source.join("link"))?;
        fs::create_dir_all(source.join("deep/".repeat(MAX_FOLDER_DEPTH)))?;
        for cut in [true, false] {
            req["cut"] = json!(cut);
            assert!(files.handle(&req, None).is_err());
            assert!(source.is_dir());
            assert_eq!(fs::read_dir(&to)?.count(), 0);
        }
        Ok(())
    }
}
