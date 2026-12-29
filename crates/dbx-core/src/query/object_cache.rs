//! Persisted object metadata shared by Web and SQL execution entry points.
//!
//! These keys are also produced by the frontend's encodeURIComponent-based
//! caches. Keep the encoding and namespace stable when invalidating snapshots.

use crate::models::connection::DatabaseType;
use crate::storage::Storage;

pub const OBJECT_METADATA_CACHE_PREFIX: &str = "object-meta:v1";
const OBJECT_DDL_CACHE_PREFIX: &str = "object-ddl:v1";

pub fn metadata_cache_segment(value: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => {
                encoded.push(byte as char)
            }
            _ => {
                encoded.push('%');
                encoded.push(HEX[(byte >> 4) as usize] as char);
                encoded.push(HEX[(byte & 0x0f) as usize] as char);
            }
        }
    }
    encoded
}

pub fn object_metadata_cache_prefix(connection_id: &str, database: &str) -> String {
    format!(
        "{}:{}:{}:",
        OBJECT_METADATA_CACHE_PREFIX,
        metadata_cache_segment(connection_id),
        metadata_cache_segment(database)
    )
}

/// Conservative cache policy, separate from SQL authorization. A failed DDL
/// attempt may already have committed, so callers apply this even on errors.
/// Also used by MCP backends to decide when to notify a running desktop UI
/// that its in-memory metadata/DDL caches are stale.
pub fn sql_may_change_object_metadata(sql: &str, db_type: Option<DatabaseType>) -> bool {
    let statements = match db_type {
        Some(db_type) => crate::sql::split_sql_statements_for_database(sql, db_type),
        None => crate::sql::split_sql_statements(sql),
    };
    statements.iter().any(|statement| {
        // A Dameng file import can concatenate thousands of TO_CLOB chunks.
        // Parsing and then dropping that left-deep AST can exhaust a worker
        // stack. A top-level UPDATE cannot change the schema. Only skip this
        // cache check for the individual statement, never the rest of a file.
        if db_type == Some(DatabaseType::Dameng)
            && crate::sql::starts_with_executable_sql_keyword_for_database(statement, &["UPDATE"], DatabaseType::Dameng)
        {
            return false;
        }
        let risk = match db_type {
            Some(db_type) => crate::sql_risk::classify_sql_risk_for_database(statement, db_type),
            None => crate::sql_risk::classify_sql_risk(statement, "generic"),
        };
        if matches!(risk, Ok(crate::sql_risk::SqlRisk::Ddl)) {
            return true;
        }
        // Include transaction completion: a previous DDL call may have run
        // before commit, while another connection cached the old structure.
        let keywords = [
            "CREATE", "ALTER", "DROP", "TRUNCATE", "COMMENT", "GRANT", "REVOKE", "RENAME", "COMMIT", "END", "ROLLBACK",
            "ABORT",
        ];
        match db_type {
            Some(db_type) => crate::sql::starts_with_executable_sql_keyword_for_database(statement, &keywords, db_type),
            None => crate::sql::starts_with_executable_sql_keyword(statement, &keywords),
        }
    })
}

pub(super) async fn invalidate_for_statements(
    storage: &Storage,
    connection_id: &str,
    statements: &[String],
    db_type: Option<DatabaseType>,
) {
    if statements.iter().any(|sql| sql_may_change_object_metadata(sql, db_type)) {
        invalidate_connection_object_cache(storage, connection_id).await;
    }
}

/// Connection scope also covers qualified cross-database DDL and session USE.
/// Await before returning the SQL result; cache failures must not turn an
/// already committed database operation into an apparent execution failure.
pub(crate) async fn invalidate_connection_object_cache(storage: &Storage, connection_id: &str) {
    let connection = metadata_cache_segment(connection_id);
    for namespace in [OBJECT_METADATA_CACHE_PREFIX, OBJECT_DDL_CACHE_PREFIX] {
        let prefix = format!("{namespace}:{connection}:");
        if let Err(error) = storage.delete_schema_cache_prefix(&prefix).await {
            log::warn!(
                "failed to invalidate object cache: connection_id={connection_id} namespace={namespace} error={error}"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dameng_long_clob_update_does_not_build_a_recursive_metadata_ast() {
        let sql = format!(
            "/* importing */ UPDATE records SET body = {} WHERE id = 7;",
            vec!["TO_CLOB('x')"; 16_000].join("||")
        );
        assert!(sql.len() < 256 * 1024);
        std::thread::Builder::new()
            .stack_size(1024 * 1024)
            .spawn(move || {
                let dm = Some(DatabaseType::Dameng);
                assert!(!sql_may_change_object_metadata(&sql, dm));
                assert!(sql_may_change_object_metadata(&format!("{sql} ALTER TABLE records ADD n INT;"), dm));
                assert!(sql_may_change_object_metadata("UPDATE t SET x = 1; COMMIT;", dm));
            })
            .unwrap()
            .join()
            .unwrap();
    }

    #[test]
    fn ddl_schema_cache_classifies_scripts_without_changing_permissions() {
        for sql in [
            "ALTER TABLE users ADD COLUMN test4 INTEGER",
            "BEGIN; ALTER TABLE users ADD COLUMN test4 INTEGER; COMMIT;",
            "-- leading comment\nCOMMENT ON COLUMN users.test4 IS 'new'",
            "CREATE SOMETHING dialect_specific",
            "COMMIT",
            "END",
            "ROLLBACK",
            "ABORT",
        ] {
            assert!(sql_may_change_object_metadata(sql, Some(DatabaseType::Postgres)), "{sql}");
        }
        for sql in [
            "SELECT 'ALTER TABLE users'",
            "-- DROP TABLE users\nSELECT 1",
            "INSERT INTO users VALUES (1)",
            "UPDATE users SET id = 1",
            "DELETE FROM users",
            "BEGIN",
            "",
            "/* ALTER TABLE */",
        ] {
            assert!(!sql_may_change_object_metadata(sql, Some(DatabaseType::Postgres)), "{sql}");
        }
    }

    #[tokio::test]
    async fn ddl_schema_cache_encoding_and_connection_isolation() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let id = "conn:% 中文";
        assert_eq!(metadata_cache_segment(id), "conn%3A%25%20%E4%B8%AD%E6%96%87");
        let prefix = object_metadata_cache_prefix(id, "db% name");
        assert_eq!(prefix, "object-meta:v1:conn%3A%25%20%E4%B8%AD%E6%96%87:db%25%20name:");
        let removed = [
            format!("{prefix}public:users::backend-columns:"),
            format!("object-ddl:v1:{}:other-db:public:users::TABLE:", metadata_cache_segment(id)),
        ];
        let kept = format!("{}columns:", object_metadata_cache_prefix(&format!("{id}2"), "db% name"));
        for key in removed.iter().chain(std::iter::once(&kept)) {
            storage.save_schema_cache(key, &serde_json::json!([])).await.unwrap();
        }
        invalidate_connection_object_cache(&storage, id).await;
        for key in removed {
            assert!(storage.load_schema_cache(&key).await.unwrap().is_none());
        }
        assert!(storage.load_schema_cache(&kept).await.unwrap().is_some());
    }
}
