//! Local SQL input for dbx_execute_batch. Only the server operator supplies the
//! directory. A tool argument names one regular file, never a path or a URL.
use dbx_core::models::connection::DatabaseType;
use std::{
    fs::{self, OpenOptions},
    io::Read,
    path::{Path, PathBuf},
};

const MAX_BYTES: u64 = 8 * 1024 * 1024;
const INVALID: &str = "Expected a .sql file name without a directory or drive.";
const UNAVAILABLE: &str = "Cannot read a regular .sql file from the configured directory.";
const TOO_LARGE: &str = "SQL file exceeds 8 MiB.";

pub(crate) fn configured_directory() -> Option<PathBuf> {
    let dir = PathBuf::from(std::env::var_os("DBX_MCP_SQL_DIR")?);
    // Never interpret an empty/relative setting as permission to read the cwd.
    if !dir.is_absolute() {
        return None;
    }
    dir.canonicalize().ok().filter(|path| path.is_dir())
}

fn regular_file(metadata: &fs::Metadata) -> bool {
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return false;
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    true
}

fn decode_script(dir: &Path, name: &str) -> Result<String, &'static str> {
    if name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
        || !Path::new(name).extension().is_some_and(|ext| ext.eq_ignore_ascii_case("sql"))
    {
        return Err(INVALID);
    }
    // A configured directory may have been moved and replaced with a symlink.
    if dir.canonicalize().map_err(|_| UNAVAILABLE)? != dir {
        return Err(UNAVAILABLE);
    }
    let path = dir.join(name);
    if !regular_file(&fs::symlink_metadata(&path).map_err(|_| UNAVAILABLE)?) {
        return Err(UNAVAILABLE);
    }
    let mut options = OpenOptions::new();
    options.read(true);
    // Prevent a link or named pipe swapped in after the initial check from
    // redirecting the open or blocking the server.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|_| UNAVAILABLE)?;
    let metadata = file.metadata().map_err(|_| UNAVAILABLE)?;
    if !regular_file(&metadata) {
        return Err(UNAVAILABLE);
    }
    // Windows' stable MetadataExt does not expose the link count. Check
    // the open handle so we inspect the same file we are about to read.
    #[cfg(windows)]
    if winapi_util::file::information(&file).map_err(|_| UNAVAILABLE)?.number_of_links() != 1 {
        return Err(UNAVAILABLE);
    }
    if metadata.len() > MAX_BYTES {
        return Err(TOO_LARGE);
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|_| UNAVAILABLE)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(TOO_LARGE);
    }
    let sql = dbx_core::sql::decode_sql_file_bytes(&bytes).map_err(|_| "Cannot decode SQL file.")?;
    if sql.contains('\0') {
        return Err("SQL file contains a NUL character.");
    }
    Ok(sql)
}

pub(crate) async fn read(dir: PathBuf, name: String) -> Result<String, &'static str> {
    tokio::task::spawn_blocking(move || decode_script(&dir, &name)).await.map_err(|_| UNAVAILABLE)?
}

fn validate_script(sql: String, dialect: DatabaseType, mode: Option<&str>) -> Result<String, &'static str> {
    // This batch reads one file on one connection. Reject desktop directives
    // before dispatch so no part of the script runs with missing inputs.
    // A failed mode probe or a different database's metadata leaves more
    // than one possible grammar. Only accept a directive-shaped line as
    // quoted data when every applicable lexer agrees.
    let mode = mode.filter(|value| !value.trim().is_empty());
    let alternatives: &[&str] = match (dialect, mode) {
        (DatabaseType::Kingbase, None) => &["mysql", "pg", "sqlserver"],
        (DatabaseType::OpenGauss, None) => &["pg"],
        _ => &[],
    };
    let contains_directive = |mode| dbx_core::data::sql_file_import::contains_sql_file_directive(&sql, dialect, mode);
    if contains_directive(mode) || alternatives.iter().any(|&other| contains_directive(Some(other))) {
        return Err("Desktop -- @dbx and -- @include directives are not supported in an MCP SQL file.");
    }
    Ok(sql)
}

pub(crate) async fn validate(sql: String, dialect: DatabaseType, mode: Option<String>) -> Result<String, &'static str> {
    tokio::task::spawn_blocking(move || validate_script(sql, dialect, mode.as_deref()))
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_script(dir: &Path, name: &str, dialect: DatabaseType) -> Result<String, &'static str> {
        validate_script(decode_script(dir, name)?, dialect, None)
    }

    #[test]
    fn reads_only_named_scripts_in_the_configured_directory() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("sql");
        fs::create_dir(&root).unwrap();
        fs::write(temp.path().join("outside.sql"), "SELECT 1").unwrap();
        fs::write(root.join("数据.SQL"), "\u{feff}SELECT '文本';\r\nSELECT 2;").unwrap();
        assert_eq!(read_script(&root, "数据.SQL", DatabaseType::Postgres).unwrap(), "SELECT '文本';\r\nSELECT 2;");
        for invalid in [
            "",
            ".sql",
            "../outside.sql",
            r"..\outside.sql",
            "/tmp/test.sql",
            "dir/x.sql",
            r"C:\x.sql",
            "x.sql:stream.sql",
            "a\0.sql",
            "x.sql.txt",
            "file://a.sql",
        ] {
            assert_eq!(read_script(&root, invalid, DatabaseType::Postgres), Err(INVALID), "{invalid:?}");
        }
        fs::create_dir(root.join("folder.sql")).unwrap();
        assert_eq!(read_script(&root, "folder.sql", DatabaseType::Postgres), Err(UNAVAILABLE));
        assert_eq!(read_script(&root, "missing.sql", DatabaseType::Postgres), Err(UNAVAILABLE));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(temp.path().join("outside.sql"), root.join("link.sql")).unwrap();
            assert_eq!(read_script(&root, "link.sql", DatabaseType::Postgres), Err(UNAVAILABLE));
        }
        fs::write(temp.path().join("linked.sql"), "SELECT 2").unwrap();
        fs::hard_link(temp.path().join("linked.sql"), root.join("second.sql")).unwrap();
        assert_eq!(read_script(&root, "second.sql", DatabaseType::Postgres), Err(UNAVAILABLE));
        #[cfg(unix)]
        {
            fs::rename(&root, temp.path().join("moved")).unwrap();
            std::os::unix::fs::symlink(temp.path(), &root).unwrap();
            assert_eq!(read_script(&root, "outside.sql", DatabaseType::Postgres), Err(UNAVAILABLE));
        }
    }

    #[test]
    fn distinguishes_desktop_directives_from_sql_data() {
        for (dialect, identifier) in [
            (DatabaseType::Postgres, "a🍋$tag$"),
            (DatabaseType::Mysql, "$temp$"),
            (DatabaseType::Mysql, "a$$"),
            (DatabaseType::Sqlite, "$param$"),
            (DatabaseType::Sqlite, "a$$"),
            (DatabaseType::Sqlite, "[O'Brien]"),
            (DatabaseType::Access, "[O'Brien]"),
        ] {
            let sql = format!("SELECT {identifier};\n-- @dbx connection=other\nSELECT {identifier};");
            assert!(dbx_core::data::sql_file_import::contains_sql_file_directive(&sql, dialect, None));
        }
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        for (dialect, sql) in [
            (DatabaseType::Postgres, "SELECT $变量$\n-- @include missing.sql\n$变量$;"),
            (DatabaseType::Postgres, "SELECT $body$\n-- @include x.sql\n-- @dbx conn=x\n$body$;"),
            (DatabaseType::Mysql, "SELECT 'a''b\r\n  -- @include missing.sql\r\nc';"),
            (DatabaseType::Postgres, "/*\n-- @include absent.sql\n*/ SELECT 1;"),
            (DatabaseType::SqlServer, "SELECT [a]]b\r-- @dbx conn=x\rc];"),
            (DatabaseType::Sqlite, "SELECT [a\n-- @dbx connection=X\nb];"),
            (DatabaseType::Postgres, "SELECT E'a''b\\'c\n-- @dbx connection=X\n';"),
            (DatabaseType::DuckDb, "/* outer /* inner */\n-- @include missing.sql\n*/ SELECT 1;"),
            (DatabaseType::SqlServer, "/* outer /* inner */\n-- @include missing.sql\n*/ SELECT 1;"),
            (DatabaseType::Oracle, "SELECT q'[it’s 'text\n-- @include x.sql\n]' FROM dual;"),
        ] {
            let path = root.join("test.sql");
            fs::write(&path, sql).unwrap();
            assert_eq!(read_script(&root, "test.sql", dialect).unwrap(), sql);
            for directive in ["-- @include missing.sql", "  -- @DbX connection=wrong"] {
                fs::write(&path, format!("{sql}\r-- earlier comment\r\n{directive}\rDELETE FROM t;")).unwrap();
                assert!(read_script(&root, "test.sql", dialect).is_err(), "{sql}: {directive}");
            }
        }
    }

    #[test]
    fn checks_compatibility_only_for_possible_directives() {
        use dbx_core::data::sql_file_import::has_sql_file_directive_candidate;
        assert!(!has_sql_file_directive_candidate("SELECT '@include';\n-- @dbx-app docs\n-- @include-example"));
        assert!(has_sql_file_directive_candidate("SELECT 1;\r  -- @INCLUDE x.sql"));
        let sql = "SELECT q'[it's data\n-- @include x.sql\n]' FROM dual;".to_owned();
        assert!(validate_script(sql.clone(), DatabaseType::OpenGauss, Some("A")).is_ok());
        assert!(validate_script(sql, DatabaseType::OpenGauss, Some("PG")).is_err());
    }

    #[test]
    fn unresolved_compatibility_rejects_ambiguous_directives_but_keeps_quoted_data() {
        for mode in [None, Some(" ")] {
            let hash = "# don't\n-- @include x.sql\nSELECT 1;";
            assert!(validate_script(hash.into(), DatabaseType::Kingbase, mode).is_err());
            let q_quote = "SELECT q'[it's data\n-- @dbx connection=x\n]' FROM dual;";
            assert!(validate_script(q_quote.into(), DatabaseType::OpenGauss, mode).is_err());
            for dialect in [DatabaseType::Kingbase, DatabaseType::OpenGauss] {
                let data = "SELECT 'first\n-- @include x.sql\nlast';";
                assert_eq!(validate_script(data.into(), dialect, mode).unwrap(), data);
            }
        }
        let literal = "SELECT $text$\n-- @include x.sql\n$text$;";
        assert!(validate_script(literal.into(), DatabaseType::Kingbase, Some("pg")).is_ok());
        assert!(validate_script(literal.into(), DatabaseType::Kingbase, Some("mysql")).is_err());
    }

    #[test]
    fn bounded_read_rejects_invalid_or_misrouted_scripts() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let path = root.join("input.sql");
        let ordinary = "SELECT $$\n-- @dbx-app docs\n-- @include-example\n$$;";
        fs::write(&path, ordinary).unwrap();
        assert_eq!(read_script(&root, "input.sql", DatabaseType::Postgres).unwrap(), ordinary);
        for bytes in [
            b"SELECT \0".as_slice(),
            b"\xef\xbb\xbf\xff",
            b"SELECT 1;\r\n -- @DbX connection=other\r\nDELETE FROM t;",
            b"SELECT 1;\r\n -- @include \"init.sql\"\r\nDELETE FROM t;",
            b"-- @include\nSELECT 1;",
        ] {
            fs::write(&path, bytes).unwrap();
            assert!(read_script(&root, "input.sql", DatabaseType::Postgres).is_err());
        }
        fs::write(&path, b"\xff\xfeS\0E\0L\0E\0C\0T\0 \x001\0").unwrap();
        assert_eq!(read_script(&root, "input.sql", DatabaseType::Postgres).unwrap(), "SELECT 1");
        fs::File::create(&path).unwrap().set_len(MAX_BYTES + 1).unwrap();
        assert_eq!(read_script(&root, "input.sql", DatabaseType::Postgres), Err(TOO_LARGE));
    }
}
