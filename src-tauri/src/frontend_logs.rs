// The desktop profile lock excludes other writers. Serialize windows within the process.
use std::{
    fs::{self, OpenOptions},
    io::{self, ErrorKind, Read, Seek, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

static LOCK: Mutex<()> = Mutex::new(());
const FILE_BYTES: u64 = 32 * 1024 * 1024;
const FILE_COUNT: usize = 16;
const COPY_BYTES: u64 = 4 * 1024 * 1024;

fn file(dir: &Path, index: usize) -> PathBuf {
    match index {
        0 => dir.join("frontend.log"),
        1 => dir.join("frontend.previous.log"),
        _ => dir.join(format!("frontend.{index}.log")),
    }
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub fn append(dir: &Path, batch: &str) -> io::Result<()> {
    if batch.len() > 2 * 1024 * 1024 {
        return Err(io::Error::new(ErrorKind::InvalidInput, "Oversized debug log batch"));
    }
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    fs::create_dir_all(dir)?;
    let current = file(dir, 0);
    let size = match fs::symlink_metadata(&current) {
        Ok(meta) if meta.is_file() => meta.len(),
        Ok(_) => return Err(io::Error::new(ErrorKind::InvalidInput, "Invalid log file")),
        Err(e) if e.kind() == ErrorKind::NotFound => 0,
        Err(e) => return Err(e),
    };
    if size + batch.len() as u64 > FILE_BYTES {
        remove(&file(dir, FILE_COUNT - 1))?;
        for index in (1..FILE_COUNT).rev() {
            match fs::rename(file(dir, index - 1), file(dir, index)) {
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                result => result?,
            }
        }
    }
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.create(true).append(true).open(current)?.write_all(batch.as_bytes())
}

// Hold open handles at their captured lengths so logging can continue during export.
fn snapshot(dir: &Path, mut limit: u64) -> io::Result<(Vec<io::Take<fs::File>>, bool)> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut files = Vec::new();
    for index in 0..FILE_COUNT {
        let path = file(dir, index);
        let size = match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() => meta.len(),
            Ok(_) => continue,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        let mut input = fs::File::open(path)?;
        let count = size.min(limit);
        input.seek(io::SeekFrom::Start(size - count))?;
        files.push(input.take(count));
        if size > limit {
            return Ok((files, true));
        }
        limit -= count;
    }
    Ok((files, false))
}

pub fn export(dir: &Path, output: &mut impl Write) -> io::Result<()> {
    for mut input in snapshot(dir, u64::MAX)?.0.into_iter().rev() {
        io::copy(&mut input, output)?;
    }
    Ok(())
}

pub fn read(dir: &Path) -> io::Result<String> {
    let (files, truncated) = snapshot(dir, COPY_BYTES)?;
    let mut bytes = Vec::new();
    if truncated {
        bytes.extend_from_slice(b"[Only the latest 4 MiB copied. Export for the full log.]\n");
    }
    for mut input in files.into_iter().rev() {
        input.read_to_end(&mut bytes)?;
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub fn clear(dir: &Path) -> io::Result<()> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    for i in 0..FILE_COUNT {
        remove(&file(dir, i))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotates_only_oldest_and_bounds_clipboard() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        assert_eq!(FILE_BYTES * FILE_COUNT as u64, 512 * 1024 * 1024);
        for i in 0..FILE_COUNT {
            fs::File::create(file(dir, i)).unwrap().set_len(FILE_BYTES).unwrap();
        }
        append(dir, "new").unwrap();
        assert_eq!(fs::read_dir(dir).unwrap().count(), 16);
        assert_eq!(fs::metadata(file(dir, 15)).unwrap().len(), FILE_BYTES);
        let text = read(dir).unwrap();
        assert!(text.starts_with("[Only") && text.ends_with("new"));
        clear(dir).unwrap();
        assert_eq!(fs::read_dir(dir).unwrap().count(), 0);
    }

    #[test]
    fn export_is_chronological() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        fs::write(file(dir, 2), "旧").unwrap();
        fs::write(file(dir, 1), "中").unwrap();
        append(dir, "新").unwrap();
        let mut out = Vec::new();
        export(dir, &mut out).unwrap();
        assert_eq!(out, "旧中新".as_bytes());
    }
}
