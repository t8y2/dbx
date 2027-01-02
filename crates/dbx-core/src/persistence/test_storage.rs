use super::{
    secret_codec::{SecretCodec, SecretKeyPolicy},
    storage::Storage,
};
use std::path::Path;

pub async fn open(path: &Path) -> Result<Storage, String> {
    let directory = path.parent().ok_or("Test storage requires a data directory")?;
    SecretCodec::resolve(SecretKeyPolicy::TestDataDir, directory, true)?;
    Storage::open_with_secret_key_policy(path, SecretKeyPolicy::TestDataDir).await
}

pub async fn open_unmigrated(path: &Path) -> Result<Storage, String> {
    Ok(Storage::open_unmigrated(path).await?.with_secret_key_policy(SecretKeyPolicy::TestDataDir))
}

/// Keeps an external SQLite WAL connection alive so tests can exercise
/// multi-process deferred recovery without touching real user data.
pub struct ExternalWalHolder(#[allow(dead_code)] rusqlite::Connection);

pub fn open_external_wal_holder(db_path: &Path) -> ExternalWalHolder {
    let conn = rusqlite::Connection::open(db_path).expect("open external WAL holder");
    let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0)).expect("enable WAL");
    assert_eq!(mode.to_ascii_lowercase(), "wal");
    let _: i64 = conn.query_row("SELECT COUNT(*) FROM connections", [], |row| row.get(0)).expect("read connections");
    ExternalWalHolder(conn)
}

pub fn corrupt_table_root_page(db_path: &Path, table: &str) {
    let (page_size, root_page): (usize, usize) = {
        let conn = rusqlite::Connection::open(db_path).expect("open db to corrupt");
        let mode: String = conn.query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0)).expect("flush WAL");
        assert_eq!(mode.to_ascii_lowercase(), "delete");
        let page_size =
            conn.pragma_query_value(None, "page_size", |row| row.get::<_, i64>(0)).expect("read page_size") as usize;
        let root_page: i64 = conn
            .query_row("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = ?1", [table], |row| {
                row.get(0)
            })
            .expect("read table rootpage");
        (page_size, root_page as usize)
    };
    assert!(root_page > 1, "cannot overwrite page 1");
    let mut bytes = std::fs::read(db_path).expect("read db bytes");
    let start = (root_page - 1) * page_size;
    bytes[start..start + page_size].fill(0xFF);
    std::fs::write(db_path, bytes).expect("write corrupted db bytes");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persistence::secret_codec::{managed_key_path, SecretCodec};

    #[tokio::test]
    async fn test_storage_keys_are_isolated_and_persist_across_reopens() {
        let first_dir = tempfile::tempdir().unwrap();
        let second_dir = tempfile::tempdir().unwrap();
        let first_path = first_dir.path().join("dbx.db");
        let first = open(&first_path).await.unwrap();
        let first_key = SecretCodec::resolve(SecretKeyPolicy::TestDataDir, first_dir.path(), true).unwrap();
        let second_key = SecretCodec::resolve(SecretKeyPolicy::TestDataDir, second_dir.path(), true).unwrap();
        let encrypted = first_key.codec.encrypt("test", "credential", "fixture-value").unwrap();
        assert!(second_key.codec.decrypt("test", "credential", &encrypted).is_err());
        let first_bytes = std::fs::read(managed_key_path(first_dir.path())).unwrap();
        let second_bytes = std::fs::read(managed_key_path(second_dir.path())).unwrap();
        assert_ne!(first_bytes, second_bytes);
        assert_eq!(first_key.source, second_key.source);
        drop(first);
        let _reopened = open(&first_path).await.unwrap();
        let reopened_key = SecretCodec::resolve(SecretKeyPolicy::TestDataDir, first_dir.path(), false).unwrap();
        assert_eq!(reopened_key.codec.decrypt("test", "credential", &encrypted).unwrap(), "fixture-value");
        assert_eq!(first_bytes, std::fs::read(managed_key_path(first_dir.path())).unwrap());
    }
}
