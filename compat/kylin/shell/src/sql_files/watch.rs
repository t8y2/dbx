use super::*;
use inotify::{Inotify, WatchMask};

// The panel renews its subscription when the set of visible directories
// changes. Do not use a recursive watch that follows links beyond the root.
fn register(watch: &Inotify, dir: &Path, depth: usize, limit: &mut usize) -> Result<()> {
    *limit = limit.checked_sub(1).ok_or("监听的文件夹过多")?;
    watch.watches().add(
        dir,
        WatchMask::CREATE
            | WatchMask::DELETE
            | WatchMask::MOVE
            | WatchMask::CLOSE_WRITE
            | WatchMask::DELETE_SELF
            | WatchMask::MOVE_SELF
            | WatchMask::DONT_FOLLOW
            | WatchMask::ONLYDIR,
    )?;
    if depth > 0 {
        for item in fs::read_dir(dir)? {
            let item = item?;
            if item.file_type()?.is_dir() && !pruned(&item.file_name().to_string_lossy()) {
                register(watch, &item.path(), depth - 1, limit)?;
            }
        }
    }
    Ok(())
}

impl Files {
    pub fn watch(&self, path: &Path, recursive: bool) -> Result<Inotify> {
        if !self.roots.iter().any(|root| path.starts_with(root)) || path.canonicalize()? != path || !path.is_dir() {
            return Err("未授权的文件夹".into());
        }
        let watcher = Inotify::init()?;
        let mut budget = 4096;
        register(&watcher, path, if recursive { 10 } else { 0 }, &mut budget)?;
        Ok(watcher)
    }
}
