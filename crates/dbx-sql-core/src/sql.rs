use serde::{Deserialize, Serialize};
use sqlparser::dialect::{Dialect, OracleDialect, SQLiteDialect};
use sqlparser::keywords::Keyword;
use sqlparser::tokenizer::{Token, Tokenizer};

use crate::models::connection::DatabaseType;

pub const MIN_FUZZY_FILTER_CHARS: usize = 2;

pub fn fuzzy_filter_enabled(filter: &str) -> bool {
    filter.trim().chars().count() >= MIN_FUZZY_FILTER_CHARS
}

pub fn fuzzy_subsequence_match(text: &str, filter: &str) -> bool {
    let filter = filter.trim().to_lowercase();
    if filter.is_empty() {
        return true;
    }

    let text = text.to_lowercase();
    let mut chars = text.chars();
    for needle in filter.chars() {
        if !chars.any(|candidate| candidate == needle) {
            return false;
        }
    }
    true
}

pub fn contains_or_fuzzy_match(text: &str, filter: &str) -> bool {
    let filter = filter.trim().to_lowercase();
    if filter.is_empty() {
        return true;
    }

    let text = text.to_lowercase();
    text.contains(&filter) || (fuzzy_filter_enabled(&filter) && fuzzy_subsequence_match(&text, &filter))
}

pub fn fuzzy_like_pattern_with_escape(value: &str, mut escape: impl FnMut(&str) -> String) -> String {
    let value = value.trim();
    if value.is_empty() {
        return "%%".to_string();
    }

    let mut pattern = String::with_capacity(value.len() * 2 + 2);
    pattern.push('%');
    for ch in value.chars() {
        pattern.push_str(&escape(&ch.to_string()));
        pattern.push('%');
    }
    pattern
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileRequest {
    pub execution_id: String,
    pub connection_id: String,
    pub database: String,
    /// Optional schema/session namespace for databases where it is distinct
    /// from the database used to establish the connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub file_path: String,
    pub continue_on_error: bool,
    /// Reuse a held manual transaction instead of committing through ordinary query execution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub txn_session_id: Option<String>,
    /// Disable autocommit on the native MySQL import session until its final COMMIT.
    #[serde(default)]
    pub mysql_disable_autocommit: bool,
    #[serde(default)]
    pub selected_tables: Option<Vec<dbx_types::sql_file::SqlFileTable>>,
    #[serde(default)]
    pub part_cooldown_ms: u64,
    /// Temporarily disable relational constraint enforcement across the entire
    /// target database for this import, and restore it on completion, error,
    /// or cancellation. The mechanism is engine-specific: MySQL-compatible
    /// connections toggle session-scoped `FOREIGN_KEY_CHECKS`; PostgreSQL-family
    /// connections (Postgres, GaussDB, openGauss) run `ALTER TABLE ... DISABLE
    /// TRIGGER ALL` / `ENABLE TRIGGER ALL` for every table; SQL Server runs
    /// `ALTER TABLE ... NOCHECK CONSTRAINT ALL` / `WITH NOCHECK CHECK CONSTRAINT
    /// ALL` for every table. Has no effect on other connection types. This does
    /// not bypass unique/primary-key violations on any engine — only foreign-key
    /// and (on PostgreSQL) other trigger-enforced constraints.
    #[serde(default)]
    pub skip_relational_constraints: bool,
    /// Whether the backend writes a JSONL failure log for this execution
    /// (dbx#11619). Absent in requests from older frontends, which must keep
    /// logging enabled, so the serde default is `true`.
    #[serde(default = "sql_file_failure_log_enabled_by_default")]
    pub failure_log_enabled: bool,
    /// Text encoding used to decode SQL files. `auto` preserves the historical
    /// BOM/UTF-8/GBK detection behavior.
    #[serde(default)]
    pub encoding: SqlFileEncoding,
    /// Explicitly allow desktop scripts to include SQL below the entry file's directory.
    #[serde(default)]
    pub resolve_includes: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum SqlFileEncoding {
    #[default]
    Auto,
    Utf8,
    Gbk,
    Windows1252,
    Utf16Le,
    Utf16Be,
}

impl SqlFileEncoding {
    pub fn to_encoding(self) -> Option<&'static encoding_rs::Encoding> {
        match self {
            Self::Auto => None,
            Self::Utf8 => Some(encoding_rs::UTF_8),
            Self::Gbk => Some(encoding_rs::GBK),
            Self::Windows1252 => Some(encoding_rs::WINDOWS_1252),
            Self::Utf16Le => Some(encoding_rs::UTF_16LE),
            Self::Utf16Be => Some(encoding_rs::UTF_16BE),
        }
    }
}

fn sql_file_failure_log_enabled_by_default() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFilePreview {
    pub file_name: String,
    pub file_path: String,
    pub size_bytes: u64,
    pub preview: String,
    pub can_execute_without_selected_database: bool,
    #[serde(default)]
    pub establishes_database_context: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_file_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_part_count: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SqlFileStatus {
    Started,
    Running,
    StatementDone,
    StatementFailed,
    Done,
    Error,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SqlFileStatementAction {
    Execute(String),
    Skip,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SqlFileImportStatementKind {
    Execute,
    Skip,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqlFileImportStatement {
    pub kind: SqlFileImportStatementKind,
    pub sql: String,
    pub source_sqls: Vec<String>,
    pub source_statement_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DollarQuotes {
    Disabled,
    Ascii,
    Postgres,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SqlDialectProfile {
    supports_hash_line_comments: bool,
    supports_slash_line_comments: bool,
    supports_clickhouse_hash_line_comments: bool,
    supports_backtick_identifiers: bool,
    supports_bracket_identifiers: bool,
    /// Whether `/* ... */` comments nest. PostgreSQL and SQL Server document
    /// nesting (`/* /* */ */` needs both closers, so commenting out a block that
    /// already contains a comment keeps the whole block commented); MySQL
    /// documents the opposite ("Nested comments are not supported, and are
    /// deprecated"). A non-nesting scan ends the comment at the inner `*/` and
    /// then hands the commented-out statements to the executor.
    supports_nested_block_comments: bool,
    /// Whether a backslash inside an ordinary `'...'` string escapes the next
    /// character, so `'it\'s'` stays one string.
    ///
    /// This defaults to the historical behaviour (escape) because several
    /// engines — MySQL and ClickHouse among them — do escape there, and the ones
    /// that do not are listed explicitly below. PostgreSQL and its forks are the
    /// engines this repository has evidence for: `standard_conforming_strings` is
    /// on by default, which is also why the generated PostgreSQL SQL writes
    /// newlines as `E'\n'` instead of `'\n'`.
    supports_backslash_escaped_quotes: bool,
    /// PostgreSQL escape string literals (`E'...'`), which keep backslash escapes
    /// even where ordinary `'...'` literals do not.
    supports_postgres_escape_strings: bool,
    /// Oracle alternative quoting: `q'[text]'`, `q'{text}'`, `q'(text)'`,
    /// `q'<text>'` or `q'XtextX'`. The literal exists so that an apostrophe does
    /// not end the string, so reading it as an ordinary `'...'` string ends the
    /// text early and splits the statement at a semicolon inside it.
    supports_oracle_q_quotes: bool,
    supports_oracle_plsql_blocks: bool,
    supports_oracle_style_routine_bodies: bool,
    supports_slash_line_block_delimiter: bool,
    supports_custom_delimiter_commands: bool,
    supports_mysql_routine_blocks: bool,
    dollar_quotes: DollarQuotes,
    supports_postgres_dollar_quoted_routines: bool,
    supports_hana_script_blocks: bool,
    supports_firebird_routine_blocks: bool,
    /// SQLite `CREATE TRIGGER ... BEGIN ...; END;`: the body's semicolons do not
    /// end the statement.
    supports_sqlite_trigger_blocks: bool,
    /// Whether DB2 SQL PL routines embed their body in the DDL text
    /// (`CREATE [OR REPLACE] PROCEDURE|FUNCTION|TRIGGER ... BEGIN ... END`), so every
    /// internal `;` stays inside the statement (see [`starts_with_db2_routine_block`]).
    supports_db2_routine_blocks: bool,
    supports_go_batch_separator: bool,
    keeps_sqlserver_module_batch_at_cursor: bool,
    /// Whether a top-level T-SQL control-flow batch (`IF`/`WHILE` with a block
    /// body or `ELSE`, or a top-level `BEGIN ... END` block) stays whole in the
    /// `;`-statement splitter. The SQL Server profile needs it because T-SQL
    /// does not end a block at a semicolon; the generic JDBC profile must not
    /// lose it, or the backend re-splits the TRY/CATCH batches the editor
    /// already kept together (#13514).
    keeps_sqlserver_control_flow_batches: bool,
    preserves_tdsql_leading_directives: bool,
    requires_whitespace_after_line_comment_dashes: bool,
    supports_psql_control_commands: bool,
    /// The line-terminated client command family, separate from psql controls.
    line_console_family: Option<crate::console_command::ConsoleCommandFamily>,
    supports_oracle_prompt_directive: bool,
}

impl Default for SqlDialectProfile {
    fn default() -> Self {
        Self {
            supports_hash_line_comments: false,
            supports_slash_line_comments: false,
            supports_clickhouse_hash_line_comments: false,
            supports_backtick_identifiers: true,
            supports_bracket_identifiers: false,
            supports_nested_block_comments: false,
            supports_oracle_q_quotes: false,
            supports_backslash_escaped_quotes: true,
            supports_postgres_escape_strings: false,
            supports_oracle_plsql_blocks: false,
            supports_oracle_style_routine_bodies: false,
            supports_slash_line_block_delimiter: false,
            supports_custom_delimiter_commands: true,
            supports_mysql_routine_blocks: false,
            dollar_quotes: DollarQuotes::Ascii,
            supports_postgres_dollar_quoted_routines: false,
            supports_hana_script_blocks: false,
            supports_firebird_routine_blocks: false,
            supports_sqlite_trigger_blocks: false,
            supports_db2_routine_blocks: false,
            supports_go_batch_separator: false,
            keeps_sqlserver_module_batch_at_cursor: false,
            keeps_sqlserver_control_flow_batches: false,
            preserves_tdsql_leading_directives: false,
            requires_whitespace_after_line_comment_dashes: false,
            supports_psql_control_commands: false,
            line_console_family: None,
            supports_oracle_prompt_directive: false,
        }
    }
}

impl SqlDialectProfile {
    fn for_database_type(db_type: DatabaseType) -> Self {
        if matches!(db_type, DatabaseType::Mysql) {
            return Self {
                preserves_tdsql_leading_directives: crate::tdsql_mysql::preserves_leading_directives_for_database_type(
                    db_type,
                ),
                ..Self::mysql_compatible()
            };
        }

        if matches!(db_type, DatabaseType::Gaussdb) {
            return Self::gaussdb();
        }

        if matches!(db_type, DatabaseType::Postgres | DatabaseType::OpenGauss) {
            return Self::postgres_family();
        }

        if matches!(db_type, DatabaseType::OceanbaseOracle) {
            return Self {
                supports_backtick_identifiers: false,
                dollar_quotes: DollarQuotes::Disabled,
                supports_custom_delimiter_commands: false,
                ..Self::oracle_like()
            };
        }

        if Self::is_oracle_like_database(db_type) {
            use crate::console_command::ConsoleCommandFamily::{Disql, SqlPlus};
            let line_console_family = match db_type {
                DatabaseType::Oracle | DatabaseType::Yashandb => Some(SqlPlus),
                DatabaseType::Dameng => Some(Disql),
                _ => None,
            };
            return Self { line_console_family, ..Self::oracle_like() };
        }

        if matches!(db_type, DatabaseType::SqlServer) {
            return Self::sql_server();
        }

        if matches!(db_type, DatabaseType::Db2) {
            // DB2 block comments nest; cursor extraction must skip the complete
            // leading comment before handing the query to the Explain gate.
            return Self { supports_nested_block_comments: true, supports_db2_routine_blocks: true, ..Self::default() };
        }

        if matches!(db_type, DatabaseType::ClickHouse) {
            return Self::clickhouse();
        }

        if Self::is_mysql_compatible_database(db_type) {
            return Self::mysql_compatible();
        }

        if matches!(db_type, DatabaseType::SapHana) {
            return Self::sap_hana();
        }

        if matches!(db_type, DatabaseType::Firebird) {
            return Self::firebird();
        }

        // These dialects share dollar-tag syntax with the editor's tagged
        // regions, independently of their backslash and comment rules.
        if matches!(db_type, DatabaseType::Redshift | DatabaseType::Questdb) {
            return Self {
                dollar_quotes: DollarQuotes::Postgres,
                supports_nested_block_comments: true,
                ..Self::default()
            };
        }

        if db_type == DatabaseType::DuckDb || Self::is_postgres_string_lexer_database(db_type) {
            return Self {
                supports_backslash_escaped_quotes: false,
                supports_nested_block_comments: true,
                dollar_quotes: DollarQuotes::Postgres,
                supports_postgres_escape_strings: true,
                ..Self::default()
            };
        }

        if matches!(db_type, DatabaseType::Jdbc | DatabaseType::Hive) {
            return Self { supports_oracle_style_routine_bodies: true, ..Self::default() };
        }

        if Self::is_sqlite_database(db_type) {
            // SQLite strings have no backslash escapes: '\' is a one-character literal.
            return Self {
                supports_backslash_escaped_quotes: false,
                // $param$ is a named SQLite parameter, not a string opener.
                dollar_quotes: DollarQuotes::Disabled,
                supports_sqlite_trigger_blocks: true,
                supports_bracket_identifiers: true,
                ..Self::default()
            };
        }

        if matches!(db_type, DatabaseType::Access) {
            return Self { supports_bracket_identifiers: true, ..Self::default() };
        }

        if matches!(db_type, DatabaseType::InfluxDb3) {
            return Self { supports_nested_block_comments: true, ..Self::default() };
        }

        Self::default()
    }

    /// PostgreSQL and the forks that inherit its string literal rules without
    /// inheriting the routine/delimiter handling of [`Self::postgres_family`].
    ///
    /// Redshift is deliberately absent: it descends from PostgreSQL 8.0, which
    /// predates `standard_conforming_strings` defaulting to `on`, so it keeps the
    /// historical behaviour until its own evidence shows otherwise.
    fn is_sqlite_database(db_type: DatabaseType) -> bool {
        matches!(
            db_type,
            DatabaseType::Sqlite | DatabaseType::Rqlite | DatabaseType::Turso | DatabaseType::CloudflareD1
        )
    }

    fn is_postgres_string_lexer_database(db_type: DatabaseType) -> bool {
        matches!(
            db_type,
            DatabaseType::Vastbase
                | DatabaseType::Kingbase
                | DatabaseType::Highgo
                | DatabaseType::Uxdb
                | DatabaseType::Gbase8c
                | DatabaseType::Kwdb
        )
    }

    // PostgreSQL accepts every high-bit byte in an unquoted identifier
    // or tag. A dollar sign inside such an identifier is not a quote.
    fn dollar_tag_can_follow(&self, previous: Option<char>) -> bool {
        // Profiles that accept ASCII tags also allow dollars within names.
        // For example Oracle's col$tag$ must not swallow a later directive.
        !previous.is_some_and(|ch| {
            is_identifier_continue_char(ch)
                || (self.dollar_quotes == DollarQuotes::Postgres && !ch.is_ascii())
                || (self.dollar_quotes == DollarQuotes::Ascii && ch == '#')
        })
    }

    fn dollar_tag_char(&self, ch: char, first: bool) -> bool {
        if self.dollar_quotes == DollarQuotes::Disabled {
            return false;
        }
        ch == '_'
            || ch.is_ascii_alphabetic()
            || ((!first || self.dollar_quotes == DollarQuotes::Ascii) && ch.is_ascii_digit())
            || (self.dollar_quotes == DollarQuotes::Postgres && !ch.is_ascii())
    }

    fn mysql_compatible() -> Self {
        Self {
            // MySQL accepts '$' in identifiers. DELIMITER is handled separately.
            dollar_quotes: DollarQuotes::Disabled,
            supports_hash_line_comments: true,
            supports_backslash_escaped_quotes: true,
            supports_mysql_routine_blocks: true,
            requires_whitespace_after_line_comment_dashes: true,
            ..Self::default()
        }
    }

    fn clickhouse() -> Self {
        Self {
            dollar_quotes: DollarQuotes::Postgres,
            // ClickHouse documents nested C-style blocks plus //, # and #! line comments.
            supports_nested_block_comments: true,
            supports_slash_line_comments: true,
            supports_clickhouse_hash_line_comments: true,
            ..Self::default()
        }
    }

    fn oracle_like() -> Self {
        Self {
            supports_backslash_escaped_quotes: false,
            supports_oracle_plsql_blocks: true,
            supports_oracle_q_quotes: true,
            supports_slash_line_block_delimiter: true,
            supports_oracle_prompt_directive: true,
            ..Self::default()
        }
    }

    /// PostgreSQL and openGauss, which are also the connection types users pick for a
    /// GaussDB/openGauss instance running in Oracle (A) compatibility mode. GaussDB PL/SQL
    /// bodies are Oracle-style (`CREATE PROCEDURE p AS DECLARE ... BEGIN ... END;`) and are
    /// terminated by a standalone `/` line, while the surrounding script syntax is still
    /// PostgreSQL, so the profile keeps those constructs whole without enabling the full
    /// Oracle PL/SQL dialect.
    fn postgres_family() -> Self {
        Self {
            supports_backslash_escaped_quotes: false,
            supports_nested_block_comments: true,
            supports_oracle_style_routine_bodies: true,
            dollar_quotes: DollarQuotes::Postgres,
            supports_postgres_escape_strings: true,
            supports_slash_line_block_delimiter: true,
            supports_psql_control_commands: true,
            ..Self::default()
        }
    }

    fn gaussdb() -> Self {
        Self {
            supports_backslash_escaped_quotes: false,
            supports_nested_block_comments: true,
            supports_postgres_dollar_quoted_routines: true,
            dollar_quotes: DollarQuotes::Postgres,
            supports_postgres_escape_strings: true,
            supports_psql_control_commands: true,
            ..Self::oracle_like()
        }
    }

    // A doubled quote continues the same literal, even between chunks.
    // In particular the second quote must not discard PostgreSQL's E prefix.
    fn string_escapes(self, prefix: &str, previous: bool) -> bool {
        self.supports_backslash_escaped_quotes
            || (self.supports_postgres_escape_strings
                && if prefix.ends_with('\'') { previous } else { ends_with_escape_string_prefix(prefix) })
    }

    fn sql_server() -> Self {
        Self {
            supports_go_batch_separator: true,
            supports_bracket_identifiers: true,
            keeps_sqlserver_module_batch_at_cursor: true,
            keeps_sqlserver_control_flow_batches: true,
            supports_nested_block_comments: true,
            // T-SQL escapes a quote only by doubling it (`'it''s'`); a backslash
            // is an ordinary character, so `'C:\temp\'` is a complete string.
            supports_backslash_escaped_quotes: false,
            ..Self::default()
        }
    }

    fn sap_hana() -> Self {
        Self { supports_hana_script_blocks: true, ..Self::default() }
    }

    fn firebird() -> Self {
        Self {
            supports_backslash_escaped_quotes: false,
            supports_firebird_routine_blocks: true,
            supports_oracle_q_quotes: true,
            dollar_quotes: DollarQuotes::Disabled,
            ..Self::default()
        }
    }

    fn is_mysql_compatible_database(db_type: DatabaseType) -> bool {
        matches!(
            db_type,
            DatabaseType::Mysql
                | DatabaseType::Doris
                | DatabaseType::StarRocks
                | DatabaseType::ManticoreSearch
                | DatabaseType::Goldendb
                | DatabaseType::Gbase
        )
    }

    fn is_oracle_like_database(db_type: DatabaseType) -> bool {
        matches!(
            db_type,
            DatabaseType::Oracle
                | DatabaseType::Dameng
                | DatabaseType::Gaussdb
                | DatabaseType::Yashandb
                | DatabaseType::Oscar
                | DatabaseType::OceanbaseOracle
                | DatabaseType::Xugu
                // ArgoDB (Transwarp fork of Hive/Inceptor) ships a PL/SQL-compatible procedure
                // language: `CREATE [OR REPLACE] PROCEDURE ... IS BEGIN ... END;`. Treat it like
                // Oracle for statement splitting so semicolons inside the procedure body are not
                // misinterpreted as client-side statement terminators.
                | DatabaseType::Argo
                | DatabaseType::Transwarp
        )
    }
}

/// Which console client family the database's script syntax uses: Oracle
/// SQL*Plus / YashanDB yasql / DM8 disql, or PostgreSQL psql commands. Single
/// gate for the splitter and the executor: both must answer this question the
/// same way. MySQL and SQL Server are deliberately absent — their console
/// syntax (`DESC`, `SHOW`, `USE`, `DELIMITER`, `\G`, `GO`) is server-side SQL
/// or already handled by dedicated splitter rules.
pub fn console_command_family_for_database(
    db_type: DatabaseType,
) -> Option<crate::console_command::ConsoleCommandFamily> {
    let profile = SqlDialectProfile::for_database_type(db_type);
    if let Some(family) = profile.line_console_family {
        Some(family)
    } else if profile.supports_psql_control_commands {
        Some(crate::console_command::ConsoleCommandFamily::Psql)
    } else {
        None
    }
}

/// Use the same ordered JDBC evidence as the editor for SQL file parsing.
/// This never changes the connection or driver used to execute a statement.
pub fn sql_file_parsing_dialect(
    config: &crate::models::connection::ConnectionConfig,
    resolved: DatabaseType,
) -> DatabaseType {
    use crate::models::connection::{jdbc_dialect_hint, JdbcDialectHint};
    use regex::Regex;
    use std::sync::LazyLock;
    use DatabaseType::*;

    if config.db_type != Jdbc {
        return resolved;
    }
    let profile = config.driver_profile.as_deref().unwrap_or_default().trim();
    // Old GBase 8s connections can carry a GBase 8a URL.
    if profile.eq_ignore_ascii_case("gbase8s") {
        return Jdbc;
    }
    match jdbc_dialect_hint(config) {
        Some(JdbcDialectHint::OceanbaseOracle) => return OceanbaseOracle,
        Some(JdbcDialectHint::Redshift) => return Redshift,
        Some(JdbcDialectHint::Oracle) => return Oracle,
        None => {}
    }

    let info = config.database_info.as_ref();
    let product = info.and_then(|i| i.product_name.as_deref()).unwrap_or_default().trim();
    let class = config.jdbc_driver_class.as_deref().unwrap_or_default().trim();
    let url = config.connection_string.as_deref().unwrap_or_default().trim();
    let hidden_url = url.is_empty() || url.starts_with("__DBX_SAVED_CREDENTIAL__:");
    static REDSHIFT_CLASS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^com\.amazon\.redshift(?:\.jdbc(?:4[012])?)?\.driver$").unwrap());
    static REDSHIFT_JAR: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)(?:^|[\\/])redshift-?jdbc(?:4[012])?(?:-[a-zA-Z0-9_.-]+)?\.jar$").unwrap());
    static REDSHIFT_PRODUCT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(?:amazon\s+)?redshift$").unwrap());
    if hidden_url
        && (REDSHIFT_PRODUCT.is_match(product)
            || REDSHIFT_CLASS.is_match(class)
            || (class.is_empty() && config.jdbc_driver_paths.iter().any(|p| REDSHIFT_JAR.is_match(p))))
    {
        return Redshift;
    }

    // Test each rule against all fields before trying the next rule. For
    // example, a PostgreSQL profile wins over H2, but not over Phoenix.
    #[derive(serde::Deserialize)]
    struct Rule {
        #[serde(rename = "type")]
        dialect: DatabaseType,
        pattern: String,
    }
    static RULES: LazyLock<Vec<(Regex, DatabaseType)>> = LazyLock::new(|| {
        serde_json::from_str::<Vec<Rule>>(include_str!("../assets/jdbc-dialect-rules.json"))
            .expect("valid JDBC dialect rules")
            .into_iter()
            .map(|rule| {
                // JS word boundaries and decimal digits use ASCII, even for Chinese labels.
                let source = rule.pattern.replace(r"\b", r"(?-u:\b)").replace(r"\d", "[0-9]");
                let pattern = Regex::new(&format!("(?i){source}")).expect("valid JDBC pattern");
                (pattern, rule.dialect)
            })
            .collect()
    });
    let identity = [config.driver_profile.as_deref(), config.driver_label.as_deref(), Some(product)];
    let metadata = [config.driver_profile.as_deref(), config.driver_label.as_deref(), Some(class)]
        .into_iter()
        .flatten()
        .chain(config.jdbc_driver_paths.iter().map(String::as_str))
        .chain(
            [
                Some(product),
                info.and_then(|i| i.server_comment.as_deref()),
                info.and_then(|i| i.driver_name.as_deref()),
            ]
            .into_iter()
            .flatten(),
        )
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let match_dialect = |url: &str| {
        let fields = format!("{metadata}\n{url}");
        RULES.iter().find(|(pattern, _)| pattern.is_match(&fields)).map(|(_, db)| *db)
    };
    let mut dialect = match_dialect(url);
    if dialect == Some(Dameng) && !hidden_url {
        // A database named "dameng" does not identify the driver. Retain the
        // subprotocol and all independent driver evidence, as in the editor.
        let subprotocol = url.split_once(':').and_then(|(scheme, rest)| {
            if !scheme.eq_ignore_ascii_case("jdbc") {
                return None;
            }
            let (driver, _) = rest.split_once(':')?;
            Some(&url[..scheme.len() + driver.len() + 2])
        });
        dialect = match_dialect(subprotocol.unwrap_or_default());
    }
    if let Some(db) = dialect.filter(|db| *db != Jdbc) {
        return db;
    }

    // ASE is a syntax choice only, and only explicit identity fields
    // count. A driver directory called "ase" is not evidence of T-SQL.
    static ASE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)(?:^|[\s_-])ase(?:$|[\s_-])|(?-u:\b)sap[\s_-]+ase(?-u:\b)|(?-u:\b)adaptive server enterprise(?-u:\b)",
        )
        .unwrap()
    });
    let explicit_identity = identity.into_iter().flatten().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n");
    if ASE.is_match(&explicit_identity) {
        return SqlServer;
    }
    // The file planner also recognizes a Dameng profile without a visible URL.
    static DM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(?:dm[0-9]*|dm6-custom)$").unwrap());
    if hidden_url && DM.is_match(profile) {
        return Dameng;
    }
    // Like ASE, jTDS Sybase uses T-SQL syntax without changing the driver.
    // The editor may only see the driver class when the URL is redacted.
    let jtds_sybase = url.get(.."jdbc:jtds:sybase:".len()).is_some_and(|s| s.eq_ignore_ascii_case("jdbc:jtds:sybase:"));
    if dialect.is_none()
        && (hidden_url || jtds_sybase)
        && class.eq_ignore_ascii_case("net.sourceforge.jtds.jdbc.Driver")
    {
        return SqlServer;
    }
    // Only fall back to the backend driver resolver when the editor had
    // no match. A recognized generic profile (Phoenix) must remain generic.
    dialect.unwrap_or(resolved)
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SqlParsingOptions {
    profile: SqlDialectProfile,
    /// Command-console submissions keep SQL*Plus/DM8 `PROMPT` lines as client
    /// commands that yield output instead of skipping them as script directives.
    console_commands: bool,
}

impl SqlParsingOptions {
    pub fn for_database_type(db_type: DatabaseType) -> Self {
        Self::from_profile(SqlDialectProfile::for_database_type(db_type))
    }

    pub fn with_console_commands(mut self) -> Self {
        self.console_commands = true;
        self
    }

    pub fn for_database_type_and_syntax_dialect(db_type: DatabaseType, syntax_dialect: Option<&str>) -> Self {
        if db_type == DatabaseType::Jdbc {
            let profile = match syntax_dialect.map(str::trim).map(|dialect| dialect.to_ascii_lowercase()).as_deref() {
                Some("mysql") => Some(SqlDialectProfile::mysql_compatible()),
                Some("postgres") => Some(SqlDialectProfile::postgres_family()),
                Some("sqlserver") => Some(SqlDialectProfile::sql_server()),
                Some("oracle") => Some(SqlDialectProfile::oracle_like()),
                Some("clickhouse") => Some(SqlDialectProfile::clickhouse()),
                _ => None,
            };
            if let Some(profile) = profile {
                return Self::from_profile(profile);
            }
        }
        Self::for_database_type(db_type)
    }

    pub fn for_database_type_and_compatibility(db_type: DatabaseType, compatibility_mode: Option<&str>) -> Self {
        if db_type == DatabaseType::Kingbase {
            let mode = compatibility_mode.unwrap_or_default().trim().to_ascii_lowercase();
            return Self::from_profile(match mode.as_str() {
                "mysql" => SqlDialectProfile::mysql_compatible(),
                "sqlserver" => SqlDialectProfile::sql_server(),
                "pg" | "postgres" | "postgresql" => SqlDialectProfile::postgres_family(),
                // Preserve PL/SQL blocks while mode detection is unavailable;
                // the GaussDB profile also preserves dollar-quoted routines.
                _ => SqlDialectProfile::gaussdb(),
            });
        }
        if db_type == DatabaseType::OpenGauss {
            return match compatibility_mode.map(str::trim) {
                // openGauss stores package specs/bodies as PL/SQL regardless of
                // mode, and A mode is the only mode where the catalog reports
                // them as packages. Any mode other than A keeps the PostgreSQL
                // statement splitter.
                Some(mode) if mode.eq_ignore_ascii_case("A") => Self::from_profile(SqlDialectProfile::gaussdb()),
                Some(_) => Self::for_database_type(db_type),
                // Unknown mode: the compatibility probe failed or the pool was
                // unavailable. Falling back to the plain PostgreSQL profile would
                // split an A-mode package body on its inner semicolons into
                // fragments that the caller may then execute individually, so the
                // conservative PL/SQL-capable profile is used instead.
                None => Self::from_profile(SqlDialectProfile::gaussdb()),
            };
        }
        Self::for_database_type(db_type)
    }

    pub fn mysql_compatible() -> Self {
        Self::from_profile(SqlDialectProfile::mysql_compatible())
    }

    fn from_profile(profile: SqlDialectProfile) -> Self {
        Self { profile, console_commands: false }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileProgress {
    pub execution_id: String,
    pub status: SqlFileStatus,
    pub statement_index: usize,
    pub success_count: usize,
    pub failure_count: usize,
    pub affected_rows: u64,
    pub elapsed_ms: u128,
    pub statement_summary: String,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_read: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<SqlFilePhase>,
    /// When processing multiple files, the 0-based index of the current file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_index: Option<usize>,
    /// When processing multiple files, the name of the current file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    /// Full source SQL behind a `StatementFailed` event, used by the backend to
    /// write the failure log. It is deliberately never serialized: the frontend
    /// only ever needs the 120-char summary, and shipping every failing statement
    /// over IPC would bloat the progress stream it already throttles.
    #[serde(skip)]
    #[serde(default)]
    pub failure_sql: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SqlFilePhase {
    Preparing,
    Reading,
    Executing,
}

pub fn decode_sql_file_bytes(bytes: &[u8]) -> Result<String, String> {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return std::str::from_utf8(&bytes[3..]).map(|text| text.to_string()).map_err(|_| sql_file_encoding_error());
    }

    if bytes.starts_with(&[0xFF, 0xFE]) {
        return decode_sql_file_with_encoding(&bytes[2..], encoding_rs::UTF_16LE);
    }

    if bytes.starts_with(&[0xFE, 0xFF]) {
        return decode_sql_file_with_encoding(&bytes[2..], encoding_rs::UTF_16BE);
    }

    if let Ok(text) = std::str::from_utf8(bytes) {
        return Ok(text.strip_prefix('\u{feff}').unwrap_or(text).to_string());
    }

    decode_sql_file_with_encoding(bytes, encoding_rs::GBK)
}

/// Decode an SQL/text file using an explicit user-selected encoding.
pub fn decode_sql_file_bytes_with_encoding(bytes: &[u8], encoding: &str) -> Result<String, String> {
    match encoding {
        "utf8" => {
            decode_sql_file_with_encoding(bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes), encoding_rs::UTF_8)
        }
        "utf8Bom" => {
            let payload = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
            decode_sql_file_with_encoding(payload, encoding_rs::UTF_8)
        }
        "utf16le" => {
            decode_sql_file_with_encoding(bytes.strip_prefix(&[0xFF, 0xFE]).unwrap_or(bytes), encoding_rs::UTF_16LE)
        }
        "utf16be" => {
            decode_sql_file_with_encoding(bytes.strip_prefix(&[0xFE, 0xFF]).unwrap_or(bytes), encoding_rs::UTF_16BE)
        }
        "gbk" => decode_sql_file_with_encoding(bytes, encoding_rs::GBK),
        "auto" | "" => decode_sql_file_bytes(bytes),
        _ => Err(format!("Unsupported SQL file encoding: {encoding}")),
    }
}

/// Encode editor text for an explicit file encoding. The returned bytes include
/// a BOM for UTF-8 BOM and UTF-16 variants.
pub fn encode_sql_file_text(content: &str, encoding: &str) -> Result<Vec<u8>, String> {
    if encoding == "utf16le" || encoding == "utf16be" {
        let mut bytes = if encoding == "utf16le" { vec![0xFF, 0xFE] } else { vec![0xFE, 0xFF] };
        for unit in content.encode_utf16() {
            bytes.extend_from_slice(&if encoding == "utf16le" { unit.to_le_bytes() } else { unit.to_be_bytes() });
        }
        return Ok(bytes);
    }
    let (encoded, _, had_errors) = match encoding {
        "utf8" | "auto" | "" => encoding_rs::UTF_8.encode(content),
        "utf8Bom" => encoding_rs::UTF_8.encode(content),
        "gbk" => encoding_rs::GBK.encode(content),
        _ => return Err(format!("Unsupported SQL file encoding: {encoding}")),
    };
    if had_errors {
        return Err(sql_file_encoding_error());
    }
    let mut bytes = encoded.into_owned();
    if encoding == "utf8Bom" {
        bytes.splice(0..0, [0xEF, 0xBB, 0xBF]);
    }
    Ok(bytes)
}

fn decode_sql_file_with_encoding(bytes: &[u8], encoding: &'static encoding_rs::Encoding) -> Result<String, String> {
    let (text, had_errors) = encoding.decode_without_bom_handling(bytes);
    if had_errors {
        return Err(sql_file_encoding_error());
    }
    Ok(text.into_owned())
}

fn sql_file_encoding_error() -> String {
    "Unsupported SQL file encoding. Save the file as UTF-8, UTF-8 with BOM, UTF-16 with BOM, or GBK, then try again."
        .to_string()
}

/// Whether a `--` sequence starts a line comment. MySQL (and MySQL-wire-compatible
/// dialects) requires the second dash to be followed by whitespace, a control character,
/// or end-of-input —
/// `5--1` is subtraction (`5 - -1`), not a comment. Other dialects (Postgres, Oracle/DM,
/// SQL Server, ...) treat `--` as a comment opener unconditionally.
fn dash_dash_starts_line_comment(profile: SqlDialectProfile, char_after_dashes: Option<char>) -> bool {
    if !profile.requires_whitespace_after_line_comment_dashes {
        return true;
    }
    char_after_dashes.is_none_or(|ch| ch.is_whitespace() || ch.is_control())
}

/// Whether the text ends with an XML/HTML character reference whose closing `;`
/// is about to be scanned. MyBatis XML writes comparison operators as `&gt;=`
/// / `&lt;=`, and that `;` must not be read as a statement terminator (#11699).
/// Only the five predefined XML names (`lt`, `gt`, `amp`, `quot`, `apos`) plus
/// numeric references (`&#39;`, `&#x27;`) are recognized, so a plain bitwise
/// `a&b;` still splits at its real terminator. Mirrors
/// `isXmlEntityReferenceSemicolon` in the editor splitter
/// (`apps/desktop/src/lib/sql/sqlStatementRanges.ts`); keep both in sync.
fn ends_with_xml_entity_reference(buffer: &str) -> bool {
    let bytes = buffer.as_bytes();
    let mut start = bytes.len();
    while start > 0 && bytes[start - 1].is_ascii_alphanumeric() {
        start -= 1;
    }
    if start > 0 && bytes[start - 1] == b'#' {
        start -= 1;
    }
    if start == 0 || bytes[start - 1] != b'&' {
        return false;
    }
    let name = &buffer[start..];
    if let Some(hex) = name.strip_prefix("#x").or_else(|| name.strip_prefix("#X")) {
        return !hex.is_empty() && hex.bytes().all(|byte| byte.is_ascii_hexdigit());
    }
    if let Some(digits) = name.strip_prefix('#') {
        return !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit());
    }
    matches!(name, "lt" | "gt" | "amp" | "quot" | "apos")
}

/// Tracks an Oracle `q'...'` or `nq'...'` literal across characters, so a semicolon inside its
/// text never splits the statement.
#[derive(Default, Clone, Copy)]
struct OracleQQuoteState {
    awaiting_delimiter: bool,
    closer: Option<char>,
}

impl OracleQQuoteState {
    fn is_open(&self) -> bool {
        self.awaiting_delimiter || self.closer.is_some()
    }

    /// Consumes one character of an open literal; `previous` is the character
    /// before it, as tracked by the caller.
    fn consume(&mut self, ch: char, previous: Option<char>) {
        if self.awaiting_delimiter {
            self.closer = oracle_q_quote_closer(ch);
            self.awaiting_delimiter = false;
        } else if let Some(closer) = self.closer {
            if previous == Some(closer) && ch == '\'' {
                self.closer = None;
            }
        }
    }
}

// A closing bracket ends an identifier unless immediately followed by
// another bracket. Remember the close even at the end of a decoder chunk.
#[derive(Default, Clone, Copy, Debug)]
enum BracketIdentifier {
    #[default]
    Outside,
    Open,
    Closed,
}

impl BracketIdentifier {
    fn consume(&mut self, ch: char) -> bool {
        *self = match (*self, ch) {
            (Self::Open, ']') => Self::Closed,
            (Self::Open, _) | (Self::Closed, ']') | (_, '[') => Self::Open,
            _ => Self::Outside,
        };
        !matches!(self, Self::Outside)
    }
}

/// Streaming state for a standalone Oracle SQL*Plus `PROMPT [text]` directive line.
enum OraclePromptLineState {
    /// Accumulating a prefix of `"prompt"` (up to 6 ASCII characters) until
    /// whitespace, newline, or EOF confirms the directive — or another character
    /// proves this line is ordinary SQL and replays the prefix.
    MatchingPrefix(String),
    /// Confirmed `PROMPT` directive line: discarding display text until `\n`.
    SkippingLine,
}

#[derive(Default)]
pub struct SqlStatementSplitter {
    buffer: String,
    in_single_quote: bool,
    /// Whether the open `'...'` literal reads a backslash as escaping the next
    /// character: MySQL strings always do, PostgreSQL only inside `E'...'`.
    single_quote_escape_string: bool,
    in_double_quote: bool,
    in_backtick: bool,
    bracket: BracketIdentifier,
    in_line_comment: bool,
    /// Depth of the open `/* ... */` comment. Engines that nest block comments
    /// increment it for every inner `/*`, so the inner `*/` does not end the
    /// comment and hand commented-out statements to the executor.
    block_comment_depth: usize,
    // Offsets in the current statement survive decoder and ZIP-part boundaries.
    // A complete tag is also its own closing pattern, excluding the opener.
    pending_dollar_tag_start: Option<usize>,
    dollar_quote_tag: Option<std::ops::Range<usize>>,
    postgres_dollar_quoted_routine: bool,
    previous: Option<char>,
    pending_mysql_line_comment_dashes: bool,
    dash_comment_start: Option<usize>,
    saw_connection_directive: bool,
    /// Open Oracle `q'...'` literal, if any.
    oracle_q_quote: OracleQQuoteState,
    /// PL/SQL block state of the buffered statement, advanced at each `;`.
    oracle_block: OraclePlSqlBlockTracker,
    /// DB2 SQL PL block state of the buffered statement, advanced at each `;`.
    db2_block: Db2RoutineBlockTracker,
    custom_delimiter: Option<String>,
    stop_on_error: bool,
    pending_psql_command: Option<String>,
    pending_console_line: Option<String>,
    oracle_prompt_state: Option<OraclePromptLineState>,
    /// Whether any non-horizontal-whitespace character has been seen on the
    /// current physical line (survives mid-line buffer clears after `;`).
    line_has_content: bool,
    /// Cached executable-SQL prefix check for `buffer` so line-start directives
    /// stay O(N) across large PL/SQL package bodies and long comment preambles.
    buffer_has_executable_sql: bool,
    buffer_checked_len: usize,
    /// Cached once the current SQL Server buffer is known to be a DECLARE batch;
    /// avoids re-tokenizing a growing batch at every following semicolon.
    sqlserver_declare_batch: bool,
    options: SqlParsingOptions,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqlStatementWithControl {
    pub sql: String,
    pub stop_on_error: bool,
}

/// The editor reserves the @dbx word in dash comments, including malformed
/// directives. Call only after the dialect lexer has identified a real comment.
pub fn is_dbx_directive_body(body: impl Iterator<Item = char>) -> bool {
    let mut body = body.skip_while(|&ch| matches!(ch, ' ' | '\t'));
    "@dbx".chars().all(|expected| body.next().is_some_and(|ch| ch.eq_ignore_ascii_case(&expected)))
        && !body.next().is_some_and(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

impl SqlStatementSplitter {
    // MySQL treats "--@" as subtraction, but the editor reserves even
    // malformed --@dbx markers. Wait for a word boundary, including EOF,
    // without changing how the statement splitter reads the arithmetic.
    fn ends_with_mysql_marker(&self) -> bool {
        self.options.profile.requires_whitespace_after_line_comment_dashes
            && matches!(self.previous, Some('x' | 'X'))
            && self.buffer.as_bytes().last_chunk::<6>().is_some_and(|b| b.eq_ignore_ascii_case(b"--@dbx"))
    }

    /// Keep the start offset across decoder chunks. An unterminated last line
    /// is only classified at EOF, so a split "@dbx_example" stays a comment.
    pub fn has_connection_directive(&self, eof: bool) -> bool {
        self.saw_connection_directive
            || (eof && self.can_start_file_directive() && self.ends_with_mysql_marker())
            || (eof && self.dash_comment_start.is_some_and(|start| is_dbx_directive_body(self.buffer[start..].chars())))
    }

    pub fn with_options(options: SqlParsingOptions) -> Self {
        Self { options, ..Self::default() }
    }

    /// A whole-line file directive must not be interpreted inside SQL text.
    pub fn can_start_file_directive(&self) -> bool {
        !self.in_single_quote
            && !self.in_double_quote
            && !self.in_backtick
            && !matches!(self.bracket, BracketIdentifier::Open)
            && !self.in_line_comment
            && self.block_comment_depth == 0
            && self.dollar_quote_tag.is_none()
            && !self.oracle_q_quote.is_open()
            && self.pending_psql_command.is_none()
            && self.oracle_prompt_state.is_none()
    }

    pub fn is_at_file_directive_boundary(&self) -> bool {
        self.can_start_file_directive() && !has_executable_sql_with_options(&self.buffer, self.options)
    }

    pub fn push_chunk(&mut self, chunk: &str) -> Vec<String> {
        self.push_chunk_with_control(chunk).into_iter().map(|statement| statement.sql).collect()
    }

    pub fn push_chunk_with_control(&mut self, chunk: &str) -> Vec<SqlStatementWithControl> {
        let mut statements = Vec::new();
        let chars = chunk.chars().collect::<Vec<_>>();
        let mut i = 0;

        if self.pending_mysql_line_comment_dashes {
            if let Some(first) = chars.first().copied() {
                self.in_line_comment = dash_dash_starts_line_comment(self.options.profile, Some(first));
                if self.in_line_comment {
                    self.dash_comment_start = Some(self.buffer.len());
                }
                self.pending_mysql_line_comment_dashes = false;
            }
        }

        while i < chars.len() {
            if self.oracle_prompt_state.is_some() {
                if self.step_oracle_prompt_state(chars[i], &mut statements) {
                    i += 1;
                }
                continue;
            }
            if let Some(command) = &mut self.pending_psql_command {
                let ch = chars[i];
                command.push(ch);
                if ch == '\n' {
                    self.finish_psql_command(&mut statements);
                    self.line_has_content = false;
                }
                i += 1;
                continue;
            }
            // A captured console command line consumes everything up to and
            // including the newline literally, so `;`, quotes and comment
            // markers in command text (`PROMPT a;b`) never re-enter the SQL
            // scanner.
            if let Some(line) = &mut self.pending_console_line {
                let ch = chars[i];
                line.push(ch);
                if ch == '\n' {
                    self.finish_console_line(&mut statements);
                }
                i += 1;
                continue;
            }
            // SQL*Plus `PROMPT [text]` is a client-side display directive valid only at
            // the start of a line between SQL statements. Consume the whole line raw so
            // quotes, semicolons, or comment markers inside display text never corrupt
            // the SQL scanner state.
            if self.options.profile.supports_oracle_prompt_directive
                && !self.options.console_commands
                && !self.line_has_content
                && self.custom_delimiter.is_none()
                && matches!(chars[i], 'p' | 'P')
                && self.can_start_file_directive()
                && !self.current_buffer_has_executable_sql()
            {
                self.oracle_prompt_state = Some(OraclePromptLineState::MatchingPrefix(chars[i].to_string()));
                self.line_has_content = true;
                i += 1;
                continue;
            }
            // A psql command consumes the whole line, including quotes, comment
            // markers and semicolons in display text. Buffer it across chunks
            // before letting the SQL scanner interpret those characters.
            if self.options.profile.supports_psql_control_commands
                && chars[i] == '\\'
                && !self.in_single_quote
                && !self.in_double_quote
                && !self.in_backtick
                && !self.in_line_comment
                && self.block_comment_depth == 0
                && self.dollar_quote_tag.is_none()
                && !self.line_has_content
            {
                self.pending_psql_command = Some(String::from("\\"));
                self.line_has_content = true;
                i += 1;
                continue;
            }
            if let Some(tag) = &self.dollar_quote_tag {
                let ch = chars[i];
                self.buffer.push(ch);
                if ch == '$' && self.buffer[tag.end..].ends_with(&self.buffer[tag.clone()]) {
                    self.dollar_quote_tag = None;
                }
                self.previous = Some(ch);
                self.update_line_start(ch);
                i += 1;
                continue;
            }

            let ch = chars[i];
            let next = chars.get(i + 1).copied();

            if self.ends_with_mysql_marker()
                && self.can_start_file_directive()
                && !(ch.is_ascii_alphanumeric() || ch == '_')
            {
                self.saw_connection_directive = true;
            }
            if self.in_line_comment {
                self.buffer.push(ch);
                if ch == '\n' {
                    self.saw_connection_directive = self.has_connection_directive(true);
                    self.dash_comment_start = None;
                    self.in_line_comment = false;
                }
                self.previous = Some(ch);
                self.update_line_start(ch);
                i += 1;
                continue;
            }

            if self.block_comment_depth > 0 {
                self.buffer.push(ch);
                if self.options.profile.supports_nested_block_comments && self.previous == Some('/') && ch == '*' {
                    self.block_comment_depth += 1;
                    // A nested opener's asterisk must not pair with a following slash as a close.
                    self.previous = None;
                    self.update_line_start(ch);
                    i += 1;
                    continue;
                } else if self.previous == Some('*') && ch == '/' {
                    self.block_comment_depth -= 1;
                    // Even a nested closer must not reuse its slash to open another comment.
                    self.previous = None;
                    self.update_line_start(ch);
                    i += 1;
                    continue;
                }
                self.previous = Some(ch);
                self.update_line_start(ch);
                i += 1;
                continue;
            }

            if self.oracle_q_quote.is_open() {
                self.oracle_q_quote.consume(ch, self.previous);
                self.buffer.push(ch);
                self.previous = Some(ch);
                self.update_line_start(ch);
                i += 1;
                continue;
            }

            if !self.in_single_quote && !self.in_double_quote && !self.in_backtick {
                if self.options.profile.supports_bracket_identifiers && self.bracket.consume(ch) {
                    self.buffer.push(ch);
                    self.previous = Some(ch);
                    self.update_line_start(ch);
                    i += 1;
                    continue;
                }
                // A $tag$ may straddle any number of chunks. Accumulate a
                // possible tag in the regular buffer so $1 and identifiers
                // containing '$' remain ordinary SQL when no tag opens.
                if self.options.profile.dollar_quotes != DollarQuotes::Disabled && self.custom_delimiter.is_none() {
                    if let Some(start) = self.pending_dollar_tag_start.take() {
                        if ch == '$' && !self.on_delimiter_line() {
                            if self.options.profile.supports_postgres_dollar_quoted_routines
                                && starts_with_postgres_dollar_quoted_routine_prefix(&self.buffer[..start])
                            {
                                self.postgres_dollar_quoted_routine = true;
                            }
                            self.buffer.push(ch);
                            self.dollar_quote_tag = Some(start..self.buffer.len());
                            self.previous = Some(ch);
                            self.line_has_content = true;
                            i += 1;
                            continue;
                        }
                        if self.options.profile.dollar_tag_char(ch, self.buffer.len() == start + 1) {
                            self.pending_dollar_tag_start = Some(start);
                        }
                    } else if ch == '$' && self.options.profile.dollar_tag_can_follow(self.previous) {
                        self.pending_dollar_tag_start = Some(self.buffer.len());
                    }
                }
                if self.options.profile.supports_oracle_q_quotes
                    && ch == '\''
                    && ends_with_oracle_q_quote_prefix(&self.buffer)
                {
                    self.oracle_q_quote.awaiting_delimiter = true;
                    self.buffer.push(ch);
                    self.previous = Some(ch);
                    self.update_line_start(ch);
                    i += 1;
                    continue;
                }
                if self.options.profile.supports_slash_line_comments
                    && ((self.previous == Some('/') && ch == '/') || (ch == '/' && next == Some('/')))
                {
                    self.in_line_comment = true;
                    self.buffer.push(ch);
                    self.previous = Some(ch);
                    self.update_line_start(ch);
                    i += 1;
                    continue;
                }
                if self.previous == Some('-') && ch == '-' {
                    if self.options.profile.requires_whitespace_after_line_comment_dashes && next.is_none() {
                        self.pending_mysql_line_comment_dashes = true;
                        self.buffer.push(ch);
                        self.previous = Some(ch);
                        self.update_line_start(ch);
                        i += 1;
                        continue;
                    }
                    if dash_dash_starts_line_comment(self.options.profile, next) {
                        self.in_line_comment = true;
                        self.buffer.push(ch);
                        self.dash_comment_start = Some(self.buffer.len());
                        self.previous = Some(ch);
                        self.update_line_start(ch);
                        i += 1;
                        continue;
                    }
                }
                if self.previous == Some('/') && ch == '*' {
                    self.block_comment_depth = 1;
                    self.buffer.push(ch);
                    // The opener's own asterisk must not read as a nested opener.
                    self.previous = None;
                    self.update_line_start(ch);
                    i += 1;
                    continue;
                }
                if (self.options.profile.supports_hash_line_comments && ch == '#')
                    || (self.options.profile.supports_clickhouse_hash_line_comments
                        && ((ch == '#' && matches!(next, Some(' ') | Some('!')))
                            || (self.previous == Some('#') && matches!(ch, ' ' | '!'))))
                {
                    self.in_line_comment = true;
                    self.buffer.push(ch);
                    self.previous = Some(ch);
                    self.update_line_start(ch);
                    i += 1;
                    continue;
                }
                if ch == '/' && next == Some('*') {
                    self.block_comment_depth = 1;
                    self.buffer.push_str("/*");
                    // The opener's own asterisk must not read as a nested opener.
                    self.previous = None;
                    self.update_line_start(ch);
                    i += 2;
                    continue;
                }
            }

            if self.console_line_capture_starts(ch) {
                // The first word of a fresh line is a console verb: take over
                // the whole line before the terminator reaches the scanner.
                let line_start = self.buffer.rfind('\n').map_or(0, |pos| pos + 1);
                let mut line = self.buffer[line_start..].trim_start().to_string();
                self.buffer.truncate(line_start);
                line.push(ch);
                self.pending_console_line = Some(line);
                self.previous = Some(ch);
                if ch == '\n' {
                    self.finish_console_line(&mut statements);
                }
                i += 1;
                continue;
            }

            match ch {
                '\'' if !(self.in_double_quote
                    || self.in_backtick
                    || self.single_quote_backslash_escapes() && has_odd_trailing_backslashes(&self.buffer)) =>
                {
                    self.in_single_quote = !self.in_single_quote;
                    if self.in_single_quote {
                        self.single_quote_escape_string =
                            self.options.profile.string_escapes(&self.buffer, self.single_quote_escape_string);
                    }
                    self.buffer.push(ch);
                }
                '"' if !(self.in_single_quote
                    || self.in_backtick
                    || self.options.profile.supports_backslash_escaped_quotes
                        && has_odd_trailing_backslashes(&self.buffer)) =>
                {
                    self.in_double_quote = !self.in_double_quote;
                    self.buffer.push(ch);
                }
                '`' if self.options.profile.supports_backtick_identifiers
                    && !self.in_single_quote
                    && !self.in_double_quote =>
                {
                    self.in_backtick = !self.in_backtick;
                    self.buffer.push(ch);
                }
                ';' if !self.in_single_quote && !self.in_double_quote && !self.in_backtick => {
                    if ends_with_xml_entity_reference(&self.buffer) {
                        // The `;` closes an XML/MyBatis entity (`&gt;`, `&lt;`,
                        // `&#39;`, ...), not the statement (#11699).
                        self.buffer.push(ch);
                    } else if (self.options.profile.supports_custom_delimiter_commands && self.on_delimiter_line())
                        || self.custom_delimiter.is_some()
                    {
                        self.buffer.push(ch);
                    } else if self.options.profile.supports_mysql_routine_blocks
                        && starts_with_mysql_routine_block(&self.buffer)
                    {
                        let mut candidate = self.buffer.clone();
                        candidate.push(ch);
                        if mysql_routine_block_is_complete(&candidate) {
                            // The final semicolon is the client-side statement delimiter.
                            // Keep semicolons inside BEGIN...END, but do not send the
                            // delimiter after END to the MySQL server.
                            self.push_current_statement(&mut statements);
                        } else {
                            self.buffer.push(ch);
                        }
                    } else if !self.postgres_dollar_quoted_routine
                        && self.oracle_block.keeps_block_together(self.options, &self.buffer)
                    {
                        self.buffer.push(ch);
                        if self.oracle_block.is_complete(&self.buffer) {
                            self.push_current_statement(&mut statements);
                        }
                    } else if self.options.profile.supports_hana_script_blocks
                        && starts_with_hana_script_block(&self.buffer)
                    {
                        self.buffer.push(ch);
                        if hana_script_block_is_complete(&self.buffer) {
                            self.push_current_statement(&mut statements);
                        }
                    } else if self.options.profile.supports_firebird_routine_blocks
                        && starts_with_firebird_routine_block(&self.buffer)
                    {
                        self.buffer.push(ch);
                        if firebird_routine_block_is_complete(&self.buffer) {
                            self.push_current_statement(&mut statements);
                        }
                    } else if self.options.profile.supports_sqlite_trigger_blocks
                        && starts_with_sqlite_trigger_block(&self.buffer)
                    {
                        self.buffer.push(ch);
                        if sqlite_trigger_block_is_complete(&self.buffer) {
                            self.push_current_statement(&mut statements);
                        }
                    } else if self.db2_block.keeps_block_together(self.options, &self.buffer) {
                        self.buffer.push(ch);
                        if self.db2_block.is_complete(&self.buffer) {
                            self.push_current_statement(&mut statements);
                        }
                    } else if self.sqlserver_declare_batch || keeps_sqlserver_declare_batch(self.options, &self.buffer)
                    {
                        // T-SQL variables and table variables stay in
                        // scope until the batch ends (GO/end of script), never at
                        // an inner semicolon. Keep the declaration and every
                        // following statement in the same executable unit (#13824).
                        self.sqlserver_declare_batch = true;
                        self.buffer.push(ch);
                    } else if keeps_sqlserver_control_flow_batch(self.options, &self.buffer) {
                        // T-SQL does not end a control-flow batch at a semicolon
                        // (#9336, #13051, #13514): the inner `;` stays in the
                        // batch and the statement ends after the block's final
                        // `END [TRY]`.
                        self.buffer.push(ch);
                        if sqlserver_control_flow_batch_is_complete(&self.buffer) {
                            // A final `END` without its own `;` shares the
                            // fragment with the next statement; the boundary
                            // sits right after that `END` instead (TS parity).
                            // An `END` directly followed by this `;` keeps the
                            // historical shape: the batch ends here with its
                            // terminating semicolon.
                            let body_end = self.buffer.len() - ch.len_utf8();
                            let body = self.buffer[..body_end].to_string();
                            let mut boundaries = Vec::new();
                            let mut cursor = 0usize;
                            while let Some(relative) = sqlserver_control_flow_batch_boundary(&body[cursor..]) {
                                if cursor + relative >= body.len() {
                                    break;
                                }
                                cursor += relative;
                                boundaries.push(cursor);
                            }
                            if boundaries.is_empty() {
                                self.push_current_statement(&mut statements);
                            } else {
                                let mut piece_from = 0usize;
                                for boundary_end in &boundaries {
                                    self.buffer.clear();
                                    self.buffer.push_str(&body[piece_from..*boundary_end]);
                                    self.push_current_statement(&mut statements);
                                    piece_from = *boundary_end;
                                }
                                let trailing = &body[piece_from..];
                                if !trailing.trim().is_empty() {
                                    self.buffer.clear();
                                    self.buffer.push_str(trailing);
                                    if keeps_sqlserver_control_flow_batch(self.options, trailing) {
                                        // A new batch in the remainder keeps the
                                        // terminating `;` when complete and this
                                        // `;` when it is still mid-typing.
                                        self.buffer.push(ch);
                                        if sqlserver_control_flow_batch_is_complete(trailing) {
                                            self.push_current_statement(&mut statements);
                                        }
                                    } else {
                                        self.push_current_statement(&mut statements);
                                    }
                                } else {
                                    self.buffer.clear();
                                }
                            }
                        }
                    } else {
                        self.push_current_statement(&mut statements);
                    }
                }
                _ => self.buffer.push(ch),
            }

            if !self.in_single_quote && !self.in_double_quote && !self.in_backtick && self.dollar_quote_tag.is_none() {
                if ch == '\n' {
                    let buf_end = self.buffer.len() - 1;
                    let last_line_start = self.buffer[..buf_end].rfind('\n').map_or(0, |p| p + 1);
                    let last_line = self.buffer[last_line_start..buf_end].trim();
                    if self.options.profile.supports_go_batch_separator && last_line.eq_ignore_ascii_case("go") {
                        self.buffer.truncate(last_line_start);
                        self.push_current_statement(&mut statements);
                        self.line_has_content = false;
                        i += 1;
                        continue;
                    }
                    if self.options.profile.supports_slash_line_block_delimiter && last_line == "/" {
                        let before = self.buffer[..last_line_start].trim();
                        if has_executable_sql_with_options(before, self.options) {
                            statements.push(SqlStatementWithControl {
                                sql: before.to_string(),
                                stop_on_error: self.stop_on_error,
                            });
                        }
                        // A `/` after an already `;`-terminated statement stays
                        // dropped: re-executing it would double-run DML, and
                        // SQL*Plus rerun is served by the explicit `RUN`
                        // command instead.
                        self.buffer.clear();
                        self.buffer_has_executable_sql = false;
                        self.buffer_checked_len = 0;
                        self.oracle_block.reset();
                        self.db2_block.reset();
                        self.postgres_dollar_quoted_routine = false;
                        self.previous = None;
                        self.line_has_content = false;
                        i += 1;
                        continue;
                    }
                    if let Some(new_delim) = self
                        .options
                        .profile
                        .supports_custom_delimiter_commands
                        .then(|| {
                            parse_delimiter_command(last_line).filter(|_| {
                                !has_executable_sql_with_options(&self.buffer[..last_line_start], self.options)
                            })
                        })
                        .flatten()
                    {
                        self.custom_delimiter = if new_delim == ";" { None } else { Some(new_delim.to_string()) };
                        if last_line_start > 0 {
                            let before = self.buffer[..last_line_start].trim();
                            if has_executable_sql_with_options(before, self.options) {
                                statements.push(SqlStatementWithControl {
                                    sql: before.to_string(),
                                    stop_on_error: self.stop_on_error,
                                });
                            }
                        }
                        self.buffer.clear();
                        self.buffer_has_executable_sql = false;
                        self.buffer_checked_len = 0;
                        self.oracle_block.reset();
                        self.db2_block.reset();
                        self.postgres_dollar_quoted_routine = false;
                        self.previous = None;
                        self.line_has_content = false;
                        i += 1;
                        continue;
                    }
                }
                if let Some(delim) = self.custom_delimiter.clone() {
                    // A DELIMITER command can itself end with the active
                    // delimiter (for example `DELIMITER ;;`). Keep the
                    // directive intact so the newline handler can switch the
                    // delimiter instead of emitting a bogus `delimiter`
                    // statement or advancing past the line start.
                    if self.buffer.ends_with(delim.as_str()) && !self.on_delimiter_line() {
                        self.buffer.truncate(self.buffer.len() - delim.len());
                        self.push_current_statement(&mut statements);
                    }
                }
            }

            self.previous = Some(ch);
            self.update_line_start(ch);
            i += 1;
        }

        statements
    }

    fn update_line_start(&mut self, ch: char) {
        if ch == '\n' {
            self.line_has_content = false;
        } else if !matches!(ch, ' ' | '\t' | '\r') {
            self.line_has_content = true;
        }
    }

    fn current_buffer_has_executable_sql(&mut self) -> bool {
        if self.buffer_has_executable_sql {
            return true;
        }
        let checked = self.buffer_checked_len.min(self.buffer.len());
        if has_executable_sql_with_options(&self.buffer[checked..], self.options) {
            self.buffer_has_executable_sql = true;
            return true;
        }
        self.buffer_checked_len = self.buffer.len();
        false
    }

    fn trim_current_line_indentation(&mut self) {
        let line_start = self.buffer.rfind('\n').map_or(0, |pos| pos + 1);
        if self.buffer[line_start..].chars().all(|ch| matches!(ch, ' ' | '\t' | '\r')) {
            self.buffer.truncate(line_start);
            self.buffer_checked_len = self.buffer_checked_len.min(self.buffer.len());
        }
    }

    fn replay_oracle_prompt_prefix(&mut self, prefix: &str, statements: &mut Vec<SqlStatementWithControl>) {
        // `line_has_content` is already `true` and `prefix` contains no newlines,
        // so replaying it cannot re-enter `OraclePromptLineState::MatchingPrefix`.
        statements.extend(self.push_chunk_with_control(prefix));
    }

    fn step_oracle_prompt_state(&mut self, ch: char, statements: &mut Vec<SqlStatementWithControl>) -> bool {
        let Some(state) = self.oracle_prompt_state.take() else {
            return false;
        };
        match state {
            OraclePromptLineState::SkippingLine => {
                if ch == '\n' {
                    self.line_has_content = false;
                    self.previous = Some('\n');
                } else {
                    self.oracle_prompt_state = Some(OraclePromptLineState::SkippingLine);
                }
                true
            }
            OraclePromptLineState::MatchingPrefix(mut prefix) => {
                const KEYWORD: &[u8] = b"prompt";
                if prefix.len() < KEYWORD.len() {
                    if ch.is_ascii() && (ch as u8).eq_ignore_ascii_case(&KEYWORD[prefix.len()]) {
                        prefix.push(ch);
                        self.oracle_prompt_state = Some(OraclePromptLineState::MatchingPrefix(prefix));
                        return true;
                    }
                    self.replay_oracle_prompt_prefix(&prefix, statements);
                    return false;
                }
                if ch == '\n' {
                    self.trim_current_line_indentation();
                    self.line_has_content = false;
                    self.previous = Some('\n');
                    return true;
                }
                if ch.is_whitespace() {
                    self.trim_current_line_indentation();
                    self.oracle_prompt_state = Some(OraclePromptLineState::SkippingLine);
                    return true;
                }
                self.replay_oracle_prompt_prefix(&prefix, statements);
                false
            }
        }
    }

    fn finish_psql_command(&mut self, statements: &mut Vec<SqlStatementWithControl>) {
        let command = self.pending_psql_command.take().expect("pending psql command");
        if let Some(control) = parse_ignorable_psql_control_command(command.trim()) {
            self.stop_on_error |= control == PsqlControlCommand::OnErrorStop;
        } else if crate::console_command::parse_psql_console_command(command.trim()).is_some() {
            // Executable psql console commands (`\d emp`, `\dt`) become their
            // own statements so the executor can run them client-side.
            statements
                .push(SqlStatementWithControl { sql: command.trim().to_string(), stop_on_error: self.stop_on_error });
        } else {
            // Unsupported commands must reach the SQL executor and fail visibly;
            // do not silently discard variable assignments or execution commands.
            self.options.profile.supports_psql_control_commands = false;
            statements.extend(self.push_chunk_with_control(&command));
            self.options.profile.supports_psql_control_commands = true;
        }
    }

    /// Whether `ch` ends the first word of a line that so far is exactly one
    /// console verb. The moment the verb's first terminator arrives the
    /// splitter takes over the whole line so its text stays literal.
    fn console_line_capture_starts(&self, ch: char) -> bool {
        if self.options.profile.line_console_family.is_none() || self.pending_console_line.is_some() {
            return false;
        }
        if !matches!(ch, ' ' | '\t' | '\r' | '\n' | '(' | ';') {
            return false;
        }
        // Cheap pre-filter: the verb word must have just ended, so the buffer
        // ends in a word character.
        if !self.buffer.as_bytes().last().is_some_and(|byte| byte.is_ascii_alphanumeric()) {
            return false;
        }
        let line_start = self.buffer.rfind('\n').map_or(0, |pos| pos + 1);
        let line = self.buffer[line_start..].trim_start();
        if line.eq_ignore_ascii_case("prompt") && ch == ';' {
            return false;
        }
        if !crate::console_command::is_console_command_word(line) {
            return false;
        }
        // The verb must start the statement: anything executable buffered on
        // previous lines means this is ordinary SQL continuing.
        !has_executable_sql_with_options(self.buffer[..line_start].trim(), self.options)
    }

    fn finish_console_line(&mut self, statements: &mut Vec<SqlStatementWithControl>) {
        let line = self.pending_console_line.take().expect("pending console line");
        let trimmed = line.trim();
        if self
            .options
            .profile
            .line_console_family
            .and_then(|family| crate::console_command::parse_console_command_for_family(trimmed, family))
            .is_some()
        {
            statements.push(SqlStatementWithControl { sql: trimmed.to_string(), stop_on_error: self.stop_on_error });
        } else {
            // A SQL statement that merely starts with a console verb word
            // (SET TRANSACTION …) must still reach the server: re-scan the
            // line with console capture off, mirroring the psql fallback.
            let family = self.options.profile.line_console_family.take();
            statements.extend(self.push_chunk_with_control(&line));
            self.options.profile.line_console_family = family;
        }
    }

    pub fn finish(self) -> Vec<String> {
        self.finish_with_control().into_iter().map(|statement| statement.sql).collect()
    }

    pub fn finish_with_control(mut self) -> Vec<SqlStatementWithControl> {
        let mut statements = Vec::new();
        self.finish_into(&mut statements);
        statements
    }

    fn finish_with_stop_on_error(mut self) -> (Vec<String>, bool) {
        let mut statements = Vec::new();
        self.finish_into(&mut statements);
        (statements.into_iter().map(|statement| statement.sql).collect(), self.stop_on_error)
    }

    fn finish_into(&mut self, statements: &mut Vec<SqlStatementWithControl>) {
        if let Some(state) = self.oracle_prompt_state.take() {
            match state {
                OraclePromptLineState::SkippingLine => {}
                OraclePromptLineState::MatchingPrefix(prefix) if prefix.eq_ignore_ascii_case("prompt") => {
                    self.trim_current_line_indentation();
                }
                OraclePromptLineState::MatchingPrefix(prefix) => {
                    self.replay_oracle_prompt_prefix(&prefix, statements);
                }
            }
        }
        if self.pending_psql_command.is_some() {
            self.finish_psql_command(statements);
        }
        if self.pending_console_line.is_some() {
            self.finish_console_line(statements);
        }
        if self.pending_mysql_line_comment_dashes {
            self.in_line_comment = true;
            self.pending_mysql_line_comment_dashes = false;
        }
        let trimmed = self.buffer.trim();
        let last_line = trimmed.rsplit('\n').next().unwrap_or(trimmed).trim();
        let before_last_line = trimmed.rsplit_once('\n').map(|x| x.0).unwrap_or("").trim();
        if self.options.profile.supports_custom_delimiter_commands
            && parse_delimiter_command(last_line)
                .is_some_and(|_| !has_executable_sql_with_options(before_last_line, self.options))
        {
            let before = trimmed.rsplit_once('\n').map(|x| x.0).unwrap_or("").trim();
            if has_executable_sql_with_options(before, self.options) {
                statements.push(SqlStatementWithControl { sql: before.to_string(), stop_on_error: self.stop_on_error });
            }
            self.buffer.clear();
        } else if self.options.profile.supports_go_batch_separator && last_line.eq_ignore_ascii_case("go") {
            let before = trimmed.rsplit_once('\n').map(|x| x.0).unwrap_or("").trim();
            if has_executable_sql_with_options(before, self.options) {
                statements.push(SqlStatementWithControl { sql: before.to_string(), stop_on_error: self.stop_on_error });
            }
            self.buffer.clear();
        } else if self.options.profile.supports_slash_line_block_delimiter && last_line == "/" {
            let before = trimmed.rsplit_once('\n').map(|x| x.0).unwrap_or("").trim();
            if has_executable_sql_with_options(before, self.options) {
                statements.push(SqlStatementWithControl { sql: before.to_string(), stop_on_error: self.stop_on_error });
            }
            self.buffer.clear();
        } else if let Some(ref delim) = self.custom_delimiter {
            if self.buffer.ends_with(delim.as_str()) {
                self.buffer.truncate(self.buffer.len() - delim.len());
            }
        }
        self.push_current_statement(statements);
    }

    pub fn stop_on_error(&self) -> bool {
        self.stop_on_error
    }

    fn push_current_statement(&mut self, statements: &mut Vec<SqlStatementWithControl>) {
        let statement = self.buffer.trim();
        if has_executable_sql_with_options(statement, self.options) {
            statements.push(SqlStatementWithControl { sql: statement.to_string(), stop_on_error: self.stop_on_error });
        }
        self.buffer.clear();
        self.buffer_has_executable_sql = false;
        self.buffer_checked_len = 0;
        self.oracle_block.reset();
        self.db2_block.reset();
        self.postgres_dollar_quoted_routine = false;
        self.previous = None;
        self.pending_mysql_line_comment_dashes = false;
        self.sqlserver_declare_batch = false;
    }

    /// A backslash escapes a quote only where the dialect says so: MySQL for
    /// ordinary strings, PostgreSQL for `E'...'` literals. Outside a string the
    /// profile decides, which keeps the historical MySQL guard that a quote
    /// preceded by an odd number of backslashes does not open a literal.
    fn single_quote_backslash_escapes(&self) -> bool {
        if self.in_single_quote {
            self.single_quote_escape_string
        } else {
            self.options.profile.supports_backslash_escaped_quotes
        }
    }

    fn on_delimiter_line(&self) -> bool {
        let start = self.buffer.rfind('\n').map_or(0, |p| p + 1);
        let line = self.buffer[start..].trim_start().as_bytes();
        line.len() >= 9
            && line[..9].eq_ignore_ascii_case(b"delimiter")
            && !has_executable_sql_with_options(self.buffer[..start].trim(), self.options)
    }

    /// Why the buffered trailing statement cannot be complete at end of input.
    ///
    /// A file can be truncated while it is being copied, or an upload can be
    /// cut off. In that case the splitter still holds the fragment of the last
    /// statement, but no amount of further parsing can make it valid: the
    /// string literal, quoted identifier, or block comment never closes. The
    /// importer must report this instead of sending the fragment to the
    /// database, where it only surfaces as a confusing server syntax error
    /// (#14455).
    pub fn incomplete_tail_reason(&self) -> Option<&'static str> {
        if self.dollar_quote_tag.is_some() {
            return Some("unterminated dollar-quoted string");
        }
        if self.block_comment_depth > 0 {
            return Some("unclosed block comment");
        }
        if self.oracle_q_quote.is_open() {
            return Some("unterminated q-quoted literal");
        }
        if self.in_single_quote {
            return Some("unterminated string literal");
        }
        if self.in_double_quote {
            return Some("unterminated quoted string");
        }
        if self.in_backtick || matches!(self.bracket, BracketIdentifier::Open) {
            return Some("unterminated quoted identifier");
        }
        None
    }

    /// Byte length of the trailing statement text still held by the splitter.
    pub fn pending_tail_len(&self) -> usize {
        self.buffer.len()
    }
}

fn has_odd_trailing_backslashes(sql: &str) -> bool {
    sql.as_bytes().iter().rev().take_while(|byte| **byte == b'\\').count() % 2 == 1
}

/// True when `text` ends with a PostgreSQL `E'`/`e'` escape-string introducer.
/// The `E` must start its own token: a type name that merely ends in `e`
/// (`DATE'2020-01-01'`) or an identifier such as `x$e` is not an escape string.
fn ends_with_escape_string_prefix(text: &str) -> bool {
    let mut chars = text.chars().rev();
    if !matches!(chars.next(), Some('E' | 'e')) {
        return false;
    }
    !chars.next().is_some_and(is_identifier_continue_char)
}

/// Whether `ch` can continue an unquoted identifier, which decides whether a
/// one-letter introducer (`E'...'`, `q'...'`) starts its own token.
fn is_identifier_continue_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '$'
}

/// Whether the text before a quote ends in an Oracle `q`/`nq` introducer token.
pub(crate) fn ends_with_oracle_q_quote_prefix(text: &str) -> bool {
    let mut chars = text.chars().rev();
    if !matches!(chars.next(), Some('q' | 'Q')) {
        return false;
    }
    let mut previous = chars.next();
    if matches!(previous, Some('n' | 'N')) {
        previous = chars.next();
    }
    !previous.is_some_and(is_identifier_continue_char)
}

/// The closing character of an Oracle alternative-quoting delimiter: brackets
/// pair up (`q'[a]'`) and every other character delimits itself (`q'!a!'`).
/// A quote or whitespace cannot delimit the literal.
fn oracle_q_quote_closer(opening: char) -> Option<char> {
    match opening {
        '[' => Some(']'),
        '{' => Some('}'),
        '(' => Some(')'),
        '<' => Some('>'),
        '\'' | ' ' | '\t' | '\n' | '\r' => None,
        other => Some(other),
    }
}

/// Byte index just past the closing quote of the `q'...'` literal whose opening
/// quote sits at `quote_index`, or `None` when the literal is not well formed.
pub(crate) fn oracle_q_quote_end(sql: &str, quote_index: usize) -> Option<usize> {
    let opening = next_char_at(sql, quote_index + 1)?;
    let closer = oracle_q_quote_closer(opening)?;
    let content_start = quote_index + 1 + opening.len_utf8();
    let closing = format!("{closer}'");
    let offset = sql.get(content_start..)?.find(&closing)?;
    Some(content_start + offset + closing.len())
}

pub fn split_sql_statements(sql: &str) -> Vec<String> {
    split_sql_statements_with_options(sql, SqlParsingOptions::default())
}

#[cfg(test)]
#[test]
fn kingbase_compatibility_profiles_preserve_routine_and_batch_boundaries() {
    for (mode, db_type, sql) in [
        ("oracle", DatabaseType::Gaussdb, "BEGIN\n NULL;\n NULL;\nEND;\n/\nSELECT 1;"),
        (
            "mysql",
            DatabaseType::Mysql,
            "DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END$$\nDELIMITER ;\nSELECT 3;",
        ),
        (
            "pg",
            DatabaseType::Postgres,
            "CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql; SELECT 2;",
        ),
        (
            "sqlserver",
            DatabaseType::SqlServer,
            "CREATE PROCEDURE p AS\nBEGIN\n SELECT 1;\n SELECT 2;\nEND\nGO\nSELECT 3;",
        ),
    ] {
        assert_eq!(
            split_sql_statements_for_database_with_compatibility(sql, DatabaseType::Kingbase, Some(mode)),
            split_sql_statements_for_database(sql, db_type),
            "Kingbase mode {mode}"
        );
    }
}

pub fn split_sql_statements_for_database(sql: &str, db_type: DatabaseType) -> Vec<String> {
    sql_execution_plan_for_database(sql, db_type).statements
}

pub fn split_sql_statements_for_database_with_compatibility(
    sql: &str,
    db_type: DatabaseType,
    compatibility_mode: Option<&str>,
) -> Vec<String> {
    sql_execution_plan_for_database_with_compatibility(sql, db_type, compatibility_mode).statements
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqlExecutionPlan {
    pub statements: Vec<String>,
    pub stop_on_error: bool,
}

pub fn sql_execution_plan_for_database(sql: &str, db_type: DatabaseType) -> SqlExecutionPlan {
    sql_execution_plan_with_options(sql, SqlParsingOptions::for_database_type(db_type))
}

pub fn sql_execution_plan_for_database_with_compatibility(
    sql: &str,
    db_type: DatabaseType,
    compatibility_mode: Option<&str>,
) -> SqlExecutionPlan {
    sql_execution_plan_for_database_with_compatibility_and_console(sql, db_type, compatibility_mode, false)
}

pub fn sql_execution_plan_for_database_with_compatibility_and_console(
    sql: &str,
    db_type: DatabaseType,
    compatibility_mode: Option<&str>,
    console_commands: bool,
) -> SqlExecutionPlan {
    let mut options = SqlParsingOptions::for_database_type_and_compatibility(db_type, compatibility_mode);
    if console_commands {
        options = options.with_console_commands();
    }
    sql_execution_plan_with_options(sql, options)
}

fn sql_execution_plan_with_options(sql: &str, options: SqlParsingOptions) -> SqlExecutionPlan {
    let mut splitter = SqlStatementSplitter::with_options(options);
    let mut statements = splitter.push_chunk(sql);
    let (tail, stop_on_error) = splitter.finish_with_stop_on_error();
    statements.extend(tail);
    SqlExecutionPlan { statements, stop_on_error }
}

pub fn split_sql_statements_with_options(sql: &str, options: SqlParsingOptions) -> Vec<String> {
    let mut splitter = SqlStatementSplitter::with_options(options);
    let mut statements = splitter.push_chunk(sql);
    statements.extend(splitter.finish());
    statements
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqlStatementRange {
    pub text: String,
    pub start: usize,
    pub end: usize,
}

pub fn find_statement_at_cursor(sql: &str, cursor_pos: usize) -> String {
    find_statement_at_cursor_with_options(sql, cursor_pos, SqlParsingOptions::default())
}

pub fn find_statement_at_cursor_for_database(sql: &str, cursor_pos: usize, db_type: DatabaseType) -> String {
    find_statement_at_cursor_for_database_with_syntax_dialect(sql, cursor_pos, db_type, None)
}

pub fn find_statement_at_cursor_for_database_with_syntax_dialect(
    sql: &str,
    cursor_pos: usize,
    db_type: DatabaseType,
    syntax_dialect: Option<&str>,
) -> String {
    if db_type == DatabaseType::SqlServer
        || (db_type == DatabaseType::Jdbc
            && syntax_dialect.map(str::trim).is_some_and(|dialect| dialect.eq_ignore_ascii_case("sqlserver")))
    {
        return find_sqlserver_statement_at_cursor(sql, cursor_pos);
    }
    let options = SqlParsingOptions::for_database_type_and_syntax_dialect(db_type, syntax_dialect);
    if options.profile.supports_psql_control_commands {
        // The preprocessor blanks only ignorable control lines; executable
        // psql console commands survive and the range splitter isolates them.
        let (sql, _) = preprocess_psql_control_commands(sql, options.profile);
        return find_statement_at_cursor_with_options(&sql, cursor_pos, options);
    }
    find_statement_at_cursor_with_options(sql, cursor_pos, options)
}

pub fn find_statement_at_cursor_with_options(sql: &str, cursor_pos: usize, options: SqlParsingOptions) -> String {
    let statements = split_sql_statement_ranges_with_options(sql, options);
    let cursor = utf16_offset_to_byte_index(sql, cursor_pos);

    for (idx, statement) in statements.iter().enumerate() {
        if cursor > statement.start && cursor < statement.end {
            return statement_text_at_cursor(sql, statement, cursor, options);
        }

        if cursor == statement.start {
            if cursor_has_sql_after_cursor_on_line(sql, cursor) {
                return statement_text_at_cursor(sql, statement, cursor, options);
            }
            if let Some(prev) = idx.checked_sub(1).and_then(|prev_idx| statements.get(prev_idx)) {
                return statement_text_at_cursor(sql, prev, cursor, options);
            }
            return statement_text_at_cursor(sql, statement, cursor, options);
        }

        if cursor < statement.start {
            if let Some(prev) = idx.checked_sub(1).and_then(|prev_idx| statements.get(prev_idx)) {
                return statement_text_at_cursor(sql, prev, cursor, options);
            }
            return statement_text_at_cursor(sql, statement, cursor, options);
        }
    }

    statements
        .last()
        .map(|statement| statement_text_at_cursor(sql, statement, cursor, options))
        .unwrap_or_else(|| sql.trim().to_string())
}

fn cursor_has_sql_after_cursor_on_line(sql: &str, cursor: usize) -> bool {
    let line_end = sql[cursor..].find('\n').map_or(sql.len(), |offset| cursor + offset);
    sql[cursor..line_end].chars().any(|ch| !ch.is_whitespace())
}

fn statement_text_at_cursor(
    sql: &str,
    statement: &SqlStatementRange,
    cursor: usize,
    options: SqlParsingOptions,
) -> String {
    let soft_ranges = split_statement_range_at_blank_lines(sql, statement, options);
    find_statement_text_in_ranges(sql, &soft_ranges, cursor).unwrap_or_else(|| statement.text.clone())
}

fn find_statement_text_in_ranges(sql: &str, ranges: &[SqlStatementRange], cursor: usize) -> Option<String> {
    for (idx, range) in ranges.iter().enumerate() {
        if cursor > range.start && cursor < range.end {
            return Some(range.text.clone());
        }

        if cursor == range.start {
            if cursor_has_sql_after_cursor_on_line(sql, cursor) {
                return Some(range.text.clone());
            }
            if let Some(prev) = idx.checked_sub(1).and_then(|prev_idx| ranges.get(prev_idx)) {
                return Some(prev.text.clone());
            }
            return Some(range.text.clone());
        }

        if cursor < range.start {
            if let Some(prev) = idx.checked_sub(1).and_then(|prev_idx| ranges.get(prev_idx)) {
                return Some(prev.text.clone());
            }
            return Some(range.text.clone());
        }
    }

    ranges.last().map(|range| range.text.clone())
}

fn split_statement_range_at_blank_lines(
    sql: &str,
    statement: &SqlStatementRange,
    options: SqlParsingOptions,
) -> Vec<SqlStatementRange> {
    if keeps_oracle_style_block_together(options, &statement.text) {
        return vec![statement.clone()];
    }
    if keeps_sqlserver_declare_batch(options, &statement.text) {
        return vec![statement.clone()];
    }
    if options.profile.supports_hana_script_blocks && starts_with_hana_script_block(&statement.text) {
        return vec![statement.clone()];
    }
    if options.profile.supports_firebird_routine_blocks && starts_with_firebird_routine_block(&statement.text) {
        return vec![statement.clone()];
    }
    if options.profile.supports_sqlite_trigger_blocks && starts_with_sqlite_trigger_block(&statement.text) {
        return vec![statement.clone()];
    }
    if options.profile.supports_db2_routine_blocks && starts_with_db2_routine_block(&statement.text) {
        return vec![statement.clone()];
    }

    let mut ranges = Vec::new();
    let mut scanner = SqlScanner::with_profile(options.profile);
    let mut current_start = statement.start;
    let mut line_start = statement.start;
    let mut line_has_non_whitespace = false;
    let mut blank_line_run = 0usize;

    for (relative_idx, ch) in sql[statement.start..statement.end].char_indices() {
        let idx = statement.start + relative_idx;
        if ch == '\n' {
            if !line_has_non_whitespace && !scanner.is_masked() {
                blank_line_run += 1;
            } else {
                blank_line_run = 0;
            }
            scanner.step(sql, idx, ch);
            line_start = idx + ch.len_utf8();
            line_has_non_whitespace = false;
            continue;
        }

        if !line_has_non_whitespace && !ch.is_whitespace() {
            if blank_line_run >= 2
                && !scanner.is_masked()
                && has_executable_sql_with_options(&sql[current_start..line_start], options)
                && starts_with_soft_statement_keyword(&sql[line_start..statement.end], options)
                && !keeps_insert_upsert_action_together(sql, current_start, line_start, options)
            {
                push_statement_range(&mut ranges, sql, current_start, line_start, options);
                current_start = line_start;
            }
            blank_line_run = 0;
            line_has_non_whitespace = true;
        }

        scanner.step(sql, idx, ch);
    }

    push_statement_range(&mut ranges, sql, current_start, statement.end, options);
    if ranges.is_empty() {
        vec![statement.clone()]
    } else {
        ranges
    }
}

fn keeps_insert_upsert_action_together(
    sql: &str,
    segment_start: usize,
    line_start: usize,
    options: SqlParsingOptions,
) -> bool {
    let Some(keyword) = first_executable_sql_token_with_options(&sql[line_start..], options) else {
        return false;
    };
    if !["DO", "UPDATE", "SET"].iter().any(|candidate| keyword.eq_ignore_ascii_case(candidate)) {
        return false;
    }
    let segment = &sql[segment_start..line_start];
    if !contains_ascii_case_insensitive(segment, "CONFLICT") && !contains_ascii_case_insensitive(segment, "DUPLICATE") {
        return false;
    }
    let words = top_level_sql_words(segment, options);
    if !words.iter().any(|(word, _)| word == "INSERT") {
        return false;
    }

    let mut marker_index = None;
    let mut duplicate_key = false;
    for index in (0..words.len()).rev() {
        if index > 0 && words[index].0 == "CONFLICT" && words[index - 1].0 == "ON" {
            // The top-level word list also matches JOIN ... ON conflict.id = x.id.
            // Keep punctuation significant, but allow comments between keywords.
            let marker = leading_executable_sql_with_options(&segment[words[index - 1].1..words[index].1], options);
            let target = leading_executable_sql_with_options(&sql[segment_start + words[index].1..], options);
            if !marker.eq_ignore_ascii_case("CONFLICT") || !starts_conflict_target_or_action(target, options) {
                continue;
            }
            marker_index = Some(index);
            break;
        }
        if index > 1 && words[index].0 == "KEY" && words[index - 1].0 == "DUPLICATE" && words[index - 2].0 == "ON" {
            marker_index = Some(index);
            duplicate_key = true;
            break;
        }
    }
    let Some(marker_index) = marker_index else {
        return false;
    };
    let clause_words = &words[marker_index + 1..];
    if duplicate_key {
        return keyword.eq_ignore_ascii_case("UPDATE") && !clause_words.iter().any(|(word, _)| word == "UPDATE");
    }

    let mut phase = 0u8; // 0 = conflict target, 1 = DO, 2 = DO UPDATE, 3 = DO NOTHING
    let mut action_set_seen = false;
    for (index, (word, end)) in clause_words.iter().enumerate() {
        match (phase, word.as_str()) {
            (0, "DO") => {
                // The segment stops at the line break, not at a token boundary: a bare
                // trailing `DO` is the clause keyword only when the next line opens with an
                // action keyword, otherwise it is the last identifier of the conflict
                // target predicate (`WHERE x = do`, #17212).
                let next = clause_words.get(index + 1).map_or(keyword, |(word, _)| word.as_str());
                if next.eq_ignore_ascii_case("UPDATE") || next.eq_ignore_ascii_case("NOTHING") {
                    phase = 1;
                }
            }
            (1, "UPDATE") => phase = 2,
            (1, "NOTHING") => phase = 3,
            (2, "SET") => action_set_seen = true,
            // A `SET` in the conflict target counts only when it opens an assignment
            // (`SET col = ...`); a predicate identifier named `set` does not (#17212).
            (0, "SET") if sql_word_opens_assignment(sql, segment_start + end, options) => {
                action_set_seen = true;
            }
            _ => {}
        }
    }
    if keyword.eq_ignore_ascii_case("DO") {
        return phase == 0;
    }
    if keyword.eq_ignore_ascii_case("UPDATE") {
        return phase == 1;
    }
    if phase == 2 {
        return !action_set_seen;
    }
    phase == 0 && !action_set_seen
}

fn starts_conflict_target_or_action(sql: &str, options: SqlParsingOptions) -> bool {
    if sql.starts_with('(') {
        return true;
    }
    if starts_with_keyword(sql, "ON") {
        return starts_with_keyword(leading_executable_sql_with_options(&sql[2..], options), "CONSTRAINT");
    }
    if starts_with_keyword(sql, "DO") {
        let action = leading_executable_sql_with_options(&sql[2..], options);
        return starts_with_keyword(action, "NOTHING") || starts_with_keyword(action, "UPDATE");
    }
    false
}

/// Whether the word at `from` opens an assignment (`SET col = ...`). The token
/// scan crosses line breaks and comments, so at a segment end the next line's
/// first token decides whether the word is a clause keyword or an identifier.
/// A quoted or parenthesized target list stays classified as the clause keyword
/// as before, because `identifier =` cannot be verified there without parsing it.
fn sql_word_opens_assignment(sql: &str, from: usize, options: SqlParsingOptions) -> bool {
    if sql[from..].chars().find(|ch| !ch.is_whitespace()).is_some_and(|ch| matches!(ch, '(' | '"' | '`' | '[')) {
        return true;
    }
    let Some(target_end) = assignment_target_word_end(sql, from, options) else {
        return false;
    };
    sql[target_end..].trim_start().starts_with('=')
}

/// End offset of the assignment target word at `from`, using the frontend's word
/// shape (`[A-Za-z_][\w$]*`). The shared keyword token scan keep its own
/// semantics — it stops at digits and `$` — so the word it found is extended with
/// the remaining word characters instead of re-reading the trivia (whitespace and
/// comments) here, which keeps both sides on one rule (`SET col1 =`, `SET total$ =`).
fn assignment_target_word_end(sql: &str, from: usize, options: SqlParsingOptions) -> Option<usize> {
    let (_, token_end) = next_executable_sql_token_with_options(sql, from, options)?;
    let bytes = sql.as_bytes();
    let mut end = token_end;
    while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_' || bytes[end] == b'$') {
        end += 1;
    }
    Some(end)
}

fn top_level_sql_words(sql: &str, options: SqlParsingOptions) -> Vec<(String, usize)> {
    let mut scanner = SqlScanner::with_profile(options.profile);
    let mut words = Vec::new();
    let mut depth = 0usize;
    let mut word_start = None;

    for (idx, ch) in sql.char_indices() {
        scanner.step(sql, idx, ch);
        if scanner.is_masked() {
            if let Some(start) = word_start.take() {
                if let Some(word) = sql.get(start..idx).filter(|word| !word.is_empty()) {
                    words.push((word.to_ascii_uppercase(), idx));
                }
            }
            continue;
        }
        if depth == 0 && (ch.is_ascii_alphanumeric() || ch == '_' || ch == '$') {
            if word_start.is_none() && (ch.is_ascii_alphabetic() || ch == '_') {
                word_start = Some(idx);
            }
            continue;
        }
        if let Some(start) = word_start.take() {
            if let Some(word) = sql.get(start..idx).filter(|word| !word.is_empty()) {
                words.push((word.to_ascii_uppercase(), idx));
            }
        }
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    if let Some(start) = word_start {
        if let Some(word) = sql.get(start..).filter(|word| !word.is_empty()) {
            words.push((word.to_ascii_uppercase(), sql.len()));
        }
    }
    words
}

fn starts_with_soft_statement_keyword(sql: &str, options: SqlParsingOptions) -> bool {
    if options.profile.supports_hana_script_blocks
        && starts_with_executable_sql_keyword_with_options(sql, &["DO"], options)
    {
        return true;
    }
    if options.profile.supports_firebird_routine_blocks
        && starts_with_executable_sql_keyword_with_options(sql, &["RECREATE"], options)
    {
        return true;
    }
    starts_with_executable_sql_keyword_with_options(
        sql,
        &[
            "CREATE", "ALTER", "DROP", "INSERT", "UPDATE", "DELETE", "MERGE", "REPLACE", "TRUNCATE", "GRANT", "REVOKE",
            "COMMENT", "EXPLAIN", "SHOW", "DESCRIBE", "USE", "SET", "CALL", "EXEC", "EXECUTE", "BEGIN", "COMMIT",
            "ROLLBACK", "DECLARE", "ANALYZE", "VACUUM", "PRAGMA", "REFRESH", "COPY",
        ],
        options,
    )
}

#[allow(dead_code)]
fn split_sql_statement_ranges(sql: &str) -> Vec<SqlStatementRange> {
    split_sql_statement_ranges_with_options(sql, SqlParsingOptions::default())
}

/// Statement ranges that keep their byte offsets into `sql`, so callers can rewrite
/// individual statements in place (see the Oracle administrative DDL tolerance in
/// `sql_analysis`).
pub(crate) fn statement_ranges_for_database(sql: &str, db_type: DatabaseType) -> Vec<SqlStatementRange> {
    split_sql_statement_ranges_with_options(sql, SqlParsingOptions::for_database_type(db_type))
}

fn split_sql_statement_ranges_with_options(sql: &str, options: SqlParsingOptions) -> Vec<SqlStatementRange> {
    let mut ranges = Vec::new();
    let mut start = 0;
    let mut i = 0;
    let mut in_single_quote = false;
    let mut in_double_quote = false;
    let mut in_backtick = false;
    let mut bracket = BracketIdentifier::default();
    let mut in_line_comment = false;
    let mut block_comment_depth = 0usize;
    let mut dollar_quote_tag: Option<String> = None;
    let mut custom_delimiter: Option<String> = None;
    let mut single_quote_escape_string = false;
    let mut postgres_dollar_quoted_routine = false;
    let mut console_capture: Option<usize> = None;
    let mut suppress_console_capture = false;
    let mut oracle_block = OraclePlSqlBlockTracker::default();
    let mut oracle_block_start = 0;
    let mut db2_block = Db2RoutineBlockTracker::default();
    let mut db2_block_start = 0;
    let mut statement_has_executable_sql = false;
    let mut statement_checked_start = 0usize;
    let mut statement_checked_end = 0usize;
    let mut sqlserver_declare_batch = false;

    while i < sql.len() {
        if let Some(word_start) = console_capture {
            // A captured console command line consumes the rest of the line
            // literally, so `;`, quotes and comment markers in its text never
            // re-enter the SQL scanner.
            if next_char(sql, i) == '\n' {
                let newline_index = i;
                let line = sql[word_start..newline_index].trim();
                if options
                    .profile
                    .line_console_family
                    .and_then(|family| crate::console_command::parse_console_command_for_family(line, family))
                    .is_some()
                {
                    push_statement_range(&mut ranges, sql, word_start, newline_index, options);
                    start = newline_index + 1;
                    i = start;
                } else {
                    // A SQL statement that merely starts with a console verb
                    // (SET TRANSACTION …) must still reach the server: re-scan
                    // the line with console capture suspended until its newline.
                    suppress_console_capture = true;
                    i = word_start;
                }
                console_capture = None;
            } else {
                i += next_char_len(sql, i);
            }
            continue;
        }
        if let Some(tag) = &dollar_quote_tag {
            if sql[i..].starts_with(tag) {
                i += tag.len();
                dollar_quote_tag = None;
                continue;
            }
            i += next_char_len(sql, i);
            continue;
        }

        let ch = next_char(sql, i);
        let next = next_char_at(sql, i + ch.len_utf8());

        if in_line_comment {
            i += ch.len_utf8();
            if ch == '\n' {
                in_line_comment = false;
            }
            continue;
        }

        if block_comment_depth > 0 {
            if ch == '*' && next == Some('/') {
                i += 2;
                block_comment_depth -= 1;
            } else if options.profile.supports_nested_block_comments && ch == '/' && next == Some('*') {
                i += 2;
                block_comment_depth += 1;
            } else {
                i += ch.len_utf8();
            }
            continue;
        }

        if !in_single_quote && !in_double_quote && !in_backtick {
            if options.profile.supports_bracket_identifiers && bracket.consume(ch) {
                i += ch.len_utf8();
                continue;
            }
            if options.profile.supports_oracle_prompt_directive
                && !options.console_commands
                && custom_delimiter.is_none()
                && matches!(ch, 'p' | 'P')
                && starts_with_oracle_prompt_command(&sql[i..])
                && is_at_line_start(sql, i)
            {
                if statement_checked_start != start {
                    statement_checked_start = start;
                    statement_checked_end = start;
                    statement_has_executable_sql = false;
                }
                if !statement_has_executable_sql {
                    if has_executable_sql_with_options(&sql[statement_checked_end..i], options) {
                        statement_has_executable_sql = true;
                    } else {
                        statement_checked_end = i;
                    }
                }
                if !statement_has_executable_sql {
                    let next_line_start = sql[i..].find('\n').map_or(sql.len(), |offset| i + offset + 1);
                    start = next_line_start;
                    i = next_line_start;
                    postgres_dollar_quoted_routine = false;
                    continue;
                }
            }
            if options.profile.supports_oracle_q_quotes && ch == '\'' && ends_with_oracle_q_quote_prefix(&sql[..i]) {
                if let Some(end) = oracle_q_quote_end(sql, i) {
                    i = end;
                    continue;
                }
            }
            if ch == '-'
                && next == Some('-')
                && dash_dash_starts_line_comment(options.profile, next_char_at(sql, i + 2))
            {
                in_line_comment = true;
                i += 2;
                continue;
            }
            if options.profile.supports_slash_line_comments && ch == '/' && next == Some('/') {
                in_line_comment = true;
                i += ch.len_utf8();
                continue;
            }
            if options.profile.supports_clickhouse_hash_line_comments
                && ch == '#'
                && matches!(next, Some(' ') | Some('!'))
            {
                in_line_comment = true;
                i += ch.len_utf8();
                continue;
            }
            if options.profile.supports_hash_line_comments && ch == '#' {
                in_line_comment = true;
                i += ch.len_utf8();
                continue;
            }
            if ch == '/' && next == Some('*') {
                block_comment_depth = 1;
                i += 2;
                continue;
            }
            if let Some(tag) = dollar_quote_tag_at_str(sql, i, options.profile) {
                if custom_delimiter.is_none() && !is_on_delimiter_line(sql, start, i, options) {
                    if options.profile.supports_postgres_dollar_quoted_routines
                        && starts_with_postgres_dollar_quoted_routine_prefix(&sql[start..i])
                    {
                        postgres_dollar_quoted_routine = true;
                    }
                    i += tag.len();
                    dollar_quote_tag = Some(tag);
                    continue;
                }
            }
            if ch == '\n' {
                let line_start = sql[..i].rfind('\n').map_or(0, |pos| pos + 1);
                // If an earlier delimiter on this same line already advanced `start` past `line_start`,
                // this line cannot act as a standalone block/delimiter directive and slicing `start..line_start` would panic.
                if line_start >= start {
                    let line = sql[line_start..i].trim();
                    if options.profile.supports_go_batch_separator && line.eq_ignore_ascii_case("go") {
                        push_statement_range(&mut ranges, sql, start, line_start, options);
                        start = i + ch.len_utf8();
                        sqlserver_declare_batch = false;
                        postgres_dollar_quoted_routine = false;
                        i = start;
                        continue;
                    }
                    if options.profile.supports_slash_line_block_delimiter && line == "/" {
                        push_statement_range(&mut ranges, sql, start, line_start, options);
                        // A `/` after an already `;`-terminated statement stays
                        // dropped; explicit rerun is the `RUN` command.
                        start = i + ch.len_utf8();
                        postgres_dollar_quoted_routine = false;
                        i = start;
                        continue;
                    }
                    if let Some(new_delimiter) = options
                        .profile
                        .supports_custom_delimiter_commands
                        .then(|| {
                            parse_delimiter_command(line)
                                .filter(|_| !has_executable_sql_with_options(&sql[start..line_start], options))
                        })
                        .flatten()
                    {
                        let before = sql[start..line_start].trim();
                        if has_executable_sql_with_options(before, options) {
                            push_statement_range(&mut ranges, sql, start, line_start, options);
                        }
                        custom_delimiter = if new_delimiter == ";" { None } else { Some(new_delimiter.to_string()) };
                        start = i + ch.len_utf8();
                        postgres_dollar_quoted_routine = false;
                        i = start;
                        continue;
                    }
                    // Executable psql console commands (`\d emp`, `\dt`) are
                    // line-terminated: isolate them at the newline.
                    if options.profile.supports_psql_control_commands
                        && line.starts_with('\\')
                        && crate::console_command::parse_psql_console_command(line).is_some()
                        && !has_executable_sql_with_options(&sql[start..line_start], options)
                    {
                        push_statement_range(&mut ranges, sql, line_start, i, options);
                        start = i + ch.len_utf8();
                        postgres_dollar_quoted_routine = false;
                        i = start;
                        continue;
                    }
                }
            }
        }

        // The first word of a fresh line can be a SQL*Plus console verb; the
        // moment its first terminator arrives, the line is captured above so
        // its text stays literal. Server SQL that merely starts with a verb
        // word (`SET TRANSACTION`) is filtered out by the executable-content
        // guard below and re-scanned when the line turns out not to parse.
        if console_capture.is_none()
            && !suppress_console_capture
            && options.profile.line_console_family.is_some()
            && matches!(ch, ' ' | '\t' | '\r' | '\n' | '(' | ';')
            && sql[..i].chars().last().is_some_and(|c| c.is_ascii_alphanumeric())
        {
            let line_start = sql[..i].rfind('\n').map_or(0, |pos| pos + 1);
            let line = sql[line_start..i].trim_start();
            if !(line.eq_ignore_ascii_case("prompt") && ch == ';')
                && crate::console_command::is_console_command_word(line)
            {
                let word_start = i - line.len();
                if !has_executable_sql_with_options(&sql[start..word_start.max(start)], options) {
                    console_capture = Some(word_start);
                    if ch != '\n' {
                        i += ch.len_utf8();
                    }
                    continue;
                }
            }
        }

        if ch == '\n' {
            suppress_console_capture = false;
        }
        let single_quote_backslash_escapes = if in_single_quote {
            single_quote_escape_string
        } else {
            options.profile.supports_backslash_escaped_quotes
        };

        match ch {
            '\'' if !(in_double_quote
                || in_backtick
                || single_quote_backslash_escapes && has_odd_trailing_backslashes(&sql[start..i])) =>
            {
                in_single_quote = !in_single_quote;
                if in_single_quote {
                    single_quote_escape_string =
                        options.profile.string_escapes(&sql[start..i], single_quote_escape_string);
                }
                i += ch.len_utf8();
            }
            '"' if !(in_single_quote
                || in_backtick
                || options.profile.supports_backslash_escaped_quotes
                    && has_odd_trailing_backslashes(&sql[start..i])) =>
            {
                in_double_quote = !in_double_quote;
                i += ch.len_utf8();
            }
            '`' if options.profile.supports_backtick_identifiers && !in_single_quote && !in_double_quote => {
                in_backtick = !in_backtick;
                i += ch.len_utf8();
            }
            ';' if !(in_single_quote
                || in_double_quote
                || in_backtick
                || custom_delimiter.is_some()
                || (options.profile.supports_custom_delimiter_commands
                    && is_on_delimiter_line(sql, start, i, options))) =>
            {
                let is_mysql_routine =
                    options.profile.supports_mysql_routine_blocks && starts_with_mysql_routine_block(&sql[start..i]);
                if is_mysql_routine {
                    if !mysql_routine_block_is_complete(&sql[start..i + ch.len_utf8()]) {
                        i += ch.len_utf8();
                        continue;
                    }
                    push_statement_range(&mut ranges, sql, start, i, options);
                } else {
                    if oracle_block_start != start {
                        oracle_block.reset();
                        oracle_block_start = start;
                    }
                    if db2_block_start != start {
                        db2_block.reset();
                        db2_block_start = start;
                    }
                    let is_oracle_plsql =
                        !postgres_dollar_quoted_routine && oracle_block.keeps_block_together(options, &sql[start..i]);
                    if is_oracle_plsql {
                        if !oracle_block.is_complete(&sql[start..i + ch.len_utf8()]) {
                            i += ch.len_utf8();
                            continue;
                        }
                        push_statement_range(&mut ranges, sql, start, i + ch.len_utf8(), options);
                    } else if options.profile.supports_hana_script_blocks
                        && starts_with_hana_script_block(&sql[start..i])
                    {
                        if !hana_script_block_is_complete(&sql[start..i + ch.len_utf8()]) {
                            i += ch.len_utf8();
                            continue;
                        }
                        push_statement_range(&mut ranges, sql, start, i + ch.len_utf8(), options);
                    } else if options.profile.supports_firebird_routine_blocks
                        && starts_with_firebird_routine_block(&sql[start..i])
                    {
                        if !firebird_routine_block_is_complete(&sql[start..i + ch.len_utf8()]) {
                            i += ch.len_utf8();
                            continue;
                        }
                        push_statement_range(&mut ranges, sql, start, i + ch.len_utf8(), options);
                    } else if options.profile.supports_sqlite_trigger_blocks
                        && starts_with_sqlite_trigger_block(&sql[start..i])
                    {
                        if !sqlite_trigger_block_is_complete(&sql[start..i + ch.len_utf8()]) {
                            i += ch.len_utf8();
                            continue;
                        }
                        push_statement_range(&mut ranges, sql, start, i + ch.len_utf8(), options);
                    } else if db2_block.keeps_block_together(options, &sql[start..i]) {
                        if !db2_block.is_complete(&sql[start..i + ch.len_utf8()]) {
                            i += ch.len_utf8();
                            continue;
                        }
                        push_statement_range(&mut ranges, sql, start, i + ch.len_utf8(), options);
                    } else if sqlserver_declare_batch || keeps_sqlserver_declare_batch(options, &sql[start..i]) {
                        // Keep a T-SQL DECLARE batch (variable scope) together;
                        // the trailing range push below emits the whole batch.
                        sqlserver_declare_batch = true;
                        i += ch.len_utf8();
                        continue;
                    } else if keeps_sqlserver_control_flow_batch(options, &sql[start..i]) {
                        // T-SQL does not end a control-flow batch at a semicolon
                        // (#9336, #13051): the inner `;` stays in the batch and
                        // the statement ends at the block's final `END [TRY]`.
                        if !sqlserver_control_flow_batch_is_complete(&sql[start..i + ch.len_utf8()]) {
                            i += ch.len_utf8();
                            continue;
                        }
                        // A final `END` without its own `;` shares the fragment
                        // with the next statement; the boundary sits right after
                        // that `END` instead (TS parity with
                        // `sqlStatementRanges.ts`). An `END` directly followed
                        // by this `;` keeps the historical range shape.
                        let body = &sql[start..i];
                        let mut boundaries = Vec::new();
                        let mut cursor = 0usize;
                        while let Some(relative) = sqlserver_control_flow_batch_boundary(&body[cursor..]) {
                            if cursor + relative >= body.len() {
                                break;
                            }
                            cursor += relative;
                            boundaries.push(cursor);
                        }
                        if boundaries.is_empty() {
                            push_statement_range(&mut ranges, sql, start, i + ch.len_utf8(), options);
                        } else {
                            let mut piece_from = 0usize;
                            for boundary_end in &boundaries {
                                push_statement_range(
                                    &mut ranges,
                                    sql,
                                    start + piece_from,
                                    start + boundary_end,
                                    options,
                                );
                                piece_from = *boundary_end;
                            }
                            let trailing = &body[piece_from..];
                            if !trailing.trim().is_empty() {
                                if keeps_sqlserver_control_flow_batch(options, trailing) {
                                    if sqlserver_control_flow_batch_is_complete(trailing) {
                                        push_statement_range(
                                            &mut ranges,
                                            sql,
                                            start + piece_from,
                                            i + ch.len_utf8(),
                                            options,
                                        );
                                    } else {
                                        // The remainder opens a new batch that is
                                        // still mid-typing: this `;` stays inside it.
                                        start += piece_from;
                                        i += ch.len_utf8();
                                        continue;
                                    }
                                } else {
                                    push_statement_range(&mut ranges, sql, start + piece_from, i, options);
                                }
                            }
                        }
                    } else {
                        push_statement_range(&mut ranges, sql, start, i, options);
                    }
                }
                i += ch.len_utf8();
                start = i;
                sqlserver_declare_batch = false;
                postgres_dollar_quoted_routine = false;
            }
            _ => {
                i += ch.len_utf8();
                if !in_single_quote && !in_double_quote && !in_backtick {
                    if let Some(delimiter) = &custom_delimiter {
                        if sql[start..i].ends_with(delimiter) && !is_on_delimiter_line(sql, start, i, options) {
                            let end = i - delimiter.len();
                            push_statement_range(&mut ranges, sql, start, end, options);
                            start = i;
                            sqlserver_declare_batch = false;
                            postgres_dollar_quoted_routine = false;
                        }
                    }
                }
            }
        }
    }

    if let Some(word_start) = console_capture {
        // Input ended inside a captured console line.
        let line = sql[word_start..].trim();
        if options
            .profile
            .line_console_family
            .and_then(|family| crate::console_command::parse_console_command_for_family(line, family))
            .is_some()
        {
            push_statement_range(&mut ranges, sql, word_start, sql.len(), options);
            return ranges;
        }
    }

    let trimmed = sql[start..].trim();
    let last_line = trimmed.rsplit('\n').next().unwrap_or(trimmed).trim();
    let before_last_line = trimmed.rsplit_once('\n').map(|x| x.0).unwrap_or("").trim();
    if options.profile.supports_custom_delimiter_commands
        && parse_delimiter_command(last_line)
            .is_some_and(|_| !has_executable_sql_with_options(before_last_line, options))
    {
        if let Some(line_start) = sql[start..].rfind('\n').map(|pos| start + pos + 1) {
            push_statement_range(&mut ranges, sql, start, line_start, options);
        }
    } else if options.profile.supports_go_batch_separator && last_line.eq_ignore_ascii_case("go") {
        if let Some(line_start) = sql[start..].rfind('\n').map(|pos| start + pos + 1) {
            push_statement_range(&mut ranges, sql, start, line_start, options);
        }
    } else if options.profile.supports_slash_line_block_delimiter && last_line == "/" {
        if let Some(line_start) = sql[start..].rfind('\n').map(|pos| start + pos + 1) {
            push_statement_range(&mut ranges, sql, start, line_start, options);
        }
    } else if options.profile.supports_psql_control_commands
        && last_line.starts_with('\\')
        && crate::console_command::parse_psql_console_command(last_line).is_some()
        && !has_executable_sql_with_options(before_last_line, options)
    {
        if let Some(line_start) = sql[start..].rfind('\n').map(|pos| start + pos + 1) {
            push_statement_range(&mut ranges, sql, start, line_start, options);
            push_statement_range(&mut ranges, sql, line_start, sql.len(), options);
        } else {
            push_statement_range(&mut ranges, sql, start, sql.len(), options);
        }
    } else {
        push_statement_range(&mut ranges, sql, start, sql.len(), options);
    }

    ranges
}

fn push_statement_range(
    ranges: &mut Vec<SqlStatementRange>,
    sql: &str,
    start: usize,
    end: usize,
    options: SqlParsingOptions,
) {
    let Some((relative_start, relative_end)) = executable_sql_bounds(&sql[start..end], options) else {
        return;
    };
    let statement_start = start + relative_start;
    let statement_end = start + relative_end;
    let text = sql[statement_start..statement_end].to_string();
    if !text.is_empty() {
        ranges.push(SqlStatementRange { text, start: statement_start, end: statement_end });
    }
}

fn utf16_offset_to_byte_index(sql: &str, offset: usize) -> usize {
    let mut utf16_seen = 0;
    for (byte_index, ch) in sql.char_indices() {
        if utf16_seen >= offset {
            return byte_index;
        }
        utf16_seen += ch.len_utf16();
        if utf16_seen > offset {
            return byte_index + ch.len_utf8();
        }
    }
    sql.len()
}

fn next_char(sql: &str, index: usize) -> char {
    sql[index..].chars().next().unwrap_or('\0')
}

fn next_char_at(sql: &str, index: usize) -> Option<char> {
    if index >= sql.len() {
        None
    } else {
        sql[index..].chars().next()
    }
}

fn next_char_len(sql: &str, index: usize) -> usize {
    next_char(sql, index).len_utf8()
}

fn is_at_line_start(sql: &str, byte_index: usize) -> bool {
    let line_start = sql[..byte_index].rfind('\n').map_or(0, |pos| pos + 1);
    sql[line_start..byte_index].chars().all(|ch| matches!(ch, ' ' | '\t' | '\r'))
}

fn starts_with_oracle_prompt_command(rest: &str) -> bool {
    let Some(prefix) = rest.get(..6) else {
        return false;
    };
    prefix.eq_ignore_ascii_case("prompt") && rest[6..].chars().next().is_none_or(char::is_whitespace)
}

fn is_on_delimiter_line(sql: &str, range_start: usize, index: usize, options: SqlParsingOptions) -> bool {
    let line_start = sql[range_start..index].rfind('\n').map_or(range_start, |pos| range_start + pos + 1);
    sql[line_start..index].trim_start().as_bytes().get(..9).is_some_and(|prefix| {
        prefix.eq_ignore_ascii_case(b"delimiter")
            && !has_executable_sql_with_options(sql[range_start..line_start].trim(), options)
    })
}

fn dollar_quote_tag_at_str(sql: &str, index: usize, profile: SqlDialectProfile) -> Option<String> {
    let rest = &sql[index..];
    if profile.dollar_quotes == DollarQuotes::Disabled
        || !rest.starts_with('$')
        || !profile.dollar_tag_can_follow(sql[..index].chars().next_back())
    {
        return None;
    }
    let end = rest[1..].find('$')? + 1;
    let tag = &rest[..=end];
    if tag.len() == 2 {
        return Some(tag.to_string());
    }
    let name = &tag[1..tag.len() - 1];
    if !name.chars().enumerate().all(|(i, ch)| profile.dollar_tag_char(ch, i == 0)) {
        return None;
    }
    Some(tag.to_string())
}

pub fn split_sql_batches(sql: &str) -> Vec<String> {
    let ranges = split_sql_batch_ranges(sql, SqlDialectProfile::sql_server());
    if ranges.is_empty() {
        let trimmed = sql.trim();
        return if trimmed.is_empty() { Vec::new() } else { vec![trimmed.to_string()] };
    }
    ranges.into_iter().map(|range| range.text).collect()
}

fn split_sql_batch_ranges(sql: &str, profile: SqlDialectProfile) -> Vec<SqlStatementRange> {
    let mut batches = Vec::new();
    let mut current_start = 0;
    let lines: Vec<&str> = sql.split('\n').collect();
    let mut offset = 0;
    let mut scanner = SqlScanner::with_profile(profile);

    for line in &lines {
        let line_start = offset;
        let line_end = offset + line.len();
        offset = line_end + 1; // +1 for the '\n'

        let trimmed = line.trim();
        let is_batch_separator = profile.supports_go_batch_separator
            && !scanner.is_masked()
            && (trimmed.eq_ignore_ascii_case("go")
                || trimmed.to_ascii_lowercase().starts_with("go ") && trimmed[2..].trim().is_empty());
        if is_batch_separator {
            push_batch_range(&mut batches, sql, current_start, line_start);
            current_start = line_end.min(sql.len());
            if current_start < sql.len() && sql.as_bytes()[current_start] == b'\n' {
                current_start += 1;
            }
        } else {
            for (relative_idx, ch) in line.char_indices() {
                scanner.step(sql, line_start + relative_idx, ch);
            }
        }
        if line_end < sql.len() {
            scanner.step(sql, line_end, '\n');
        }
    }

    push_batch_range(&mut batches, sql, current_start, sql.len());
    batches
}

fn push_batch_range(ranges: &mut Vec<SqlStatementRange>, sql: &str, start: usize, end: usize) {
    let options = SqlParsingOptions::for_database_type(DatabaseType::SqlServer);
    let Some((relative_start, relative_end)) = executable_sql_bounds(&sql[start..end], options) else {
        return;
    };
    let statement_start = start + relative_start;
    let statement_end = start + relative_end;
    let text = sql[statement_start..statement_end].to_string();
    if !text.is_empty() {
        ranges.push(SqlStatementRange { text, start: statement_start, end: statement_end });
    }
}

fn find_sqlserver_statement_at_cursor(sql: &str, cursor_pos: usize) -> String {
    let profile = SqlDialectProfile::sql_server();
    let cursor = utf16_offset_to_byte_index(sql, cursor_pos);
    let batches = split_sql_batch_ranges(sql, profile);
    let statement_at = |batch: &SqlStatementRange, control_cursor: Option<usize>, relative_cursor: usize| -> String {
        if profile.keeps_sqlserver_module_batch_at_cursor && starts_with_sqlserver_module_ddl(&batch.text) {
            return batch.text.clone();
        }
        if let Some(statement) = sqlserver_control_flow_statement_at(&batch.text, control_cursor) {
            return statement;
        }
        find_statement_at_cursor_with_options(&batch.text, relative_cursor, SqlParsingOptions::from_profile(profile))
    };

    for (idx, batch) in batches.iter().enumerate() {
        if cursor >= batch.start && cursor <= batch.end {
            let relative_byte = cursor.saturating_sub(batch.start);
            let relative_cursor = sql[..cursor].encode_utf16().count() - sql[..batch.start].encode_utf16().count();
            return statement_at(batch, Some(relative_byte), relative_cursor);
        }
        if cursor < batch.start {
            if let Some(prev) = idx.checked_sub(1).and_then(|prev_idx| batches.get(prev_idx)) {
                let relative_cursor = prev.text.encode_utf16().count();
                return statement_at(prev, None, relative_cursor);
            }
            return batch.text.clone();
        }
    }
    batches.last().map(|batch| batch.text.clone()).unwrap_or_else(|| sql.trim().to_string())
}

/// A top-level token of a SQL Server batch: a word or a `;` terminator outside
/// string literals, quoted identifiers, comments and parentheses. `CASE ... END`
/// inside a condition or select list therefore never looks like a block.
struct SqlServerTopLevelToken<'a> {
    text: &'a str,
    start: usize,
    end: usize,
}

impl SqlServerTopLevelToken<'_> {
    fn is_word(&self, keyword: &str) -> bool {
        self.text.eq_ignore_ascii_case(keyword)
    }
}

fn sqlserver_top_level_tokens(sql: &str) -> Vec<SqlServerTopLevelToken<'_>> {
    let bytes = sql.as_bytes();
    let mut tokens = Vec::new();
    let mut paren_depth = 0usize;
    let mut index = 0usize;

    while index < bytes.len() {
        match bytes[index] {
            quote @ (b'\'' | b'"') => {
                index += 1;
                while index < bytes.len() {
                    if bytes[index] == quote {
                        if bytes.get(index + 1) == Some(&quote) {
                            index += 2;
                            continue;
                        }
                        index += 1;
                        break;
                    }
                    index += 1;
                }
            }
            b'[' => {
                index += 1;
                while index < bytes.len() {
                    if bytes[index] == b']' {
                        if bytes.get(index + 1) == Some(&b']') {
                            index += 2;
                            continue;
                        }
                        index += 1;
                        break;
                    }
                    index += 1;
                }
            }
            b'-' if bytes.get(index + 1) == Some(&b'-') => {
                index += 2;
                while index < bytes.len() && bytes[index] != b'\n' {
                    index += 1;
                }
            }
            b'/' if bytes.get(index + 1) == Some(&b'*') => {
                index = find_block_comment_close(bytes, index + 2, true).map_or(bytes.len(), |close| close + 2);
            }
            b'(' => {
                paren_depth += 1;
                index += 1;
            }
            b')' => {
                paren_depth = paren_depth.saturating_sub(1);
                index += 1;
            }
            b';' if paren_depth == 0 => {
                tokens.push(SqlServerTopLevelToken { text: ";", start: index, end: index + 1 });
                index += 1;
            }
            byte if paren_depth == 0 && (byte == b'_' || byte.is_ascii_alphabetic()) => {
                let start = index;
                index += 1;
                while index < bytes.len() {
                    let next = bytes[index];
                    if next == b'_' || next.is_ascii_alphanumeric() || next == b'$' {
                        index += 1;
                    } else {
                        break;
                    }
                }
                tokens.push(SqlServerTopLevelToken { text: &sql[start..index], start, end: index });
            }
            _ => index += 1,
        }
    }

    tokens
}

/// `tokens[index]` opens a real block (`BEGIN ... END`, `BEGIN TRY`,
/// `BEGIN CATCH`) rather than a transaction or conversation, which has no
/// matching `END`. Empty statements after `BEGIN` are skipped before the
/// decision: T-SQL accepts `BEGIN ; ... ; END`, and the TypeScript block
/// scanner ignores `;` the same way. With no significant token after `BEGIN`
/// (`... AS BEGIN`, `IF @x = 1 BEGIN` mid-typing), the block body has not
/// arrived yet, so a block is considered open.
fn sqlserver_begins_block(tokens: &[SqlServerTopLevelToken<'_>], index: usize) -> bool {
    let mut cursor = index + 1;
    while let Some(next) = tokens.get(cursor) {
        if next.text == ";" {
            cursor += 1;
            continue;
        }
        return !["TRANSACTION", "TRAN", "DISTRIBUTED", "DIALOG", "CONVERSATION"]
            .iter()
            .any(|keyword| next.is_word(keyword));
    }
    true
}

/// Strict variant for a batch's first token: `BEGIN` must be followed by a
/// word token (not `;`, not EOF) that does not name a transaction or
/// conversation. `BEGIN; SELECT 1; END;` stays a transaction split per
/// statement, matching the TypeScript `opensSqlServerTopLevelBlock`.
fn sqlserver_starts_block_batch(tokens: &[SqlServerTopLevelToken<'_>]) -> bool {
    let Some(second) = tokens.get(1) else {
        return false;
    };
    second.text != ";"
        && !["TRANSACTION", "TRAN", "DISTRIBUTED", "DIALOG", "CONVERSATION"]
            .iter()
            .any(|keyword| second.is_word(keyword))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SqlServerBlockKind {
    Begin,
    Case,
}

struct SqlServerBlockFrame {
    kind: SqlServerBlockKind,
    start: usize,
    /// An `IF`/`WHILE`/`ELSE` appeared since the last top-level `;`, so this
    /// block is a branch body and its control statement is the execution unit.
    control_statement: bool,
}

/// Byte span of a top-level SQL Server `BEGIN ... END` block.
#[derive(Clone, Copy)]
struct SqlServerControlFlowBlock {
    start: usize,
    end: usize,
    control_statement: bool,
}

/// Top-level `BEGIN ... END` blocks of a batch (`BEGIN TRY ... END TRY BEGIN
/// CATCH ... END CATCH` counts as one). `CASE` frames keep their own `END` from
/// closing the surrounding block, and an unclosed block runs to the end of the
/// batch so a block being typed stays whole.
fn sqlserver_top_level_blocks(sql: &str) -> Vec<SqlServerControlFlowBlock> {
    let tokens = sqlserver_top_level_tokens(sql);
    let mut blocks = Vec::new();
    let mut stack: Vec<SqlServerBlockFrame> = Vec::new();
    let mut pending_try: Option<SqlServerBlockFrame> = None;
    let mut in_control_statement = false;

    for (index, token) in tokens.iter().enumerate() {
        if token.text == ";" {
            in_control_statement = false;
            continue;
        }
        if token.is_word("IF") || token.is_word("WHILE") || token.is_word("ELSE") {
            in_control_statement = true;
            continue;
        }
        if token.is_word("BEGIN") {
            // A statement-leading `BEGIN;` is a transaction (`BEGIN;\nSELECT 1;`
            // splits per statement, as the batch-start check also decides). A
            // `BEGIN` inside a statement (`IF @x = 1 BEGIN; ...`, a module body
            // `... AS BEGIN ; ...`) opens a block even when empty statements
            // follow it.
            let statement_leading = index == 0 || tokens.get(index - 1).is_some_and(|prev| prev.text == ";");
            let opens_block = if statement_leading {
                sqlserver_starts_block_batch(&tokens[index..])
            } else {
                sqlserver_begins_block(&tokens, index)
            };
            if !opens_block {
                continue;
            }
            let frame = match pending_try.take() {
                Some(frame) if stack.is_empty() => frame,
                _ => SqlServerBlockFrame {
                    kind: SqlServerBlockKind::Begin,
                    start: token.start,
                    control_statement: in_control_statement,
                },
            };
            stack.push(frame);
            continue;
        }
        if token.is_word("CASE") {
            stack.push(SqlServerBlockFrame {
                kind: SqlServerBlockKind::Case,
                start: token.start,
                control_statement: in_control_statement,
            });
            continue;
        }
        if !token.is_word("END") {
            continue;
        }
        let next = tokens.get(index + 1);
        // `END CONVERSATION`/`END DIALOG` close a conversation, not a block.
        if next.is_some_and(|next| next.is_word("CONVERSATION") || next.is_word("DIALOG")) {
            continue;
        }
        let Some(frame) = stack.pop() else {
            continue;
        };
        if frame.kind != SqlServerBlockKind::Begin || !stack.is_empty() {
            continue;
        }
        // `END TRY`/`END CATCH` are two-token closers: the span includes the
        // keyword so the boundary sits after the pair.
        let end = match next {
            Some(next) if next.is_word("TRY") || next.is_word("CATCH") => next.end,
            _ => token.end,
        };
        if next.is_some_and(|next| next.is_word("TRY"))
            && tokens.get(index + 2).is_some_and(|token| token.is_word("BEGIN"))
            && tokens.get(index + 3).is_some_and(|token| token.is_word("CATCH"))
        {
            // `END TRY` immediately followed by `BEGIN CATCH`: both halves are
            // one batch, so the CATCH block continues the TRY block's span.
            pending_try = Some(frame);
            continue;
        }
        blocks.push(SqlServerControlFlowBlock { start: frame.start, end, control_statement: frame.control_statement });
    }

    if let Some(frame) = pending_try {
        // `END TRY` without its `BEGIN CATCH` yet: keep the half written batch
        // whole while the user is still typing it.
        blocks.push(SqlServerControlFlowBlock {
            start: frame.start,
            end: sql.len(),
            control_statement: frame.control_statement,
        });
    } else if let Some(frame) = stack.first() {
        if frame.kind == SqlServerBlockKind::Begin {
            blocks.push(SqlServerControlFlowBlock {
                start: frame.start,
                end: sql.len(),
                control_statement: frame.control_statement,
            });
        }
    }

    blocks
}

/// Text of the SQL Server control-flow statement that contains `cursor` (a byte
/// offset into `sql`), or `None` when the batch is ordinary `;`-separated
/// statements. `None` for the cursor means it sits after this batch, so any
/// top-level block keeps the whole batch.
///
/// `IF`/`WHILE` batches and top-level `BEGIN ... END` blocks contain no
/// independent statements: a `;` inside them does not end an execution range
/// (#9336), and a batch that only *contains* the block, after a leading
/// `SET XACT_ABORT ON;` for instance, still has to run it as one unit (#13051).
fn sqlserver_control_flow_statement_at(sql: &str, cursor: Option<usize>) -> Option<String> {
    if starts_with_sqlserver_control_flow_batch(sql) {
        return Some(sql.to_string());
    }
    let blocks = sqlserver_top_level_blocks(sql);
    let block = match cursor {
        Some(cursor) => blocks.iter().find(|block| cursor >= block.start && cursor <= block.end),
        None => blocks.last(),
    }?;
    // A bare BEGIN block may reference variables declared before it. Let
    // the range splitter keep that declaration and the block in one batch.
    if keeps_sqlserver_declare_batch(
        SqlParsingOptions::from_profile(SqlDialectProfile::sql_server()),
        &sql[..block.start],
    ) {
        return None;
    }
    // A branch body alone is invalid T-SQL, so its whole control statement is
    // the unit; the whole batch keeps the leading statements too.
    if block.control_statement || cursor.is_none() {
        return Some(sql.to_string());
    }
    Some(sql[block.start..block.end].to_string())
}

/// True when the batch starts with a whole T-SQL control-flow statement: an
/// `IF` batch, or a `BEGIN` block. `BEGIN` keywords that start a transaction or
/// conversation have no matching `END` and stay split per statement.
fn starts_with_sqlserver_control_flow_batch(sql: &str) -> bool {
    let tokens = sqlserver_top_level_tokens(sql);
    let Some(first) = tokens.first() else {
        return false;
    };
    if first.is_word("IF") {
        return tokens.iter().any(|token| token.is_word("ELSE"))
            && tokens.iter().any(|token| token.is_word("BEGIN"))
            && tokens.iter().any(|token| token.is_word("END"));
    }
    first.is_word("BEGIN") && sqlserver_starts_block_batch(&tokens) && tokens.iter().any(|token| token.is_word("END"))
}

pub fn starts_with_sqlserver_module_ddl(sql: &str) -> bool {
    let executable =
        leading_executable_sql_with_options(sql, SqlParsingOptions::for_database_type(DatabaseType::SqlServer));
    let tokens = first_sql_tokens(executable, 4);
    if tokens.len() >= 4
        && tokens[0].eq_ignore_ascii_case("CREATE")
        && tokens[1].eq_ignore_ascii_case("OR")
        && tokens[2].eq_ignore_ascii_case("ALTER")
    {
        return is_sqlserver_module_keyword(&tokens[3]);
    }

    tokens.len() >= 2
        && (tokens[0].eq_ignore_ascii_case("CREATE") || tokens[0].eq_ignore_ascii_case("ALTER"))
        && is_sqlserver_module_keyword(&tokens[1])
}

fn is_sqlserver_module_keyword(token: &str) -> bool {
    ["FUNCTION", "PROC", "PROCEDURE", "TRIGGER", "VIEW"].iter().any(|keyword| token.eq_ignore_ascii_case(keyword))
}

fn starts_with_mysql_routine_block(sql: &str) -> bool {
    is_mysql_routine_ddl_start(sql) && mysql_routine_tokens(sql).iter().any(|token| token.eq_ignore_ascii_case("BEGIN"))
}

fn is_mysql_routine_ddl_start(sql: &str) -> bool {
    let executable = leading_executable_sql_with_options(sql, SqlParsingOptions::mysql_compatible());
    let tokens = first_sql_tokens(executable, 16);
    if tokens.first().is_none_or(|token| !token.eq_ignore_ascii_case("CREATE")) {
        return false;
    }

    for token in tokens.iter().skip(1) {
        if ["PROCEDURE", "FUNCTION", "TRIGGER", "EVENT"].iter().any(|keyword| token.eq_ignore_ascii_case(keyword)) {
            return true;
        }
        if [
            "DATABASE",
            "INDEX",
            "LOGFILE",
            "ROLE",
            "SCHEMA",
            "SERVER",
            "SPATIAL",
            "TABLE",
            "TEMPORARY",
            "UNIQUE",
            "USER",
            "VIEW",
        ]
        .iter()
        .any(|keyword| token.eq_ignore_ascii_case(keyword))
        {
            return false;
        }
    }

    false
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MysqlRoutineBlockType {
    Begin,
    Case,
}

fn mysql_routine_block_is_complete(sql: &str) -> bool {
    if !starts_with_mysql_routine_block(sql) {
        return false;
    }

    let tokens = mysql_routine_tokens(sql);
    let mut block_stack = Vec::new();
    let mut saw_begin = false;

    for (index, token) in tokens.iter().enumerate() {
        if token == ";" {
            continue;
        }
        if token.eq_ignore_ascii_case("BEGIN") {
            if previous_mysql_routine_word(&tokens, index).is_some_and(|previous| previous.eq_ignore_ascii_case("END"))
            {
                continue;
            }
            saw_begin = true;
            block_stack.push(MysqlRoutineBlockType::Begin);
            continue;
        }
        if token.eq_ignore_ascii_case("CASE") {
            if previous_mysql_routine_word(&tokens, index).is_some_and(|previous| previous.eq_ignore_ascii_case("END"))
            {
                continue;
            }
            block_stack.push(MysqlRoutineBlockType::Case);
            continue;
        }
        if token.eq_ignore_ascii_case("END") && saw_begin {
            let suffix = next_mysql_routine_word(&tokens, index);
            if suffix.is_some_and(|next| next.eq_ignore_ascii_case("CASE")) {
                if block_stack.last() == Some(&MysqlRoutineBlockType::Case) {
                    block_stack.pop();
                }
                continue;
            }
            if suffix.is_some_and(is_mysql_control_block_suffix) {
                continue;
            }
            block_stack.pop();
        }
    }

    saw_begin && block_stack.is_empty() && tokens.last().is_some_and(|token| token == ";")
}

fn is_mysql_control_block_suffix(token: &str) -> bool {
    ["IF", "LOOP", "CASE", "REPEAT", "WHILE"].iter().any(|keyword| token.eq_ignore_ascii_case(keyword))
}

fn previous_mysql_routine_word(tokens: &[String], index: usize) -> Option<&str> {
    tokens[..index].iter().rev().find(|token| token.as_str() != ";").map(String::as_str)
}

fn next_mysql_routine_word(tokens: &[String], index: usize) -> Option<&str> {
    tokens.get(index + 1..)?.iter().find(|token| token.as_str() != ";").map(String::as_str)
}

fn mysql_routine_tokens(sql: &str) -> Vec<String> {
    let profile = SqlDialectProfile::mysql_compatible();
    let chars = sql.chars().collect::<Vec<_>>();
    let mut tokens = Vec::new();
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut in_single_quote = false;
    let mut in_double_quote = false;
    let mut in_backtick = false;
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();

        if in_line_comment {
            if ch == '\n' {
                in_line_comment = false;
            }
            i += 1;
            continue;
        }

        if in_block_comment {
            // MySQL block comments do not nest, so a single flag is enough here.
            if ch == '*' && next == Some('/') {
                in_block_comment = false;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }

        if in_single_quote {
            if ch == '\\' && next.is_some() {
                i += 2;
                continue;
            }
            if ch == '\'' {
                if next == Some('\'') {
                    i += 2;
                    continue;
                }
                in_single_quote = false;
            }
            i += 1;
            continue;
        }

        if in_double_quote {
            if ch == '\\' && next.is_some() {
                i += 2;
                continue;
            }
            if ch == '"' {
                if next == Some('"') {
                    i += 2;
                    continue;
                }
                in_double_quote = false;
            }
            i += 1;
            continue;
        }

        if in_backtick {
            if ch == '`' {
                if next == Some('`') {
                    i += 2;
                    continue;
                }
                in_backtick = false;
            }
            i += 1;
            continue;
        }

        if ch == '-' && next == Some('-') && dash_dash_starts_line_comment(profile, chars.get(i + 2).copied()) {
            in_line_comment = true;
            i += 2;
            continue;
        }
        if ch == '#' {
            in_line_comment = true;
            i += 1;
            continue;
        }
        if ch == '/' && next == Some('*') {
            in_block_comment = true;
            i += 2;
            continue;
        }
        if ch == '\'' {
            in_single_quote = true;
            i += 1;
            continue;
        }
        if ch == '"' {
            in_double_quote = true;
            i += 1;
            continue;
        }
        if ch == '`' {
            in_backtick = true;
            i += 1;
            continue;
        }
        if ch == ';' {
            tokens.push(";".to_string());
            i += 1;
            continue;
        }
        if ch == '_' || ch.is_ascii_alphabetic() {
            let start = i;
            i += 1;
            while i < chars.len() && is_sql_ident_char(chars[i]) {
                i += 1;
            }
            tokens.push(chars[start..i].iter().collect::<String>().to_ascii_uppercase());
            continue;
        }

        i += 1;
    }

    tokens
}

fn first_sql_tokens(sql: &str, limit: usize) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut token = String::new();
    let mut chars = sql.chars().peekable();

    while let Some(ch) = chars.next() {
        if ch == '-' && chars.peek() == Some(&'-') {
            chars.next();
            if !token.is_empty() {
                tokens.push(std::mem::take(&mut token));
            }
            for comment_char in chars.by_ref() {
                if comment_char == '\n' {
                    break;
                }
            }
        } else if ch == '/' && chars.peek() == Some(&'*') {
            chars.next();
            if !token.is_empty() {
                tokens.push(std::mem::take(&mut token));
            }
            let mut previous = None;
            for comment_char in chars.by_ref() {
                if previous == Some('*') && comment_char == '/' {
                    break;
                }
                previous = Some(comment_char);
            }
        } else if ch.is_ascii_alphanumeric() || ch == '_' {
            token.push(ch);
        } else if !token.is_empty() {
            tokens.push(std::mem::take(&mut token));
        }

        if tokens.len() >= limit {
            break;
        }
    }

    if tokens.len() < limit && !token.is_empty() {
        tokens.push(token);
    }
    tokens
}

fn parse_delimiter_command(line: &str) -> Option<&str> {
    let line = line.trim();
    if line.eq_ignore_ascii_case("delimiter;") {
        return Some(";");
    }
    let bytes = line.as_bytes();
    let rest = if bytes.len() > 10
        && (bytes[..10].eq_ignore_ascii_case(b"delimiter ") || bytes[..10].eq_ignore_ascii_case(b"delimiter\t"))
    {
        Some(&line[10..])
    } else {
        None
    };
    rest.map(|r| r.trim()).filter(|r| !r.is_empty())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PsqlControlCommand {
    OnErrorStop,
    ClientDisplay,
}

fn parse_ignorable_psql_control_command(line: &str) -> Option<PsqlControlCommand> {
    let mut parts = line.split_whitespace();
    let command = parts.next()?;

    if command.eq_ignore_ascii_case("\\echo") {
        // Display-only output can be omitted, but another meta-command on the
        // same line or psql's backtick command substitution must not be ignored.
        let arguments = &line[line.find(command)? + command.len()..];
        return (!arguments.contains(['\\', '`'])).then_some(PsqlControlCommand::ClientDisplay);
    }

    if command.eq_ignore_ascii_case("\\timing") {
        let valid =
            parts.next().is_none_or(|value| value.eq_ignore_ascii_case("on") || value.eq_ignore_ascii_case("off"));
        return (valid && parts.next().is_none()).then_some(PsqlControlCommand::ClientDisplay);
    }

    if !command.eq_ignore_ascii_case("\\set") {
        return None;
    }
    let variable = parts.next()?;
    let value = parts.next()?;
    if parts.next().is_some() {
        return None;
    }

    match variable.to_ascii_uppercase().as_str() {
        "ON_ERROR_STOP" if matches!(value.to_ascii_lowercase().as_str(), "on" | "true" | "1") => {
            Some(PsqlControlCommand::OnErrorStop)
        }
        "VERBOSITY" if matches!(value.to_ascii_lowercase().as_str(), "default" | "verbose" | "terse" | "sqlstate") => {
            Some(PsqlControlCommand::ClientDisplay)
        }
        _ => None,
    }
}

fn preprocess_psql_control_commands(sql: &str, profile: SqlDialectProfile) -> (String, bool) {
    let mut output = String::with_capacity(sql.len());
    let mut scanner = SqlScanner::with_profile(profile);
    let mut offset = 0usize;
    let mut stop_on_error = false;

    for segment in sql.split_inclusive('\n') {
        let line = segment.strip_suffix('\n').unwrap_or(segment);
        let command = (!scanner.is_masked()).then(|| parse_ignorable_psql_control_command(line.trim())).flatten();
        if let Some(command) = command {
            stop_on_error |= command == PsqlControlCommand::OnErrorStop;
            // Cursor positions arrive as UTF-16 offsets from the editor. Keep
            // those offsets stable even when display text contains emoji.
            for ch in line.chars() {
                if ch.is_whitespace() {
                    output.push(ch);
                } else {
                    output.extend(std::iter::repeat_n(' ', ch.len_utf16()));
                }
            }
            if segment.ends_with('\n') {
                output.push('\n');
                scanner.step(sql, offset + line.len(), '\n');
            }
        } else {
            output.push_str(segment);
            for (relative_idx, ch) in segment.char_indices() {
                scanner.step(sql, offset + relative_idx, ch);
            }
        }
        offset += segment.len();
    }

    (output, stop_on_error)
}

pub fn statement_summary(statement: &str) -> String {
    const MAX_LEN: usize = 120;

    // Stop at the preview boundary even for a multi-megabyte literal.
    let mut summary = String::with_capacity(MAX_LEN);
    let mut space = false;
    let mut remaining = MAX_LEN;
    for ch in statement.chars() {
        if ch.is_whitespace() {
            space = !summary.is_empty();
            continue;
        }
        if space {
            summary.push(' ');
            remaining -= 1;
            if remaining == 0 {
                break;
            }
            space = false;
        }
        summary.push(ch);
        remaining -= 1;
        if remaining == 0 {
            break;
        }
    }
    summary
}

pub fn prepare_sql_file_statement(
    statement: &str,
    db_type: &DatabaseType,
    driver_profile: Option<&str>,
) -> SqlFileStatementAction {
    let statement = statement.trim();
    let postgres_statement =
        (*db_type == DatabaseType::Postgres).then(|| strip_postgres_pg_dump_guard_command(statement)).flatten();
    let statement = postgres_statement.as_deref().unwrap_or(statement).trim();
    if statement.is_empty()
        || (*db_type == DatabaseType::Postgres
            && postgres_statement.is_some()
            && !has_executable_sql_with_options(
                statement,
                SqlParsingOptions::for_database_type(DatabaseType::Postgres),
            ))
    {
        return SqlFileStatementAction::Skip;
    }

    let is_mysql_compatible_target = is_mysql_compatible_import_target(db_type, driver_profile);
    if is_mysql_compatible_target && is_mysql_lock_table_statement(statement) {
        return SqlFileStatementAction::Skip;
    }

    let Some(body) = mysql_executable_comment_body(statement) else {
        if is_mysql_compatible_target && is_mysql_session_restore_statement(statement) {
            return SqlFileStatementAction::Skip;
        }
        return SqlFileStatementAction::Execute(if is_mysql_compatible_target {
            normalize_mysql_sql_file_charset(statement)
        } else {
            statement.to_string()
        });
    };

    if !is_mysql_compatible_target {
        return SqlFileStatementAction::Skip;
    }

    let body = body.trim();
    if body.is_empty() || is_mysql_key_toggle_statement(body) || is_mysql_session_restore_statement(body) {
        return SqlFileStatementAction::Skip;
    }

    SqlFileStatementAction::Execute(normalize_mysql_sql_file_charset(body))
}

/// MySQL's `utf8` charset is the legacy 3-byte `utf8mb3` charset.  SQL files
/// are decoded as Unicode before they reach the driver, so executing a file
/// that changes the connection to `utf8` makes otherwise valid 4-byte text
/// (for example emoji) fail or be replaced on MySQL 5.7.  Keep the session
/// charset semantics for other explicit choices, but use the Unicode-capable
/// spelling for this legacy alias during SQL-file imports.
fn normalize_mysql_sql_file_charset(statement: &str) -> String {
    let executable = leading_executable_sql_with_options(statement, SqlParsingOptions::mysql_compatible());
    let prefix_len = statement.len() - executable.len();
    let bytes = executable.as_bytes();
    if bytes.len() < 3 || !bytes[..3].eq_ignore_ascii_case(b"SET") {
        return statement.to_string();
    }
    let mut index = 3;
    if bytes.get(index).is_none_or(|byte| !byte.is_ascii_whitespace()) {
        return statement.to_string();
    }
    while bytes.get(index).is_some_and(|byte| byte.is_ascii_whitespace()) {
        index += 1;
    }
    if bytes.len() < index + 5 || !bytes[index..index + 5].eq_ignore_ascii_case(b"NAMES") {
        return statement.to_string();
    }
    index += 5;
    if bytes.get(index).is_none_or(|byte| !byte.is_ascii_whitespace()) {
        return statement.to_string();
    }
    while bytes.get(index).is_some_and(|byte| byte.is_ascii_whitespace()) {
        index += 1;
    }
    let charset_start = index;
    while bytes.get(index).is_some_and(|byte| !byte.is_ascii_whitespace() && *byte != b';') {
        index += 1;
    }
    let name = &executable[charset_start..index];
    if !name.eq_ignore_ascii_case("utf8") && !name.eq_ignore_ascii_case("utf8mb3") {
        return statement.to_string();
    }
    // An explicit `COLLATE` clause may name a collation that is not valid for
    // utf8mb4 (for example `utf8_general_ci`); rewriting only the charset name
    // would leave the statement failing with ERROR 1273, which is worse than
    // the legacy charset it started with. Keep such statements verbatim.
    let mut after_name = index;
    while bytes.get(after_name).is_some_and(|byte| byte.is_ascii_whitespace()) {
        after_name += 1;
    }
    if bytes.len() >= after_name + 7 && bytes[after_name..after_name + 7].eq_ignore_ascii_case(b"COLLATE") {
        return statement.to_string();
    }

    let mut normalized = String::with_capacity(statement.len() + 2);
    normalized.push_str(&statement[..prefix_len + charset_start]);
    normalized.push_str("utf8mb4");
    normalized.push_str(&statement[prefix_len + index..]);
    normalized
}

fn strip_postgres_pg_dump_guard_command(statement: &str) -> Option<String> {
    let executable =
        leading_executable_sql_with_options(statement, SqlParsingOptions::for_database_type(DatabaseType::Postgres));
    let line_end = executable.find('\n').unwrap_or(executable.len());
    if !is_postgres_pg_dump_guard_command(&executable[..line_end]) {
        return None;
    }

    let prefix_len = statement.len() - executable.len();
    let suffix_start = prefix_len + line_end + usize::from(line_end < executable.len());
    let mut prepared = String::with_capacity(statement.len());
    prepared.push_str(&statement[..prefix_len]);
    prepared.push_str(&statement[suffix_start..]);
    Some(prepared)
}

fn is_postgres_pg_dump_guard_command(line: &str) -> bool {
    let mut parts = line.split_whitespace();
    let Some(command) = parts.next() else {
        return false;
    };
    if !matches!(command, "\\restrict" | "\\unrestrict") {
        return false;
    }

    let Some(key) = parts.next() else {
        return false;
    };
    parts.next().is_none() && key.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

pub fn optimize_sql_file_import_statements(
    statements: &[String],
    db_type: Option<DatabaseType>,
    driver_profile: Option<&str>,
) -> Vec<SqlFileImportStatement> {
    optimize_sql_file_import_statements_with_max_insert_batch_statements(
        statements,
        db_type,
        driver_profile,
        SQL_FILE_INSERT_BATCH_MAX_STATEMENTS,
    )
}

pub fn optimize_sql_file_import_statements_with_max_insert_batch_statements(
    statements: &[String],
    db_type: Option<DatabaseType>,
    driver_profile: Option<&str>,
    max_insert_batch_statements: usize,
) -> Vec<SqlFileImportStatement> {
    let mut optimized = Vec::new();
    let mut pending_insert: Option<PendingInsertBatch> = None;
    let merge_adjacent_inserts =
        db_type.as_ref().is_none_or(|db_type| !is_mysql_compatible_import_target(db_type, driver_profile));
    let insert_batch_syntax = insert_batch_syntax(db_type.as_ref());
    let uses_sqlite_syntax = db_type.is_some_and(SqlDialectProfile::is_sqlite_database);

    for statement in statements {
        let action = db_type
            .as_ref()
            .map(|db_type| prepare_sql_file_statement(statement, db_type, driver_profile))
            .unwrap_or_else(|| SqlFileStatementAction::Execute(statement.trim().to_string()));

        match action {
            SqlFileStatementAction::Skip => {
                flush_pending_insert(&mut optimized, &mut pending_insert);
                optimized.push(SqlFileImportStatement {
                    kind: SqlFileImportStatementKind::Skip,
                    sql: statement.trim().to_string(),
                    source_sqls: vec![statement.trim().to_string()],
                    source_statement_count: 1,
                });
            }
            SqlFileStatementAction::Execute(sql) => {
                // A single extended INSERT (mysqldump emits one per table) can be
                // far larger than the failure-log capture limit and, on a small
                // `max_allowed_packet`, than one protocol packet. Split it at
                // top-level tuple boundaries so the database never receives an
                // oversized statement whose failure detail the log would then
                // have to truncate.
                if let Some(parts) =
                    split_oversized_insert_statement(&sql, db_type, driver_profile, SQL_FILE_INSERT_STATEMENT_MAX_BYTES)
                {
                    flush_pending_insert(&mut optimized, &mut pending_insert);
                    optimized.extend(parts.into_iter().map(|part| SqlFileImportStatement {
                        kind: SqlFileImportStatementKind::Execute,
                        source_sqls: vec![part.clone()],
                        sql: part,
                        source_statement_count: 1,
                    }));
                    continue;
                }
                // Combining separate MySQL INSERT statements changes session
                // semantics such as LAST_INSERT_ID(), so execute them with the
                // same statement boundaries as the source file.
                let mergeable_insert = merge_adjacent_inserts
                    .then(|| {
                        let options = db_type.map(SqlParsingOptions::for_database_type).unwrap_or_default();
                        // A subquery may look up a row that an earlier INSERT in the file
                        // just added. Inside one merged statement it would not see it.
                        parse_mergeable_insert(&sql, options)
                            .filter(|insert| !may_contain_subquery(&insert.values, uses_sqlite_syntax))
                    })
                    .flatten();
                if let Some(insert) = mergeable_insert {
                    match pending_insert.as_mut() {
                        Some(batch) if batch.can_accept(&insert, max_insert_batch_statements) => batch.push(insert),
                        Some(_) => {
                            flush_pending_insert(&mut optimized, &mut pending_insert);
                            pending_insert = Some(PendingInsertBatch::new(insert, insert_batch_syntax));
                        }
                        None => {
                            pending_insert = Some(PendingInsertBatch::new(insert, insert_batch_syntax));
                        }
                    }
                } else {
                    flush_pending_insert(&mut optimized, &mut pending_insert);
                    optimized.push(SqlFileImportStatement {
                        kind: SqlFileImportStatementKind::Execute,
                        sql: sql.clone(),
                        source_sqls: vec![sql],
                        source_statement_count: 1,
                    });
                }
            }
        }
    }

    flush_pending_insert(&mut optimized, &mut pending_insert);
    optimized
}

fn flush_pending_insert(optimized: &mut Vec<SqlFileImportStatement>, pending_insert: &mut Option<PendingInsertBatch>) {
    if let Some(batch) = pending_insert.take() {
        optimized.push(SqlFileImportStatement {
            kind: SqlFileImportStatementKind::Execute,
            sql: batch.to_sql(),
            source_sqls: batch.source_sqls,
            source_statement_count: batch.source_statement_count,
        });
    }
}

const SQL_FILE_INSERT_BATCH_MAX_STATEMENTS: usize = 500;
const SQL_FILE_INSERT_BATCH_MAX_BYTES: usize = 4 * 1024 * 1024;
/// Largest single statement DBX plans for an SQL file import.
///
/// 256 KiB keeps one statement small enough for a conservative MySQL packet
/// budget and for a failing statement to be captured in full by the failure
/// log, which only ever records the statement text up to a cap. Anything larger
/// that is a plain multi-row `INSERT ... VALUES (...), (...)` is split at tuple
/// boundaries; other oversized statements are left untouched.
pub const SQL_FILE_INSERT_STATEMENT_MAX_BYTES: usize = 256 * 1024;

/// How a merged insert batch must be spelled for its target dialect.
///
/// Oracle-family servers reject the MySQL multi-row `VALUES (…), (…)` form, so
/// merging there has to produce `INSERT ALL … SELECT 1 FROM dual` instead.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InsertBatchSyntax {
    MultiRowValues,
    OracleInsertAll,
}

fn insert_batch_syntax(db_type: Option<&DatabaseType>) -> InsertBatchSyntax {
    match db_type {
        Some(DatabaseType::Oracle | DatabaseType::OceanbaseOracle) => InsertBatchSyntax::OracleInsertAll,
        _ => InsertBatchSyntax::MultiRowValues,
    }
}

#[derive(Debug, Clone)]
struct MergeableInsert {
    prefix: String,
    prefix_key: String,
    values: String,
    sql: String,
}

#[derive(Debug, Clone)]
struct PendingInsertBatch {
    prefix: String,
    prefix_key: String,
    values: Vec<String>,
    source_sqls: Vec<String>,
    source_statement_count: usize,
    byte_len: usize,
    syntax: InsertBatchSyntax,
}

impl PendingInsertBatch {
    fn new(insert: MergeableInsert, syntax: InsertBatchSyntax) -> Self {
        let byte_len = insert.prefix.len() + insert.values.len() + 16;
        Self {
            syntax,
            prefix: insert.prefix,
            prefix_key: insert.prefix_key,
            values: vec![insert.values],
            source_sqls: vec![insert.sql],
            source_statement_count: 1,
            byte_len,
        }
    }

    fn can_accept(&self, insert: &MergeableInsert, max_insert_batch_statements: usize) -> bool {
        self.prefix_key == insert.prefix_key
            && self.source_statement_count < max_insert_batch_statements
            && self.byte_len + insert.values.len() + 3 <= SQL_FILE_INSERT_BATCH_MAX_BYTES
    }

    fn push(&mut self, insert: MergeableInsert) {
        self.byte_len += insert.values.len() + 3;
        self.values.push(insert.values);
        self.source_sqls.push(insert.sql);
        self.source_statement_count += 1;
    }

    fn to_sql(&self) -> String {
        if self.source_statement_count == 1 {
            return self.source_sqls.first().cloned().unwrap_or_default();
        }
        if self.syntax == InsertBatchSyntax::OracleInsertAll {
            if let Some(target) = oracle_insert_all_target(&self.prefix) {
                let mut sql = String::with_capacity(
                    self.byte_len + "INSERT ALL\n".len() + "SELECT 1 FROM dual".len() + target.len() + 14,
                );
                sql.push_str("INSERT ALL\n");
                for values in &self.values {
                    sql.push_str("INTO ");
                    sql.push_str(target);
                    sql.push_str(" VALUES ");
                    sql.push_str(values);
                    sql.push('\n');
                }
                sql.push_str("SELECT 1 FROM dual");
                return sql;
            }
        }
        format!("{} VALUES\n{}", self.prefix, self.values.join(",\n"))
    }
}

/// The `table (columns)` part of `INSERT INTO table (columns) VALUES …`, used
/// as the repeated `INTO` clause of an `INSERT ALL` batch.
fn oracle_insert_all_target(prefix: &str) -> Option<&str> {
    let mut scanner = SqlScanner::default();
    let mut seen_insert = false;
    for (idx, ch) in prefix.char_indices() {
        scanner.step(prefix, idx, ch);
        if scanner.is_masked() {
            continue;
        }
        if !seen_insert {
            seen_insert = keyword_at(prefix, idx, "insert");
            continue;
        }
        if keyword_at(prefix, idx, "into") {
            let target = prefix[idx + "into".len()..].trim();
            return (!target.is_empty()).then_some(target);
        }
    }
    None
}

fn parse_mergeable_insert(sql: &str, options: SqlParsingOptions) -> Option<MergeableInsert> {
    let executable = leading_executable_sql_with_options(sql, options).trim().trim_end_matches(';').trim();
    if !starts_with_keyword(executable, "insert") {
        return None;
    }

    let (values_start, values_end) = find_top_level_values_keyword(executable)?;
    let prefix_without_values = executable[..values_start].trim_end();
    let values = executable[values_end..].trim();
    let values = parse_insert_values_tail(values)?;

    let prefix = prefix_without_values.to_string();
    Some(MergeableInsert {
        prefix_key: normalize_insert_prefix_key(&prefix),
        prefix,
        values,
        sql: executable.to_string(),
    })
}

/// Whether an INSERT's values may read a table through `(SELECT ...)`,
/// `(WITH ... SELECT ...)`, PostgreSQL's `(TABLE ...)`, or SQLite's `IN table`
/// shorthand. Text that mentions a parenthesized query is told apart only when
/// every value is a number, NULL or a string without
/// backslashes, which all dialects read alike. Any other match counts: that row only
/// loses batching, while a missed subquery would store wrong data.
fn may_contain_subquery(values: &str, uses_sqlite_syntax: bool) -> bool {
    use regex::Regex;
    use std::sync::LazyLock;

    static SUBQUERY_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?is)\((?:\s|/\*.*?\*/|--[^\n]*\n)*(?:WITH\b.*?\b)?(?:SELECT|TABLE)\b")
            .expect("valid subquery regex")
    });
    static LITERALS_RE: LazyLock<Regex> = LazyLock::new(|| {
        let value = r"(?:null|[+-]?[0-9]+(?:\.[0-9]+)?|'(?:[^'\\]|'')*')";
        let row = format!(r"\(\s*{value}(?:\s*,\s*{value})*\s*\)");
        Regex::new(&format!(r"(?i)\A\s*{row}(?:\s*,\s*{row})*\s*\z")).expect("valid literals regex")
    });
    static IN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\bin\b").expect("valid IN regex"));

    if SUBQUERY_RE.is_match(values) && !LITERALS_RE.is_match(values) {
        return true;
    }
    if !uses_sqlite_syntax || !IN_RE.is_match(values) {
        return false;
    }

    // In SQLite both `IN table` and `IN table_function(...)` stand for
    // a SELECT, even when no SELECT keyword occurs in the statement.
    let Ok(tokens) = Tokenizer::new(&SQLiteDialect {}, values).tokenize() else {
        return true;
    };
    let mut tokens = tokens.iter().filter(|token| !matches!(token, Token::Whitespace(_))).peekable();
    while let Some(token) = tokens.next() {
        if matches!(token, Token::Word(word) if word.keyword == Keyword::IN)
            && tokens.peek().is_some_and(|next| **next != Token::LParen)
        {
            return true;
        }
    }
    false
}

fn find_top_level_values_keyword(sql: &str) -> Option<(usize, usize)> {
    let mut scanner = SqlScanner::default();
    let mut depth = 0usize;

    for (idx, ch) in sql.char_indices() {
        scanner.step(sql, idx, ch);
        if scanner.is_masked() {
            continue;
        }

        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            _ if depth == 0 => {
                for keyword in ["values", "value"] {
                    if keyword_at(sql, idx, keyword) {
                        return Some((idx, idx + keyword.len()));
                    }
                }
            }
            _ => {}
        }
    }

    None
}

fn parse_insert_values_tail(tail: &str) -> Option<String> {
    let tail = tail.trim().trim_end_matches(';').trim();
    if tail.is_empty() {
        return None;
    }

    let mut scanner = SqlScanner::default();
    let mut depth = 0usize;
    let mut saw_tuple = false;
    let mut expecting_tuple = true;

    for (idx, ch) in tail.char_indices() {
        scanner.step(tail, idx, ch);
        if scanner.is_masked() {
            continue;
        }

        if expecting_tuple {
            if ch.is_whitespace() || (saw_tuple && ch == ',') {
                continue;
            }
            if ch != '(' {
                return None;
            }
            expecting_tuple = false;
            saw_tuple = true;
            depth = 1;
            continue;
        }

        match ch {
            '(' => depth += 1,
            ')' => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    expecting_tuple = true;
                }
            }
            ',' if depth == 0 => {}
            _ if depth == 0 && !ch.is_whitespace() => return None,
            _ => {}
        }
    }

    if saw_tuple && depth == 0 {
        Some(tail.to_string())
    } else {
        None
    }
}

/// Splits a plain multi-row `INSERT ... VALUES (...), (...)` that is larger than
/// `max_statement_bytes` into several statements that each fit the cap.
///
/// Splitting happens only at top-level tuple boundaries and only for
/// MySQL-compatible import targets, where a single extended INSERT is the
/// common shape of a dump and can otherwise exceed a small
/// `max_allowed_packet` (or fill the whole failure-log capture budget). Every
/// returned statement repeats the original `INSERT INTO ...` prefix, so the
/// inserted rows and their order are unchanged.
///
/// Returns `None` when the statement does not need splitting or cannot be split
/// safely (not a plain multi-row INSERT, already within the cap, a suffix such
/// as `ON DUPLICATE KEY UPDATE`, or a single tuple larger than the cap). In
/// those cases the caller keeps the statement exactly as written.
pub fn split_oversized_insert_statement(
    sql: &str,
    db_type: Option<DatabaseType>,
    driver_profile: Option<&str>,
    max_statement_bytes: usize,
) -> Option<Vec<String>> {
    // Avoid scanning every value in normal-sized INSERTs just to check
    // whether splitting is needed. Allow for normalizing "VALUE(" to
    // " VALUES (" with a trailing semicolon, even without surrounding spaces.
    if sql.len().saturating_add(4) <= max_statement_bytes {
        return None;
    }
    let db_type = db_type?;
    if !is_mysql_compatible_import_target(&db_type, driver_profile) {
        return None;
    }
    let options = SqlParsingOptions::for_database_type(db_type);
    let insert = parse_mergeable_insert(sql, options)?;
    split_insert_value_tuples(insert, options, max_statement_bytes)
}

fn split_insert_value_tuples(
    insert: MergeableInsert,
    options: SqlParsingOptions,
    max_statement_bytes: usize,
) -> Option<Vec<String>> {
    const VALUES_PREFIX: &str = " VALUES ";
    let overhead = insert.prefix.len() + VALUES_PREFIX.len() + 1;
    if overhead + insert.values.len() <= max_statement_bytes {
        return None;
    }
    let budget = max_statement_bytes.checked_sub(overhead)?;
    let ranges = insert_value_tuple_ranges(&insert.values, options)?;
    if ranges.len() < 2 {
        return None;
    }

    let mut parts: Vec<String> = Vec::new();
    let mut current = String::new();
    for (start, end) in ranges {
        let tuple = &insert.values[start..end];
        if tuple.len() > budget {
            // A single tuple alone cannot fit: splitting further would not make
            // the statement safe, so leave the original untouched and let the
            // database report its own size error.
            return None;
        }
        let separator = if current.is_empty() { 0 } else { ",\n".len() };
        if !current.is_empty() && current.len() + separator + tuple.len() > budget {
            parts.push(std::mem::take(&mut current));
        }
        if !current.is_empty() {
            current.push_str(",\n");
        }
        current.push_str(tuple);
    }
    if !current.is_empty() {
        parts.push(current);
    }
    if parts.len() < 2 {
        return None;
    }

    Some(parts.into_iter().map(|values| format!("{}{VALUES_PREFIX}{values};", insert.prefix)).collect())
}

/// Byte ranges of the top-level `(...)` tuples in an INSERT values tail.
fn insert_value_tuple_ranges(values: &str, options: SqlParsingOptions) -> Option<Vec<(usize, usize)>> {
    let mut scanner = SqlScanner::with_profile(options.profile);
    let mut depth = 0usize;
    let mut ranges = Vec::new();
    let mut tuple_start = 0usize;

    for (idx, ch) in values.char_indices() {
        scanner.step(values, idx, ch);
        if scanner.is_masked() {
            continue;
        }
        match ch {
            '(' => {
                if depth == 0 {
                    tuple_start = idx;
                }
                depth += 1;
            }
            ')' => {
                if depth == 0 {
                    return None;
                }
                depth -= 1;
                if depth == 0 {
                    ranges.push((tuple_start, idx + ch.len_utf8()));
                }
            }
            ',' if depth == 0 => {}
            _ if depth == 0 && !ch.is_whitespace() => return None,
            _ => {}
        }
    }

    (depth == 0 && !ranges.is_empty()).then_some(ranges)
}

#[derive(Default)]
struct SqlScanner {
    profile: SqlDialectProfile,
    in_single_quote: bool,
    single_quote_escape_string: bool,
    in_double_quote: bool,
    in_backtick: bool,
    bracket: BracketIdentifier,
    in_line_comment: bool,
    block_comment_depth: usize,
    block_opener_star: Option<usize>,
    oracle_q_quote: OracleQQuoteState,
    dollar_quote_tag: Option<String>,
    previous: Option<char>,
}

impl SqlScanner {
    fn with_profile(profile: SqlDialectProfile) -> Self {
        Self { profile, ..Self::default() }
    }

    fn step(&mut self, sql: &str, idx: usize, ch: char) {
        if let Some(tag) = self.dollar_quote_tag.clone() {
            if sql[idx..].starts_with(&tag) {
                self.dollar_quote_tag = None;
            }
            self.previous = Some(ch);
            return;
        }

        let next = next_char_at(sql, idx + ch.len_utf8());
        if self.in_line_comment {
            if ch == '\n' {
                self.in_line_comment = false;
            }
            self.previous = Some(ch);
            return;
        }
        if self.block_comment_depth > 0 {
            // The first * of /* cannot also close the comment in /*/.
            if self.block_opener_star.take() == Some(idx) {
                return;
            }
            if self.profile.supports_nested_block_comments && self.previous == Some('/') && ch == '*' {
                self.block_comment_depth += 1;
                // A nested opener's asterisk must not pair with a following slash as a close.
                self.previous = None;
                return;
            } else if self.previous == Some('*') && ch == '/' {
                self.block_comment_depth -= 1;
                self.previous = None;
                return;
            }
            self.previous = Some(ch);
            return;
        }

        if self.oracle_q_quote.is_open() {
            self.oracle_q_quote.consume(ch, self.previous);
            self.previous = Some(ch);
            return;
        }

        if !self.in_single_quote && !self.in_double_quote && !self.in_backtick {
            if self.profile.supports_bracket_identifiers && self.bracket.consume(ch) {
                self.previous = Some(ch);
                return;
            }
            if self.profile.supports_oracle_q_quotes && ch == '\'' && ends_with_oracle_q_quote_prefix(&sql[..idx]) {
                self.oracle_q_quote.awaiting_delimiter = true;
                self.previous = Some(ch);
                return;
            }
            if (ch == '-' && next == Some('-'))
                || (self.profile.supports_slash_line_comments && ch == '/' && next == Some('/'))
                || (self.profile.supports_hash_line_comments && ch == '#')
                || (self.profile.supports_clickhouse_hash_line_comments
                    && ch == '#'
                    && matches!(next, Some(' ') | Some('!')))
            {
                self.in_line_comment = true;
            } else if ch == '/' && next == Some('*') {
                self.block_comment_depth = 1;
                self.block_opener_star = Some(idx + 1);
                // The opener's own asterisk must not read as a nested opener.
                self.previous = None;
                return;
            } else if let Some(tag) = dollar_quote_tag_at_str(sql, idx, self.profile) {
                self.dollar_quote_tag = Some(tag);
            }
        }

        let single_quote_backslash_escapes = if self.in_single_quote {
            self.single_quote_escape_string
        } else {
            self.profile.supports_backslash_escaped_quotes
        };
        match ch {
            '\'' if !(self.in_double_quote
                || self.in_backtick
                || single_quote_backslash_escapes && self.previous == Some('\\')) =>
            {
                self.in_single_quote = !self.in_single_quote;
                if self.in_single_quote {
                    self.single_quote_escape_string =
                        self.profile.string_escapes(&sql[..idx], self.single_quote_escape_string);
                }
            }
            '"' if !(self.in_single_quote
                || self.in_backtick
                || self.profile.supports_backslash_escaped_quotes && self.previous == Some('\\')) =>
            {
                self.in_double_quote = !self.in_double_quote;
            }
            '`' if self.profile.supports_backtick_identifiers && !self.in_single_quote && !self.in_double_quote => {
                self.in_backtick = !self.in_backtick;
            }
            _ => {}
        }
        self.previous = Some(ch);
    }

    fn is_masked(&self) -> bool {
        self.in_single_quote
            || self.in_double_quote
            || self.in_backtick
            || matches!(self.bracket, BracketIdentifier::Open)
            || self.in_line_comment
            || self.block_comment_depth > 0
            || self.oracle_q_quote.is_open()
            || self.dollar_quote_tag.is_some()
    }
}

fn keyword_at(sql: &str, idx: usize, keyword: &str) -> bool {
    let end = idx + keyword.len();
    sql.get(idx..end).is_some_and(|candidate| candidate.eq_ignore_ascii_case(keyword))
        && sql[..idx].chars().next_back().is_none_or(|ch| !is_sql_ident_char(ch))
        && sql.get(end..).and_then(|tail| tail.chars().next()).is_none_or(|ch| !is_sql_ident_char(ch))
}

fn starts_with_keyword(sql: &str, keyword: &str) -> bool {
    sql.get(..keyword.len()).is_some_and(|candidate| candidate.eq_ignore_ascii_case(keyword))
        && sql.get(keyword.len()..).and_then(|tail| tail.chars().next()).is_none_or(|ch| !is_sql_ident_char(ch))
}

fn is_sql_ident_char(ch: char) -> bool {
    ch == '_' || ch == '$' || ch.is_ascii_alphanumeric()
}

fn normalize_insert_prefix_key(prefix: &str) -> String {
    let mut scanner = SqlScanner::default();
    let mut key = String::with_capacity(prefix.len());
    let mut previous_space = false;

    for (idx, ch) in prefix.char_indices() {
        scanner.step(prefix, idx, ch);
        if scanner.in_single_quote
            || scanner.in_double_quote
            || scanner.in_backtick
            || scanner.dollar_quote_tag.is_some()
        {
            key.push(ch);
            previous_space = false;
            continue;
        }

        if ch.is_whitespace() {
            if !previous_space {
                key.push(' ');
            }
            previous_space = true;
        } else {
            key.push(ch.to_ascii_lowercase());
            previous_space = false;
        }
    }

    key.trim().to_string()
}

pub fn starts_with_executable_sql_keyword(sql: &str, keywords: &[&str]) -> bool {
    starts_with_executable_sql_keyword_with_options(sql, keywords, SqlParsingOptions::default())
}

/// Whether `sql` contains `word` in any ASCII letter case, wherever it occurs.
///
/// sqlparser matches keywords by their ASCII spelling, so a statement without
/// this text cannot contain the keyword. Statement checks use it to skip a
/// full parse (costly for multi-megabyte INSERTs) when the keyword they look
/// for is absent.
pub fn contains_ascii_case_insensitive(sql: &str, word: &str) -> bool {
    word.is_empty() || sql.as_bytes().windows(word.len()).any(|window| window.eq_ignore_ascii_case(word.as_bytes()))
}

/// Like [`starts_with_executable_sql_keyword`], but requires the leading
/// executable words to match a whole sequence. Needed for statements such as
/// GaussDB's `EXECUTE DIRECT`, where the first word alone does not decide
/// whether the statement returns rows. Comments and whitespace between the
/// words are skipped.
pub fn starts_with_executable_sql_keyword_sequence(sql: &str, keywords: &[&str]) -> bool {
    if keywords.is_empty() {
        return false;
    }
    let options = SqlParsingOptions::default();
    let mut offset = 0;
    for keyword in keywords {
        let Some((token, next)) = next_executable_sql_token_with_options(sql, offset, options) else {
            return false;
        };
        if !executable_sql_keyword_matches(token, keyword) {
            return false;
        }
        offset = next;
    }
    true
}

pub fn starts_with_executable_sql_keyword_for_database(sql: &str, keywords: &[&str], db_type: DatabaseType) -> bool {
    starts_with_executable_sql_keyword_with_options(sql, keywords, SqlParsingOptions::for_database_type(db_type))
}

pub fn starts_with_duckdb_result_sql_keyword(sql: &str) -> bool {
    starts_with_executable_sql_keyword(
        sql,
        &[
            "SELECT",
            "SHOW",
            "DESCRIBE",
            "EXPLAIN",
            "WITH",
            "PRAGMA",
            "FROM",
            "SUMMARIZE",
            "SUMMARISE",
            "PIVOT",
            "UNPIVOT",
        ],
    )
}

pub fn starts_with_executable_sql_keyword_with_options(
    sql: &str,
    keywords: &[&str],
    options: SqlParsingOptions,
) -> bool {
    let Some(token) = first_executable_sql_token_with_options(sql, options) else {
        return false;
    };
    keywords.iter().any(|keyword| executable_sql_keyword_matches(token, keyword))
}

fn executable_sql_keyword_matches(token: &str, keyword: &str) -> bool {
    token.eq_ignore_ascii_case(keyword)
        || (keyword.eq_ignore_ascii_case("DESCRIBE") && token.eq_ignore_ascii_case("DESC"))
}

fn is_mysql_compatible_import_profile(profile: &str) -> bool {
    matches!(
        profile,
        "mariadb"
            | "tidb"
            | "oceanbase"
            | "custom_mysql"
            | "doris"
            | "starrocks"
            | "manticoresearch"
            | "selectdb"
            | "goldendb"
    )
}

pub fn supports_connection_level_database_bootstrap_target(
    db_type: &DatabaseType,
    driver_profile: Option<&str>,
) -> bool {
    matches!(db_type, DatabaseType::Mysql | DatabaseType::Doris | DatabaseType::StarRocks | DatabaseType::Goldendb)
        || driver_profile
            .map(|profile| profile.to_ascii_lowercase())
            .is_some_and(|profile| is_mysql_compatible_import_profile(&profile) && profile != "manticoresearch")
}

pub fn is_mysql_compatible_import_target(db_type: &DatabaseType, driver_profile: Option<&str>) -> bool {
    matches!(
        db_type,
        DatabaseType::Mysql
            | DatabaseType::Doris
            | DatabaseType::StarRocks
            | DatabaseType::ManticoreSearch
            | DatabaseType::Goldendb
    ) || driver_profile
        .map(|profile| profile.to_ascii_lowercase())
        .is_some_and(|profile| is_mysql_compatible_import_profile(&profile))
}

fn mysql_executable_comment_body(statement: &str) -> Option<&str> {
    let bytes = statement.as_bytes();
    let start = leading_mysql_executable_comment_start(statement)?;
    let body_start = if bytes.get(start + 2) == Some(&b'!') { start + 3 } else { start + 4 };
    let mut body_start = body_start;
    while body_start < bytes.len() && (bytes[body_start].is_ascii_digit() || bytes[body_start].is_ascii_whitespace()) {
        body_start += 1;
    }

    let close = find_block_comment_close(bytes, body_start, false)?;
    if has_executable_sql(&statement[close + 2..]) {
        return None;
    }

    Some(&statement[body_start..close])
}

fn leading_mysql_executable_comment_start(statement: &str) -> Option<usize> {
    let bytes = statement.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }

        if i + 1 < bytes.len() && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if bytes[i] == b'#' {
            i += 1;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            if i + 2 < bytes.len() && (bytes[i + 2] == b'!' || (i + 3 < bytes.len() && &bytes[i + 2..i + 4] == b"M!")) {
                return Some(i);
            }

            let close = find_block_comment_close(bytes, i + 2, false)?;
            i = close + 2;
            continue;
        }

        return None;
    }

    None
}

/// Locate the closing marker of a block comment, starting immediately after its opener.
pub fn find_block_comment_close(bytes: &[u8], mut start: usize, nested: bool) -> Option<usize> {
    let mut depth = 1usize;
    while start + 1 < bytes.len() {
        if bytes[start] == b'*' && bytes[start + 1] == b'/' {
            depth -= 1;
            if depth == 0 {
                return Some(start);
            }
            start += 2;
            continue;
        }
        if nested && bytes[start] == b'/' && bytes[start + 1] == b'*' {
            depth += 1;
            start += 2;
            continue;
        }
        start += 1;
    }
    None
}

fn is_mysql_key_toggle_statement(statement: &str) -> bool {
    let upper = statement.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_uppercase();
    upper.starts_with("ALTER TABLE ") && (upper.ends_with(" ENABLE KEYS") || upper.ends_with(" DISABLE KEYS"))
}

fn is_mysql_lock_table_statement(statement: &str) -> bool {
    let executable = leading_executable_sql(statement);
    if !starts_with_keyword(executable, "LOCK") && !starts_with_keyword(executable, "UNLOCK") {
        return false;
    }
    let upper = executable.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_uppercase();
    upper == "UNLOCK TABLES" || (upper.starts_with("LOCK TABLES ") && upper.ends_with(" WRITE"))
}

fn is_mysql_session_restore_statement(statement: &str) -> bool {
    let executable = leading_executable_sql_with_options(statement, SqlParsingOptions::mysql_compatible());
    if !starts_with_keyword(executable, "SET") {
        return false;
    }
    let upper = executable.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_uppercase();
    if !upper.starts_with("SET ") {
        return false;
    }

    let assignment = upper.trim_start_matches("SET ").trim();
    if assignment.starts_with('@') {
        return false;
    }

    assignment.contains("= @OLD_")
        || assignment.contains("=@OLD_")
        || assignment.contains("= @SAVED_")
        || assignment.contains("=@SAVED_")
}

fn leading_executable_sql(sql: &str) -> &str {
    leading_executable_sql_with_options(sql, SqlParsingOptions::default())
}

fn leading_executable_sql_with_options(sql: &str, options: SqlParsingOptions) -> &str {
    let bytes = sql.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }

        if i >= bytes.len() {
            break;
        }

        if i + 1 < bytes.len() && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if options.profile.supports_slash_line_comments
            && i + 1 < bytes.len()
            && bytes[i] == b'/'
            && bytes[i + 1] == b'/'
        {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if options.profile.supports_clickhouse_hash_line_comments
            && bytes[i] == b'#'
            && i + 1 < bytes.len()
            && matches!(bytes[i + 1], b' ' | b'!')
        {
            i += 1;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if options.profile.supports_hash_line_comments && bytes[i] == b'#' {
            i += 1;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            if i + 2 < bytes.len() && (bytes[i + 2] == b'!' || (i + 3 < bytes.len() && &bytes[i + 2..i + 4] == b"M!")) {
                break;
            }

            let Some(close) = find_block_comment_close(bytes, i + 2, options.profile.supports_nested_block_comments)
            else {
                return &sql[sql.len()..];
            };
            i = close + 2;
            continue;
        }

        break;
    }

    &sql[i..]
}

fn next_executable_sql_token_with_options(
    sql: &str,
    mut i: usize,
    options: SqlParsingOptions,
) -> Option<(&str, usize)> {
    let bytes = sql.as_bytes();

    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'(') {
            i += 1;
        }

        if i >= bytes.len() {
            break;
        }

        if i + 1 < bytes.len() && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if options.profile.supports_slash_line_comments
            && i + 1 < bytes.len()
            && bytes[i] == b'/'
            && bytes[i + 1] == b'/'
        {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if options.profile.supports_clickhouse_hash_line_comments
            && bytes[i] == b'#'
            && i + 1 < bytes.len()
            && matches!(bytes[i + 1], b' ' | b'!')
        {
            i += 1;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if options.profile.supports_hash_line_comments && bytes[i] == b'#' {
            i += 1;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            if i + 2 < bytes.len() && (bytes[i + 2] == b'!' || (i + 3 < bytes.len() && &bytes[i + 2..i + 4] == b"M!")) {
                i += if bytes[i + 2] == b'!' { 3 } else { 4 };
                while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i].is_ascii_whitespace()) {
                    i += 1;
                }
                break;
            }

            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }

        break;
    }

    let start = i;
    while i < bytes.len() && (bytes[i].is_ascii_alphabetic() || bytes[i] == b'_') {
        i += 1;
    }

    (i > start).then_some((&sql[start..i], i))
}

fn first_executable_sql_token_with_options(sql: &str, options: SqlParsingOptions) -> Option<&str> {
    next_executable_sql_token_with_options(sql, 0, options).map(|(token, _)| token)
}

fn starts_with_oracle_plsql_block(sql: &str) -> bool {
    OraclePlSqlBlock::parse(sql).starts_block()
}

/// Whether a statement must stay a single statement instead of being cut at its inner
/// semicolons: Oracle PL/SQL blocks for Oracle-like dialects, and the Oracle-style routine bodies
/// that PostgreSQL-family connections reach on a GaussDB/openGauss Oracle-compatibility server.
fn keeps_oracle_style_block_together(options: SqlParsingOptions, statement_head: &str) -> bool {
    if options.profile.supports_oracle_plsql_blocks {
        return starts_with_oracle_plsql_block(statement_head);
    }
    options.profile.supports_oracle_style_routine_bodies && starts_with_oracle_style_routine_body(statement_head)
}

/// Whether this T-SQL batch declares a variable/table variable at batch
/// scope. `DECLARE` inside a stored-module body is routine-local, so module DDL
/// stays excluded; T-SQL variables declared in control-flow blocks are still
/// batch-scoped, and splitting later `@var` references onto their own
/// executions would fail with "Must declare the scalar variable" (#13824).
fn keeps_sqlserver_declare_batch(options: SqlParsingOptions, statement_head: &str) -> bool {
    if !options.profile.keeps_sqlserver_control_flow_batches {
        return false;
    }
    let bytes = statement_head.as_bytes();
    if bytes.len() < 7 || !bytes.windows(7).any(|window| window.eq_ignore_ascii_case(b"declare")) {
        return false;
    }
    if starts_with_sqlserver_module_ddl(statement_head) {
        return false;
    }
    sqlserver_top_level_tokens(statement_head).iter().any(|token| {
        let prefixed = token.start > 0 && matches!(bytes[token.start - 1], b'@' | b'#' | b'$');
        !prefixed && token.is_word("DECLARE")
    })
}

/// Whether the statement opened so far is a T-SQL control-flow batch that the
/// `;`-statement splitter must keep whole: an `IF`/`WHILE` batch (its block
/// body keeps the splitter going; a branchless one is a single statement
/// anyway), or a top-level `BEGIN` that opens a real block (`BEGIN TRY ... END
/// TRY BEGIN CATCH ... END CATCH` counts as one). `BEGIN TRAN[SACTION]` and
/// friends have no matching `END` and stay split per statement. Only meaningful
/// when the profile keeps such batches (`keeps_sqlserver_control_flow_batches`).
///
/// A module batch (`CREATE`/`ALTER PROCEDURE|PROC|FUNCTION|TRIGGER|VIEW ...
/// AS BEGIN ... END`, #15087) takes the same path: its body semicolons are
/// syntax, and the batch ends where the block stack closes — so a final `END`
/// without its own `;` still does not swallow the next statement. A native SQL
/// Server connection uses this plain splitter; only agent pools split on `GO`.
fn keeps_sqlserver_control_flow_batch(options: SqlParsingOptions, statement_head: &str) -> bool {
    if !options.profile.keeps_sqlserver_control_flow_batches {
        return false;
    }
    let tokens = sqlserver_top_level_tokens(statement_head);
    let Some(first) = tokens.first() else {
        return false;
    };
    if first.is_word("IF") || first.is_word("WHILE") {
        return true;
    }
    if first.is_word("BEGIN") && sqlserver_starts_block_batch(&tokens) {
        return true;
    }
    keeps_sqlserver_module_batch(options, statement_head)
}

/// Whether the buffered statement is a T-SQL module batch (`CREATE`/`ALTER
/// PROCEDURE|PROC|FUNCTION|TRIGGER|VIEW ... AS BEGIN ... END`) whose body has
/// already opened a `BEGIN` block, so its inner semicolons are body syntax and
/// not statement boundaries. A native SQL Server connection splits scripts with
/// the plain statement splitter (only agent pools split on `GO`), so without
/// this a routine body is cut at its first inner `;` and the server rejects the
/// fragments (#15087).
///
/// Modules whose body has no `BEGIN` block keep the historical per-semicolon
/// split: there is no block nesting that could tell body semicolons apart from
/// statement boundaries, and a `CREATE VIEW ... AS SELECT` must not swallow the
/// statements that follow it.
fn keeps_sqlserver_module_batch(options: SqlParsingOptions, statement_head: &str) -> bool {
    options.profile.keeps_sqlserver_module_batch_at_cursor
        && starts_with_sqlserver_module_ddl(statement_head)
        && sqlserver_module_batch_opens_begin_block(statement_head)
}

/// Whether the module batch's head has opened a `BEGIN` block body. This stays
/// true after the block closes, so the batch is still recognised at its final
/// `END` (where `sqlserver_control_flow_open_blocks` is back to zero) and the
/// boundary scanner can end it there instead of waiting for the next `;`.
fn sqlserver_module_batch_opens_begin_block(statement_head: &str) -> bool {
    let tokens = sqlserver_top_level_tokens(statement_head);
    tokens.iter().enumerate().any(|(index, token)| token.is_word("BEGIN") && sqlserver_begins_block(&tokens, index))
}

/// Top-level `BEGIN`/`CASE` blocks the T-SQL statement has left open at its
/// end. `END TRY` immediately followed by `BEGIN CATCH` continues the TRY
/// block, so the pair keeps the depth open instead of ending the batch
/// (#13051). Tokens inside strings, bracketed identifiers, comments and
/// parentheses are ignored, so a nested statement's own blocks do not matter.
fn sqlserver_control_flow_open_blocks(sql: &str) -> usize {
    let tokens = sqlserver_top_level_tokens(sql);
    let mut depth = 0usize;
    let mut carried_try = false;
    for (index, token) in tokens.iter().enumerate() {
        if token.is_word("BEGIN") {
            if !sqlserver_begins_block(&tokens, index) {
                continue;
            }
            if carried_try {
                // `BEGIN CATCH` continues the carried TRY block: the depth the
                // `END TRY` left open is consumed here, not extended.
                carried_try = false;
            } else {
                depth += 1;
            }
            continue;
        }
        if token.is_word("CASE") {
            depth += 1;
            continue;
        }
        if !token.is_word("END") {
            continue;
        }
        let next = tokens.get(index + 1);
        // `END CONVERSATION`/`END DIALOG` close a conversation, not a block.
        if next.is_some_and(|next| next.is_word("CONVERSATION") || next.is_word("DIALOG")) {
            continue;
        }
        if next.is_some_and(|next| next.is_word("TRY"))
            && tokens.get(index + 2).is_some_and(|token| token.is_word("BEGIN"))
            && tokens.get(index + 3).is_some_and(|token| token.is_word("CATCH"))
        {
            // `END TRY` immediately followed by `BEGIN CATCH`: both halves are
            // one batch, so the CATCH block continues the TRY block's span.
            carried_try = true;
            continue;
        }
        depth = depth.saturating_sub(1);
        carried_try = false;
    }
    depth
}

/// Whether the buffered control-flow batch is complete: every top-level
/// `BEGIN`/`CASE` it opened has been closed, so this `;` is a real statement
/// boundary. A batch still open — including one that is mid-typing — keeps the
/// `;` and stays whole.
fn sqlserver_control_flow_batch_is_complete(sql: &str) -> bool {
    sqlserver_control_flow_open_blocks(sql) == 0
}

/// Byte offset just after the `END`/`END TRY`/`END CATCH` that closes the block
/// a `;`-fragment carried into it, when that closure is final (not followed by
/// `ELSE`). T-SQL semicolons are optional, so a batch whose final `END` has no
/// trailing `;` shares its fragment with the next statement; the statement
/// boundary then sits right after the closing token instead of at the next
/// `;`. Mirrors `scanSqlServerControlFlow`'s `closedAt`/`wordAfterClose` in
/// `sqlStatementRanges.ts`: a block opened and closed inside one `;`-free run
/// has no boundary (the whole run stays one statement), and a closure followed
/// by `ELSE` only continues the same `IF`, so a later closure in the same
/// fragment replaces it.
fn sqlserver_control_flow_batch_boundary(sql: &str) -> Option<usize> {
    let tokens = sqlserver_top_level_tokens(sql);
    let mut index = 0usize;
    let mut fragment_start_depth = 0usize;
    while index < tokens.len() {
        // Scan one `;`-delimited fragment with the depth the previous fragment
        // left open; only a closure of that carried depth is a boundary.
        let mut depth = fragment_start_depth;
        let mut carried_try = false;
        let mut boundary: Option<(usize, &str)> = None;
        while index < tokens.len() {
            let token = &tokens[index];
            if token.is_word(";") {
                index += 1;
                break;
            }
            if token.is_word("BEGIN") {
                if sqlserver_begins_block(&tokens, index) {
                    if carried_try {
                        // `BEGIN CATCH` continues the carried TRY block.
                        carried_try = false;
                    } else {
                        depth += 1;
                    }
                }
                index += 1;
                continue;
            }
            if token.is_word("CASE") {
                depth += 1;
                index += 1;
                continue;
            }
            if !token.is_word("END") {
                index += 1;
                continue;
            }
            let next = tokens.get(index + 1);
            // `END CONVERSATION`/`END DIALOG` close a conversation, not a block.
            if next.is_some_and(|next| next.is_word("CONVERSATION") || next.is_word("DIALOG")) {
                index += 1;
                continue;
            }
            if next.is_some_and(|next| next.is_word("TRY"))
                && tokens.get(index + 2).is_some_and(|token| token.is_word("BEGIN"))
                && tokens.get(index + 3).is_some_and(|token| token.is_word("CATCH"))
            {
                // `END TRY BEGIN CATCH` keeps the pair in one batch.
                carried_try = true;
                index += 1;
                continue;
            }
            depth = depth.saturating_sub(1);
            carried_try = false;
            if fragment_start_depth > 0 && depth == 0 {
                // `END TRY`/`END CATCH` are two-token closers: the boundary sits
                // after the pair, and the word after the pair decides finality.
                let paired = next.is_some_and(|next| next.is_word("TRY") || next.is_word("CATCH"));
                let (end_offset, word_after) = if paired {
                    (tokens[index + 1].end, tokens.get(index + 2).map_or("", |token| token.text))
                } else {
                    (token.end, next.map_or("", |token| token.text))
                };
                if boundary.as_ref().is_none_or(|(_, word)| word.eq_ignore_ascii_case("ELSE")) {
                    boundary = Some((end_offset, word_after));
                }
            }
            index += 1;
        }
        if let Some((offset, word_after)) = boundary {
            if !word_after.eq_ignore_ascii_case("ELSE") {
                return Some(offset);
            }
        }
        fragment_start_depth = depth;
    }
    None
}

fn starts_with_oracle_style_routine_body(sql: &str) -> bool {
    OraclePlSqlBlock::parse(sql).starts_oracle_style_routine_body()
}

fn starts_with_postgres_dollar_quoted_routine_prefix(sql: &str) -> bool {
    let block = OraclePlSqlBlock::parse(sql);
    let Some(first) = block.tokens.first() else {
        return false;
    };
    if !first.is_word("CREATE") {
        return false;
    }
    let tokens = OraclePlSqlBlock::skip_create_modifiers(&block.tokens[1..]);
    tokens.first().is_some_and(|token| token.is_any_word(&["FUNCTION", "PROCEDURE"]))
        && block.tokens.iter().rev().find_map(OraclePlSqlToken::as_word) == Some("AS")
}

pub(crate) fn oracle_plsql_block_is_complete(sql: &str) -> bool {
    OraclePlSqlBlock::parse(sql).is_complete()
}

fn starts_with_hana_script_block(sql: &str) -> bool {
    HanaScriptBlock::parse(sql).starts_block()
}

fn hana_script_block_is_complete(sql: &str) -> bool {
    if let Some((_, last_line)) = sql.rsplit_once('\n') {
        if !last_line.trim_start().to_ascii_uppercase().starts_with("END;") {
            return false;
        }
    }
    HanaScriptBlock::parse(sql).is_complete()
}

struct HanaScriptBlock {
    tokens: Vec<OraclePlSqlToken>,
}

impl HanaScriptBlock {
    fn parse(sql: &str) -> Self {
        Self { tokens: oracle_plsql_tokens(sql) }
    }

    fn starts_block(&self) -> bool {
        let Some(first) = self.tokens.first().and_then(OraclePlSqlToken::as_word) else {
            return false;
        };
        if first == "DO" {
            return true;
        }
        let mut index = 1;
        if first == "CREATE"
            && self.tokens.get(index).is_some_and(|token| token.is_word("OR"))
            && self.tokens.get(index + 1).is_some_and(|token| token.is_word("REPLACE"))
        {
            index += 2;
        }
        let Some(object_type) = self.tokens.get(index).and_then(OraclePlSqlToken::as_word) else {
            return false;
        };
        if first != "CREATE" && first != "ALTER" {
            return false;
        }
        if !matches!(object_type, "PROCEDURE" | "FUNCTION" | "TRIGGER") {
            return false;
        }
        // HANA also accepts ALTER PROCEDURE ... RECOMPILE. Only hold a statement
        // as a script block once its SQLScript body is present, otherwise a plain
        // metadata/compilation ALTER would never flush at its semicolon.
        self.tokens.iter().any(|token| token.is_word("BEGIN"))
    }

    fn is_complete(&self) -> bool {
        if !self.starts_block() {
            return false;
        }

        let mut block_depth = 0usize;
        let mut case_depth = 0usize;
        let mut saw_begin = false;

        for (index, token) in self.tokens.iter().enumerate() {
            if token.is_word("BEGIN") {
                if previous_adjacent_word(&self.tokens, index).is_some_and(|previous| previous == "END") {
                    continue;
                }
                block_depth += 1;
                saw_begin = true;
                continue;
            }
            if token.is_word("CASE") {
                if previous_adjacent_word(&self.tokens, index).is_none_or(|previous| previous != "END") {
                    case_depth += 1;
                }
                continue;
            }
            if token.is_word("END") {
                let next = next_adjacent_word(&self.tokens, index);
                if matches!(next, Some("IF" | "FOR" | "WHILE")) {
                    continue;
                }
                if case_depth > 0 {
                    case_depth -= 1;
                } else {
                    block_depth = block_depth.saturating_sub(1);
                }
            }
        }

        saw_begin
            && block_depth == 0
            && case_depth == 0
            && self.tokens.last().is_some_and(OraclePlSqlToken::is_semicolon)
    }
}

fn starts_with_firebird_routine_block(sql: &str) -> bool {
    FirebirdRoutineBlock::parse(sql).starts_block()
}

fn firebird_routine_block_is_complete(sql: &str) -> bool {
    FirebirdRoutineBlock::parse(sql).is_complete()
}

struct FirebirdRoutineBlock {
    tokens: Vec<OraclePlSqlToken>,
}

impl FirebirdRoutineBlock {
    fn parse(sql: &str) -> Self {
        Self { tokens: oracle_plsql_tokens(sql) }
    }

    fn starts_block(&self) -> bool {
        let Some(first) = self.tokens.first().and_then(OraclePlSqlToken::as_word) else {
            return false;
        };
        if first == "EXECUTE" {
            return self.tokens.get(1).is_some_and(|token| token.is_word("BLOCK"));
        }
        if !matches!(first, "CREATE" | "RECREATE" | "ALTER") {
            return false;
        }
        let mut index = 1;
        if self.tokens.get(index).is_some_and(|token| token.is_word("OR"))
            && self.tokens.get(index + 1).is_some_and(|token| token.is_any_word(&["ALTER", "REPLACE"]))
        {
            index += 2;
        }
        let Some(object_type) = self.tokens.get(index).and_then(OraclePlSqlToken::as_word) else {
            return false;
        };
        if object_type == "PACKAGE" {
            if !self.tokens.get(index + 1).is_some_and(|token| token.is_word("BODY")) {
                return false;
            }
        } else if !matches!(object_type, "PROCEDURE" | "FUNCTION" | "TRIGGER") {
            return false;
        }
        if first == "ALTER" {
            // Firebird accepts `ALTER TRIGGER name ACTIVE/INACTIVE;`. Only treat ALTER
            // as a routine block when it defines a body via AS or BEGIN.
            return self.tokens.iter().any(|token| token.is_any_word(&["AS", "BEGIN"]));
        }
        true
    }

    fn is_complete(&self) -> bool {
        self.starts_block() && begin_end_block_is_closed(&self.tokens)
    }
}

/// Whether a `BEGIN ... END` body (with `CASE ... END` expressions inside it)
/// has closed and the statement ends with `;`.
fn begin_end_block_is_closed(tokens: &[OraclePlSqlToken]) -> bool {
    let mut block_depth = 0usize;
    let mut case_depth = 0usize;
    let mut saw_begin = false;

    for (index, token) in tokens.iter().enumerate() {
        if token.is_word("BEGIN") {
            if previous_adjacent_word(tokens, index).is_some_and(|previous| previous == "END") {
                continue;
            }
            block_depth += 1;
            saw_begin = true;
            continue;
        }
        if token.is_word("CASE") {
            if previous_adjacent_word(tokens, index).is_none_or(|previous| previous != "END") {
                case_depth += 1;
            }
            continue;
        }
        if token.is_word("END") {
            if case_depth > 0 {
                case_depth -= 1;
            } else {
                block_depth = block_depth.saturating_sub(1);
            }
        }
    }

    saw_begin && block_depth == 0 && case_depth == 0 && tokens.last().is_some_and(OraclePlSqlToken::is_semicolon)
}

/// SQLite `CREATE [TEMP | TEMPORARY] TRIGGER ...`; its body is `BEGIN ... END`.
fn starts_with_sqlite_trigger_block(sql: &str) -> bool {
    let tokens = oracle_plsql_tokens(sql);
    let mut words = tokens.iter().take(3).map(OraclePlSqlToken::as_word);
    if words.next().flatten() != Some("CREATE") {
        return false;
    }
    match words.next().flatten() {
        Some("TRIGGER") => true,
        Some("TEMP" | "TEMPORARY") => words.next().flatten() == Some("TRIGGER"),
        _ => false,
    }
}

fn sqlite_trigger_block_is_complete(sql: &str) -> bool {
    // SQLite's sqlite3_complete() requires the token suffix "; END ;" for triggers.
    // A WHEN expression can end with CASE ... END immediately before the body's BEGIN.
    let tokens = plsql_tokens_for_dialect(&SQLiteDialect {}, sql).unwrap_or_else(|| oracle_plsql_tokens(sql));
    matches!(
        tokens.as_slice(),
        [.., OraclePlSqlToken::Semicolon, end, OraclePlSqlToken::Semicolon] if end.is_word("END")
    )
}

/// DB2 SQL PL routines embed the body in the DDL text itself
/// (`CREATE [OR REPLACE] PROCEDURE|FUNCTION|TRIGGER ... BEGIN ... END`), so every
/// internal `;` must stay inside the statement instead of terminating it — otherwise
/// the first `DECLARE x DATE;` fragment already fails on the server with SQLCODE -104.
/// `CREATE FUNCTION ... RETURN <expr>;` has no `BEGIN` and keeps splitting normally.
fn starts_with_db2_routine_block(sql: &str) -> bool {
    starts_with_db2_routine_block_tokens(&oracle_plsql_tokens(sql))
}

fn starts_with_db2_routine_block_tokens(tokens: &[OraclePlSqlToken]) -> bool {
    let Some(first) = tokens.first().and_then(OraclePlSqlToken::as_word) else {
        return false;
    };
    if first != "CREATE" {
        return false;
    }
    let mut index = 1;
    if tokens.get(index).is_some_and(|token| token.is_word("OR"))
        && tokens.get(index + 1).is_some_and(|token| token.is_word("REPLACE"))
    {
        index += 2;
    }
    if !tokens.get(index).is_some_and(|token| token.is_any_word(&["PROCEDURE", "FUNCTION", "TRIGGER"])) {
        return false;
    }
    tokens.iter().any(|token| token.is_word("BEGIN"))
}

/// SQL PL control-flow openers tracked on the nesting stack. `FOR` is deliberately
/// absent: it also appears in `SELECT ... FOR UPDATE` and `DECLARE ... HANDLER FOR`,
/// so a `FOR ... DO` loop body is recognized by its `DO`. `REPEAT` is absent for the
/// same reason (it is also a scalar function name); an unmatched `END REPEAT` closer
/// is a harmless no-op on the stack.
const DB2_ROUTINE_BLOCK_OPENERS: &[&str] = &["BEGIN", "CASE", "IF", "LOOP", "WHILE"];
/// Keywords that may directly follow `END` to name the block being closed. A bare
/// `END` — optionally followed by the compound's label — closes the innermost block.
const DB2_ROUTINE_BLOCK_CLOSERS: &[&str] = &["CASE", "FOR", "IF", "LOOP", "REPEAT", "WHILE"];

/// Incremental, resumable port of the former `db2_routine_block_closure_index` walk:
/// [`Db2RoutineBlockTracker`] feeds it only the tokens added since the previous check,
/// so a routine body with N internal semicolons costs O(N) instead of re-tokenizing
/// the whole prefix and re-walking the whole BEGIN/CASE/IF/LOOP/WHILE nesting at
/// every internal `;` (the statement ends at the `;` that follows the closing `END`).
///
/// Semantics mirror the non-incremental token walk exactly: `previous_token_is_end_word`
/// plays the role of `previous_adjacent_word`, and `pending_end_awaiting_suffix` defers
/// an `END` token's effect on `block_stack` until the following token arrives, which
/// plays the role of `next_adjacent_word` lookahead without needing to revisit
/// already-processed tokens. `closed` records the walk's `closed_at != -1` completion
/// marker. A final `END` without `;` (only legal as the script's last statement) is
/// flushed by the end-of-input flush without consulting this state.
#[derive(Debug, Default)]
struct Db2RoutineBlockCompleteness {
    processed_token_count: usize,
    block_stack: Vec<String>,
    saw_begin: bool,
    closed: bool,
    pending_end_awaiting_suffix: bool,
    previous_token_is_end_word: bool,
}

impl Db2RoutineBlockCompleteness {
    /// Folds any `tokens` not yet seen into `self` and reports whether the routine's
    /// outermost `BEGIN` has been closed by a final `END` so far.
    fn advance(&mut self, tokens: &[OraclePlSqlToken]) {
        while self.processed_token_count < tokens.len() {
            let token = &tokens[self.processed_token_count];
            self.processed_token_count += 1;

            if self.pending_end_awaiting_suffix {
                let next = token.as_word().filter(|next| DB2_ROUTINE_BLOCK_CLOSERS.contains(next));
                match next {
                    // `END IF` / `END LOOP` / ... / `END FOR` closes the matching opener;
                    // tolerate a mismatched stack instead of corrupting it further.
                    Some(closer) => {
                        if let Some(match_index) = self.block_stack.iter().rposition(|open| *open == closer) {
                            self.block_stack.truncate(match_index);
                        }
                    }
                    // Bare `END` (optionally `END <label>`, or `END` right before `;`)
                    // closes the innermost block.
                    None => {
                        self.block_stack.pop();
                    }
                }
                if self.saw_begin && self.block_stack.is_empty() && !self.closed {
                    self.closed = true;
                }
                self.pending_end_awaiting_suffix = false;
            }

            // Every token kind plays `previous_adjacent_word` for the next word: only a
            // word token can be the `END` of an `END IF` pair.
            let previous_token_is_end_word = self.previous_token_is_end_word;
            self.previous_token_is_end_word = token.as_word() == Some("END");

            let Some(value) = token.as_word() else {
                continue;
            };

            if value == "END" {
                // Defer this `END`'s stack effect until the next token arrives.
                self.pending_end_awaiting_suffix = true;
                continue;
            }
            // The word right after an `END` (its closer or label) was already consumed
            // when the END resolved its stack effect.
            if previous_token_is_end_word {
                continue;
            }
            if value == "DO" {
                // `WHILE cond DO` already pushed WHILE; any other `DO` opens a FOR loop body.
                if self.block_stack.last().map(String::as_str) != Some("WHILE") {
                    self.block_stack.push("FOR".to_string());
                }
                continue;
            }
            if DB2_ROUTINE_BLOCK_OPENERS.contains(&value) {
                if value == "BEGIN" {
                    self.saw_begin = true;
                }
                self.block_stack.push(value.to_string());
            }
        }
    }

    fn is_complete(&self) -> bool {
        self.closed
    }
}

/// Incremental [`starts_with_db2_routine_block`] and the former
/// `db2_routine_block_is_complete` for a statement that the splitters grow one
/// statement-level `;` at a time. Re-tokenizing the whole statement at every inner `;`
/// made splitting a large SQL PL routine quadratic.
///
/// The splitters only consult it at a `;` outside quotes and comments, so tokenizing the
/// statement in slices that start or end at those semicolons yields the same tokens as
/// tokenizing it whole.
#[derive(Debug, Default)]
struct Db2RoutineBlockTracker {
    tokens: Vec<OraclePlSqlToken>,
    scanned_len: usize,
    starts_block: Option<bool>,
    completeness: Db2RoutineBlockCompleteness,
}

impl Db2RoutineBlockTracker {
    fn reset(&mut self) {
        *self = Self::default();
    }

    fn scan(&mut self, statement: &str) {
        if statement.len() < self.scanned_len {
            self.reset();
        }
        self.tokens.extend(oracle_plsql_tokens(&statement[self.scanned_len..]));
        self.scanned_len = statement.len();
    }

    /// [`starts_with_db2_routine_block`] for `statement_head`, the statement before the `;`.
    /// The verdict cannot change while the statement grows — the opening words are fixed
    /// and `BEGIN` containment is monotonic — so the first `;` decides and later `;` of
    /// the same statement reuse it.
    fn keeps_block_together(&mut self, options: SqlParsingOptions, statement_head: &str) -> bool {
        if !options.profile.supports_db2_routine_blocks {
            return false;
        }
        self.scan(statement_head);
        *self.starts_block.get_or_insert_with(|| starts_with_db2_routine_block_tokens(&self.tokens))
    }

    /// The former `db2_routine_block_is_complete` for `statement`, which ends with the `;`.
    fn is_complete(&mut self, statement: &str) -> bool {
        self.scan(statement);
        self.completeness.advance(&self.tokens);
        self.completeness.is_complete()
    }
}

/// The BEGIN/END scope walk behind [`OraclePlSqlBlock::is_complete`], kept resumable so
/// [`OraclePlSqlBlockTracker`] only walks the tokens added since its previous check.
#[derive(Debug, Clone)]
struct OraclePlSqlBlockWalk {
    object_kind: Option<OraclePlSqlCreateObjectKind>,
    scopes: Vec<OraclePlSqlScope>,
    awaiting_routine_declarations: bool,
    saw_begin: bool,
    complete: bool,
    next_index: usize,
}

impl OraclePlSqlBlockWalk {
    fn new(block: &OraclePlSqlBlock) -> Self {
        // Package/type specifications have declarations and an outer END with
        // no BEGIN. Bodies also own an outer END beyond nested routine END
        // pairs so an inner END cannot finish the object.
        let object_kind = block.create_object_kind();
        let scopes = match object_kind {
            Some(OraclePlSqlCreateObjectKind::Body | OraclePlSqlCreateObjectKind::Spec) => {
                vec![OraclePlSqlScope::Object]
            }
            None => Vec::new(),
        };
        Self {
            object_kind,
            scopes,
            // A stored PROCEDURE/FUNCTION has no DECLARE keyword: its declare section
            // starts right after its own IS/AS. Opening it there lets a local subprogram
            // own its BEGIN ... END instead of ending the routine.
            awaiting_routine_declarations: block.is_create_routine(),
            saw_begin: false,
            complete: false,
            next_index: 0,
        }
    }

    fn advance(&mut self, tokens: &[OraclePlSqlToken]) {
        while self.next_index < tokens.len() {
            self.step(tokens, self.next_index);
            self.next_index += 1;
        }
    }

    fn step(&mut self, tokens: &[OraclePlSqlToken], index: usize) {
        let token = &tokens[index];
        let scopes = &mut self.scopes;
        if token.is_semicolon() {
            if matches!(scopes.last(), Some(OraclePlSqlScope::RoutineHeader)) {
                scopes.pop();
            }
            return;
        }

        if self.awaiting_routine_declarations && token.is_any_word(&["IS", "AS"]) {
            self.awaiting_routine_declarations = false;
            scopes.push(OraclePlSqlScope::Declaration);
        } else if token.is_word("DECLARE") {
            if !matches!(scopes.last(), Some(OraclePlSqlScope::Declaration)) {
                scopes.push(OraclePlSqlScope::Declaration);
            }
        } else if token.is_any_word(&["PROCEDURE", "FUNCTION"])
            && matches!(scopes.last(), Some(OraclePlSqlScope::Declaration | OraclePlSqlScope::Routine))
        {
            scopes.push(OraclePlSqlScope::RoutineHeader);
        } else if token.is_any_word(&["IS", "AS"]) && matches!(scopes.last(), Some(OraclePlSqlScope::RoutineHeader)) {
            *scopes.last_mut().unwrap() = OraclePlSqlScope::Routine;
        } else if token.is_word("BEGIN") {
            // A local routine's BEGIN belongs to that routine, not to the outer block.
            if matches!(scopes.last(), Some(OraclePlSqlScope::Declaration | OraclePlSqlScope::Routine)) {
                *scopes.last_mut().unwrap() = OraclePlSqlScope::Block;
            } else {
                scopes.push(OraclePlSqlScope::Block);
            }
            self.saw_begin = true;
            self.complete = false;
        } else if token.is_word("CASE") {
            // Both CASE expressions and CASE statements own an END.
            // The CASE token that follows END CASE is a suffix, not a scope start.
            // Require source adjacency: `end ), (case` must open a new CASE scope.
            if previous_adjacent_word(tokens, index) != Some("END") {
                scopes.push(OraclePlSqlScope::Case);
            }
        } else if token.is_word("END") {
            let next = next_adjacent_word(tokens, index);
            if matches!(next, Some("IF" | "LOOP")) {
                return;
            }
            if matches!(next, Some("CASE")) && !matches!(scopes.last(), Some(OraclePlSqlScope::Case)) {
                return;
            }
            if scopes.pop().is_some() {
                self.complete = scopes.is_empty();
            }
        }
    }

    fn is_complete(&self) -> bool {
        match self.object_kind {
            // Package/type objects complete on their outer END [name]; a package
            // body may omit an initialization BEGIN when it has no executable
            // initialization section.
            Some(OraclePlSqlCreateObjectKind::Body | OraclePlSqlCreateObjectKind::Spec) => self.complete,
            _ => self.saw_begin && self.complete,
        }
    }
}

/// Incremental [`keeps_oracle_style_block_together`] and [`oracle_plsql_block_is_complete`]
/// for a statement that the splitters grow one statement-level `;` at a time. Re-tokenizing
/// the whole statement at every inner `;` made splitting a large package body quadratic: a
/// 370 KB DM8 package body spent minutes in the splitter before reaching the server (#13450).
///
/// The splitters only consult it at a `;` outside quotes and comments, so tokenizing the
/// statement in slices that start or end at those semicolons yields the same tokens as
/// tokenizing it whole.
#[derive(Debug, Default)]
struct OraclePlSqlBlockTracker {
    block: OraclePlSqlBlock,
    scanned_len: usize,
    walk: Option<OraclePlSqlBlockWalk>,
}

impl OraclePlSqlBlockTracker {
    fn reset(&mut self) {
        *self = Self::default();
    }

    fn scan(&mut self, statement: &str) {
        if statement.len() < self.scanned_len {
            self.reset();
        }
        self.block.tokens.extend(oracle_plsql_tokens(&statement[self.scanned_len..]));
        self.scanned_len = statement.len();
    }

    /// [`keeps_oracle_style_block_together`] for `statement_head`, the statement before the `;`.
    fn keeps_block_together(&mut self, options: SqlParsingOptions, statement_head: &str) -> bool {
        if !options.profile.supports_oracle_plsql_blocks && !options.profile.supports_oracle_style_routine_bodies {
            return false;
        }
        self.scan(statement_head);
        if options.profile.supports_oracle_plsql_blocks {
            return self.block.starts_block();
        }
        self.block.starts_oracle_style_routine_body()
    }

    /// [`oracle_plsql_block_is_complete`] for `statement`, which ends with the `;`.
    fn is_complete(&mut self, statement: &str) -> bool {
        self.scan(statement);
        if let Some(complete) = self.block.completion_without_block_walk() {
            return complete;
        }
        let block = &self.block;
        let walk = self.walk.get_or_insert_with(|| OraclePlSqlBlockWalk::new(block));
        walk.advance(&block.tokens);
        walk.is_complete()
    }
}

#[derive(Debug, Default)]
struct OraclePlSqlBlock {
    tokens: Vec<OraclePlSqlToken>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum OraclePlSqlToken {
    Word(String),
    /// A double-quoted identifier (`"schema"."procedure"`). Kept as its own variant
    /// instead of a [`Self::Word`]: the block detectors compare keywords, and a quoted
    /// name must never satisfy `is_word` (a column called `"END"` is not the block end).
    /// Dropping it entirely made `BEGIN "S"."P"(); END;` tokenize exactly like a
    /// transaction `BEGIN;`, so the splitter cut the block at the inner semicolon and
    /// the server rejected the truncated statement (#10434).
    QuotedIdentifier,
    Semicolon,
    /// Punctuation / operators / numbers. Kept so `end ), (case` is not treated as the
    /// PL/SQL closer `END CASE` (adjacent-word checks must not skip across these).
    Other,
}

impl OraclePlSqlBlock {
    fn parse(sql: &str) -> Self {
        Self { tokens: oracle_plsql_tokens(sql) }
    }

    fn starts_block(&self) -> bool {
        match self.tokens.as_slice() {
            [first, ..] if first.is_word("DECLARE") => true,
            [first, second, ..] if first.is_word("BEGIN") && !Self::is_transaction_begin_tail(second) => true,
            // Oracle 12c `WITH [FUNCTION|PROCEDURE ... END;] <main query>` inline PL/SQL
            // declarations (also accepted by DM8 — issue #11275). The declaration section is
            // PL/SQL, but the statement is not over at its `END;` — the main query's own
            // terminator ends it.
            [first, second, ..] if first.is_word("WITH") && second.is_any_word(&["FUNCTION", "PROCEDURE"]) => true,
            [first, rest @ ..] if first.is_word("CREATE") => Self::starts_create_plsql_object(rest),
            _ => false,
        }
    }

    /// Whether the statement is a routine whose body is written in Oracle PL/SQL syntax
    /// (`CREATE [OR REPLACE] PROCEDURE|FUNCTION ... { AS | IS } { DECLARE | BEGIN }`, plus the
    /// Oracle-only `PACKAGE BODY` / `TYPE BODY` forms).
    ///
    /// This is deliberately narrower than [`Self::starts_block`]. A PostgreSQL connection only
    /// sees this shape when the server is a GaussDB/openGauss instance in Oracle (A) compatibility
    /// mode, because PostgreSQL itself requires a dollar-quoted or string body
    /// (`AS $$ ... $$`, `AS 'body'`) and has no `PACKAGE`/`TYPE BODY`. Keeping the narrow test at
    /// the entry point lets [`Self::is_complete`] end such a body at its outer `END;` while
    /// ordinary PostgreSQL routines, `CREATE TRIGGER ... EXECUTE FUNCTION` statements and
    /// transaction `BEGIN;` blocks keep splitting at their own statement terminator.
    fn starts_oracle_style_routine_body(&self) -> bool {
        let [first, rest @ ..] = self.tokens.as_slice() else {
            return false;
        };
        if !first.is_word("CREATE") {
            return false;
        }
        let rest = Self::skip_create_modifiers(rest);
        match rest {
            [object, body, ..] if object.is_any_word(&["PACKAGE", "TYPE"]) && body.is_word("BODY") => true,
            [object, ..] if object.is_any_word(&["FUNCTION", "PROCEDURE"]) => {
                Self::routine_body_starts_with_plsql_keyword(rest)
            }
            _ => false,
        }
    }

    /// The body introducer of an Oracle-style routine. Declarations may follow `AS`/`IS` either
    /// directly or after the optional `DECLARE` keyword, so only the `DECLARE`/`BEGIN` forms are
    /// recognized; a dollar-quoted or string body is never a word token, so PostgreSQL routines
    /// cannot match here.
    fn routine_body_starts_with_plsql_keyword(tokens: &[OraclePlSqlToken]) -> bool {
        for (index, token) in tokens.iter().enumerate() {
            if !token.is_any_word(&["AS", "IS"]) {
                continue;
            }
            return tokens.get(index + 1).is_some_and(|next| next.is_any_word(&["DECLARE", "BEGIN"]));
        }
        false
    }

    fn is_complete(&self) -> bool {
        if let Some(complete) = self.completion_without_block_walk() {
            return complete;
        }
        let mut walk = OraclePlSqlBlockWalk::new(self);
        walk.advance(&self.tokens);
        walk.is_complete()
    }

    /// The completion rules decided by the statement header alone; `None` means the
    /// BEGIN/END walk in [`OraclePlSqlBlockWalk`] decides.
    fn completion_without_block_walk(&self) -> Option<bool> {
        if !self.starts_block() {
            return Some(false);
        }

        // `WITH [FUNCTION|PROCEDURE ... END;] <main query>;` follows its own completion
        // rule (see with_function_is_complete); the classic block walk would fire at the
        // declaration's `END;` and cut the main query off the statement.
        if self.starts_with_function_declaration() {
            return Some(self.with_function_is_complete());
        }

        if self.tokens.first().is_some_and(|token| token.is_word("CREATE")) {
            let object = Self::skip_create_modifiers(&self.tokens[1..]);
            if object.first().is_some_and(|token| token.is_word("TRIGGER"))
                && object
                    .iter()
                    .find(|token| token.is_any_word(&["BEGIN", "DECLARE", "COMPOUND", "CALL"]))
                    .is_some_and(|token| token.is_word("CALL"))
            {
                return Some(self.tokens.last().is_some_and(OraclePlSqlToken::is_semicolon));
            }
        }
        None
    }

    fn starts_with_function_declaration(&self) -> bool {
        matches!(
            self.tokens.as_slice(),
            [first, second, ..] if first.is_word("WITH") && second.is_any_word(&["FUNCTION", "PROCEDURE"])
        )
    }

    /// Completion rule for `WITH [FUNCTION|PROCEDURE ... END;] <main query>;` (issue #11275):
    /// no depth-0 `;` may end the statement while the WITH declaration section is open —
    /// declaration assignments, nested block ends and the `END;` closing each declaration all
    /// stay inside. Once the main query starts at an empty scope, its own terminator
    /// completes the statement.
    fn with_function_is_complete(&self) -> bool {
        if !self.tokens.last().is_some_and(OraclePlSqlToken::is_semicolon) {
            return false;
        }

        let mut scopes: Vec<OraclePlSqlScope> = Vec::new();
        let mut in_main_query = false;

        for (index, token) in self.tokens.iter().enumerate() {
            if token.is_semicolon() {
                if in_main_query && scopes.is_empty() {
                    return true;
                }
                continue;
            }
            let Some(word) = token.as_word() else {
                continue;
            };

            // The statement-initial WITH token sits at index 0 and must not open the query.
            if index > 0
                && scopes.is_empty()
                && matches!(word, "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "WITH")
            {
                in_main_query = true;
                continue;
            }

            match word {
                "BEGIN" => scopes.push(OraclePlSqlScope::Block),
                "CASE" if previous_adjacent_word(&self.tokens, index) != Some("END") => {
                    scopes.push(OraclePlSqlScope::Case);
                }
                "END" => {
                    let next = next_adjacent_word(&self.tokens, index);
                    if matches!(next, Some("IF" | "LOOP")) {
                        continue;
                    }
                    if matches!(next, Some("CASE")) && !matches!(scopes.last(), Some(OraclePlSqlScope::Case)) {
                        continue;
                    }
                    scopes.pop();
                }
                _ => {}
            }
        }

        false
    }

    fn starts_create_plsql_object(tokens: &[OraclePlSqlToken]) -> bool {
        let tokens = Self::skip_create_modifiers(tokens);
        match tokens {
            // PACKAGE BODY / TYPE BODY are programmable blocks with an outer END.
            [object, body, ..] if object.is_any_word(&["PACKAGE", "TYPE"]) && body.is_word("BODY") => true,
            // Plain CREATE TYPE ... AS OBJECT (...); ends with ");" — not a PL/SQL block.
            [object, ..] if object.is_word("TYPE") => false,
            [object, ..] if object.is_any_word(&["FUNCTION", "PROCEDURE", "TRIGGER", "PACKAGE"]) => true,
            _ => false,
        }
    }

    fn create_object_kind(&self) -> Option<OraclePlSqlCreateObjectKind> {
        if self.tokens.first().is_none_or(|token| !token.is_word("CREATE")) {
            return None;
        }
        let tokens = Self::skip_create_modifiers(&self.tokens[1..]);
        match tokens {
            [object, body, ..] if object.is_any_word(&["PACKAGE", "TYPE"]) && body.is_word("BODY") => {
                Some(OraclePlSqlCreateObjectKind::Body)
            }
            // A compound trigger's timing-point sections each own a BEGIN ... END
            // <timing point>, and only the outer END [trigger] finishes it.
            [object, header @ ..] if object.is_word("TRIGGER") && Self::is_compound_trigger_header(header) => {
                Some(OraclePlSqlCreateObjectKind::Body)
            }
            // Only PACKAGE specs lack BEGIN; plain TYPE objects are ordinary SQL.
            [object, ..] if object.is_word("PACKAGE") => Some(OraclePlSqlCreateObjectKind::Spec),
            _ => None,
        }
    }

    /// Whether a trigger header (the tokens after `TRIGGER`) declares a `COMPOUND TRIGGER`.
    /// Only the header is inspected: it ends at the body of a simple trigger.
    fn is_compound_trigger_header(tokens: &[OraclePlSqlToken]) -> bool {
        let header_end = tokens
            .iter()
            .position(|token| token.is_semicolon() || token.is_any_word(&["BEGIN", "DECLARE", "CALL"]))
            .unwrap_or(tokens.len());
        tokens[..header_end].windows(2).any(|pair| pair[0].is_word("COMPOUND") && pair[1].is_word("TRIGGER"))
    }

    /// `CREATE [OR REPLACE] [EDITIONABLE] PROCEDURE|FUNCTION ...`.
    fn is_create_routine(&self) -> bool {
        let [first, rest @ ..] = self.tokens.as_slice() else {
            return false;
        };
        first.is_word("CREATE")
            && Self::skip_create_modifiers(rest)
                .first()
                .is_some_and(|object| object.is_any_word(&["PROCEDURE", "FUNCTION"]))
    }

    /// Skip OR REPLACE / FORCE / NOFORCE / EDITIONABLE modifiers after CREATE.
    fn skip_create_modifiers(tokens: &[OraclePlSqlToken]) -> &[OraclePlSqlToken] {
        let mut rest = tokens;
        loop {
            match rest {
                [or, replace, tail @ ..] if or.is_word("OR") && replace.is_word("REPLACE") => {
                    rest = tail;
                }
                [modifier, tail @ ..]
                    if modifier.is_any_word(&["FORCE", "NOFORCE", "EDITIONABLE", "NONEDITIONABLE"]) =>
                {
                    rest = tail;
                }
                _ => break,
            }
        }
        rest
    }

    fn is_transaction_begin_tail(token: &OraclePlSqlToken) -> bool {
        token.is_semicolon() || token.is_any_word(&["TRANSACTION", "WORK"])
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OraclePlSqlCreateObjectKind {
    Spec,
    Body,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OraclePlSqlScope {
    Object,
    /// DECLARE section awaiting its own BEGIN.
    Declaration,
    /// Local PROCEDURE/FUNCTION header, before IS/AS (a `;` here is a forward declaration).
    RoutineHeader,
    /// Local PROCEDURE/FUNCTION after IS/AS, awaiting its own BEGIN.
    Routine,
    Block,
    Case,
}

impl OraclePlSqlToken {
    fn word(value: String) -> Self {
        Self::Word(value)
    }

    fn from_sqlparser_token(token: Token) -> Option<Self> {
        match token {
            Token::Word(word) if word.quote_style.is_none() => Some(Self::Word(word.value.to_ascii_uppercase())),
            Token::Word(_) => Some(Self::QuotedIdentifier),
            Token::SemiColon => Some(Self::Semicolon),
            Token::Whitespace(_) | Token::Placeholder(_) => None,
            _ => Some(Self::Other),
        }
    }

    fn is_word(&self, expected: &str) -> bool {
        matches!(self, Self::Word(value) if value == expected)
    }

    fn as_word(&self) -> Option<&str> {
        match self {
            Self::Word(value) => Some(value),
            Self::QuotedIdentifier | Self::Semicolon | Self::Other => None,
        }
    }

    fn is_any_word(&self, expected: &[&str]) -> bool {
        expected.iter().any(|word| self.is_word(word))
    }

    fn is_semicolon(&self) -> bool {
        matches!(self, Self::Semicolon)
    }
}

/// Word immediately before `index` in the token stream (no skipping punctuation).
/// Used for `END CASE` / `END IF` pairing so `end ), (case` is not treated as `END CASE`.
fn previous_adjacent_word(tokens: &[OraclePlSqlToken], index: usize) -> Option<&str> {
    index.checked_sub(1).and_then(|previous| tokens.get(previous)).and_then(OraclePlSqlToken::as_word)
}

fn next_adjacent_word(tokens: &[OraclePlSqlToken], index: usize) -> Option<&str> {
    tokens.get(index + 1).and_then(OraclePlSqlToken::as_word)
}

fn push_other_token(tokens: &mut Vec<OraclePlSqlToken>) {
    if tokens.last() != Some(&OraclePlSqlToken::Other) {
        tokens.push(OraclePlSqlToken::Other);
    }
}

fn oracle_plsql_tokens(sql: &str) -> Vec<OraclePlSqlToken> {
    plsql_tokens_for_dialect(&OracleDialect {}, sql).unwrap_or_else(|| oracle_plsql_tokens_fallback(sql))
}

fn plsql_tokens_for_dialect(dialect: &dyn Dialect, sql: &str) -> Option<Vec<OraclePlSqlToken>> {
    let tokens = Tokenizer::new(dialect, sql).tokenize().ok()?;
    let mut out = Vec::new();
    for token in tokens {
        if let Some(mapped) = OraclePlSqlToken::from_sqlparser_token(token) {
            if mapped == OraclePlSqlToken::Other {
                push_other_token(&mut out);
            } else {
                out.push(mapped);
            }
        }
    }
    Some(out)
}

fn oracle_plsql_tokens_fallback(sql: &str) -> Vec<OraclePlSqlToken> {
    let mut tokens = Vec::new();
    let mut iter = sql.char_indices().peekable();

    while let Some((_, ch)) = iter.next() {
        if ch.is_whitespace() {
            continue;
        }

        if ch == '-' && iter.peek().is_some_and(|(_, next)| *next == '-') {
            iter.next();
            for (_, comment_ch) in iter.by_ref() {
                if comment_ch == '\n' {
                    break;
                }
            }
            continue;
        }

        if ch == '/' && iter.peek().is_some_and(|(_, next)| *next == '*') {
            iter.next();
            let mut previous = '\0';
            for (_, comment_ch) in iter.by_ref() {
                if previous == '*' && comment_ch == '/' {
                    break;
                }
                previous = comment_ch;
            }
            continue;
        }

        if ch == '\'' {
            while let Some((_, quote_ch)) = iter.next() {
                if quote_ch == '\'' {
                    if iter.peek().is_some_and(|(_, next)| *next == '\'') {
                        iter.next();
                    } else {
                        break;
                    }
                }
            }
            // String literals separate keywords the same way punctuation does.
            push_other_token(&mut tokens);
            continue;
        }

        if ch == '"' {
            for (_, ident_ch) in iter.by_ref() {
                if ident_ch == '"' {
                    break;
                }
            }
            tokens.push(OraclePlSqlToken::QuotedIdentifier);
            continue;
        }

        if ch == ';' {
            tokens.push(OraclePlSqlToken::Semicolon);
            continue;
        }

        if ch.is_ascii_alphabetic() || ch == '_' {
            let mut token = String::new();
            token.push(ch.to_ascii_uppercase());
            while let Some((_, next)) = iter.peek().copied() {
                if next.is_ascii_alphanumeric() || next == '_' || next == '$' || next == '#' {
                    token.push(next.to_ascii_uppercase());
                    iter.next();
                } else {
                    break;
                }
            }
            tokens.push(OraclePlSqlToken::word(token));
            continue;
        }

        push_other_token(&mut tokens);
    }

    tokens
}

pub fn has_executable_sql(statement: &str) -> bool {
    has_executable_sql_with_options(statement, SqlParsingOptions::default())
}

pub fn has_executable_sql_for_database(statement: &str, db_type: DatabaseType) -> bool {
    has_executable_sql_with_options(statement, SqlParsingOptions::for_database_type(db_type))
}

fn executable_sql_bounds(statement: &str, options: SqlParsingOptions) -> Option<(usize, usize)> {
    let trimmed_end = statement.trim_end().len();
    let trimmed = &statement[..trimmed_end];
    let executable = leading_executable_sql_with_options(trimmed, options);
    if executable.is_empty() {
        return None;
    }
    let executable_start = trimmed.len() - executable.len();
    let start =
        if options.profile.keeps_sqlserver_module_batch_at_cursor && starts_with_sqlserver_module_ddl(executable) {
            // SQL Server stores a module's leading comments as part of its definition.
            trimmed.len() - trimmed.trim_start().len()
        } else if options.profile.preserves_tdsql_leading_directives {
            crate::tdsql_mysql::leading_directive_start(trimmed, executable_start).unwrap_or(executable_start)
        } else {
            executable_start
        };
    Some((start, trimmed_end))
}

fn has_executable_sql_with_options(statement: &str, options: SqlParsingOptions) -> bool {
    let chars = statement.chars().collect::<Vec<_>>();
    let mut in_line_comment = false;
    let mut block_comment_depth = 0usize;
    let mut previous = None;
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();

        if in_line_comment {
            if ch == '\n' {
                in_line_comment = false;
            }
            previous = Some(ch);
            i += 1;
            continue;
        }

        if block_comment_depth > 0 {
            if options.profile.supports_nested_block_comments && previous == Some('/') && ch == '*' {
                block_comment_depth += 1;
                // A nested opener's asterisk must not pair with a following slash as a close.
                previous = None;
                i += 1;
                continue;
            } else if previous == Some('*') && ch == '/' {
                block_comment_depth -= 1;
                previous = None;
                i += 1;
                continue;
            }
            previous = Some(ch);
            i += 1;
            continue;
        }

        if ch == '-' && next == Some('-') && dash_dash_starts_line_comment(options.profile, chars.get(i + 2).copied()) {
            in_line_comment = true;
            previous = Some(ch);
            i += 1;
            continue;
        }

        if (options.profile.supports_hash_line_comments && ch == '#')
            || (options.profile.supports_clickhouse_hash_line_comments
                && ch == '#'
                && matches!(next, Some(' ') | Some('!')))
        {
            in_line_comment = true;
            previous = Some(ch);
            i += 1;
            continue;
        }

        if options.profile.supports_slash_line_comments && ch == '/' && next == Some('/') {
            in_line_comment = true;
            previous = Some(ch);
            i += 1;
            continue;
        }

        if ch == '/' && next == Some('*') {
            if is_mysql_executable_comment_start(&chars, i) {
                return true;
            }
            block_comment_depth = 1;
            // The opener's own asterisk must not read as a nested opener.
            previous = None;
            i += 2;
            continue;
        }

        if !ch.is_whitespace() {
            return true;
        }

        previous = Some(ch);
        i += 1;
    }

    false
}

fn is_mysql_executable_comment_start(chars: &[char], start: usize) -> bool {
    chars.get(start) == Some(&'/')
        && chars.get(start + 1) == Some(&'*')
        && (chars.get(start + 2) == Some(&'!')
            || (chars.get(start + 2) == Some(&'M') && chars.get(start + 3) == Some(&'!')))
}

#[cfg(test)]
fn split_sql_script(sql: &str) -> Result<Vec<String>, String> {
    Ok(split_sql_statements(sql))
}

#[cfg(test)]
mod tests {
    use crate::models::connection::DatabaseType;

    use super::{
        contains_or_fuzzy_match, dash_dash_starts_line_comment, decode_sql_file_bytes,
        find_statement_at_cursor_for_database, find_statement_at_cursor_for_database_with_syntax_dialect,
        find_statement_at_cursor_with_options, fuzzy_filter_enabled, fuzzy_like_pattern_with_escape,
        fuzzy_subsequence_match, optimize_sql_file_import_statements, prepare_sql_file_statement,
        split_oversized_insert_statement, split_sql_batches, split_sql_script, split_sql_statement_ranges_with_options,
        split_sql_statements_for_database, split_sql_statements_with_options, split_statement_range_at_blank_lines,
        starts_with_executable_sql_keyword, starts_with_executable_sql_keyword_for_database,
        starts_with_executable_sql_keyword_sequence, starts_with_oracle_style_routine_body,
        statement_ranges_for_database, SqlDialectProfile, SqlFileRequest, SqlFileStatementAction, SqlParsingOptions,
        SqlStatementSplitter, SQL_FILE_INSERT_STATEMENT_MAX_BYTES,
    };

    #[test]
    fn oracle_routine_with_a_loop_stays_one_statement() {
        // Regression guard: `END LOOP;` leaves the routine's block open, so the
        // splitter must not cut here and turn the remainder into a second statement
        // ("Oracle object source must contain exactly one complete object definition").
        let source = "CREATE OR REPLACE PROCEDURE SCOTT.P(V0 IN NUMBER) IS
  V_N NUMBER := 0;
BEGIN
  FOR i IN 1..10 LOOP
    V_N := V_N + i;
  END LOOP;
  INSERT INTO T(N) VALUES (V_N);
  COMMIT;
END P;";

        assert_eq!(split_sql_statements_for_database(source, DatabaseType::Oracle).len(), 1);
    }

    #[test]
    fn oracle_package_body_keeps_quoted_name_comments_and_members_together() {
        // The real shape of a stored package body (SCOTT.PKG1): the stored
        // ALL_SOURCE text starts at `PACKAGE BODY`, the name is quoted, `as` is
        // lowercase, block comments hold CJK text, a `/` inside prose, and commented
        // out code that still contains `end if;`. Each member closes with its own
        // `END;`, which must not finish the package.
        let source = r#"CREATE OR REPLACE PACKAGE BODY         "PKG1" as
  /*标识回写示例（调用方传入的参数说明）
  1、编号字符串     2 操作类型（1为新增/撤销，2为移动/归档）*/
  PROCEDURE SET_WRITE_FLAG(V0   ID_LIST_TYPE,
                           IRET OUT VARCHAR2, --返回错误类型
                           SRET OUT VARCHAR2 --返回错误输出值
                           ) IS
    EX EXCEPTION;
    VERR   VARCHAR2(200) := '';
  BEGIN
    IF (LENGTH(V0(1)) > 0) THEN
      FOR i IN 1 .. 10 LOOP
        NULL;
      END LOOP;
    END IF;
    COMMIT;
  EXCEPTION
    WHEN EX THEN
      ROLLBACK;
      IRET := V_IRET;
    WHEN OTHERS THEN
      IRET := -1;
      SRET := SQLERRM;
      ROLLBACK;
  END;
  /*if (V_STIME IS NOT NULL AND LENGTH(V_STIME) >= 8) then
     select count(1) into V_NUM from dual;
  end if;*/
  ----123
  PROCEDURE Mark_Job_End(V0   ID_LIST_TYPE,
                         IRET OUT VARCHAR2, -- 返回错误代码
                         SRET OUT VARCHAR2 --返回错误内容
                         ) is
    V_COUNT NUMBER;
  BEGIN
    SELECT COUNT(1) INTO V_COUNT FROM DUAL;
    if (V_COUNT = 0) then
      NULL;
    end if;
  END;
END PKG1;"#;

        assert_eq!(split_sql_statements_for_database(source, DatabaseType::Oracle).len(), 1);
    }

    #[test]
    fn file_directive_boundaries_use_the_dialect_line_comment_rule() {
        let mut mysql = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Mysql));
        mysql.push_chunk("--foo\n");
        assert!(!mysql.is_at_file_directive_boundary());
        let mut sqlite = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Sqlite));
        sqlite.push_chunk("--foo\n");
        assert!(sqlite.is_at_file_directive_boundary());
        let mut mysql_comment =
            SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Mysql));
        mysql_comment.push_chunk("-- real comment\n");
        assert!(mysql_comment.is_at_file_directive_boundary());
    }

    #[test]
    fn sql_file_request_keeps_failure_logging_on_when_the_field_is_absent() {
        // Older frontends never send the flag; their imports must keep writing
        // the failure log (dbx#11619), so the serde default is "enabled".
        let base = serde_json::json!({
            "executionId": "exec-1",
            "connectionId": "conn-1",
            "database": "shop",
            "filePath": "/tmp/dump.sql",
            "continueOnError": false
        });
        let legacy: SqlFileRequest = serde_json::from_value(base.clone()).unwrap();
        assert!(legacy.failure_log_enabled);

        let mut explicit_off = base;
        explicit_off["failureLogEnabled"] = serde_json::Value::Bool(false);
        let disabled: SqlFileRequest = serde_json::from_value(explicit_off).unwrap();
        assert!(!disabled.failure_log_enabled);
    }

    #[test]
    fn sql_file_request_schema_is_optional_and_round_trips_when_present() {
        let legacy = serde_json::json!({
            "executionId": "legacy",
            "connectionId": "mysql-1",
            "database": "app",
            "filePath": "backup.sql",
            "continueOnError": false
        });
        let legacy_request: SqlFileRequest = serde_json::from_value(legacy).unwrap();
        assert_eq!(legacy_request.schema, None);
        assert!(serde_json::to_value(&legacy_request).unwrap().get("schema").is_none());

        let with_schema = serde_json::json!({
            "executionId": "oracle-schema",
            "connectionId": "oceanbase-oracle-1",
            "database": "tenant_service",
            "schema": "APP",
            "filePath": "restore.sql",
            "continueOnError": false
        });
        let request: SqlFileRequest = serde_json::from_value(with_schema).unwrap();
        assert_eq!(request.database, "tenant_service");
        assert_eq!(request.schema.as_deref(), Some("APP"));
        assert_eq!(serde_json::to_value(request).unwrap()["schema"], "APP");
    }

    #[test]
    fn fuzzy_subsequence_match_matches_ordered_characters() {
        assert!(fuzzy_subsequence_match("system_user", "sysu"));
        assert!(contains_or_fuzzy_match("user_order", "uo"));
        assert!(!contains_or_fuzzy_match("alpha", "uo"));
    }

    #[test]
    fn contains_or_fuzzy_match_skips_fuzzy_for_single_character_filters() {
        assert!(fuzzy_filter_enabled("uo"));
        assert!(!fuzzy_filter_enabled("u"));
        assert!(contains_or_fuzzy_match("user_order", "u"));
        assert!(!contains_or_fuzzy_match("orders", "u"));
    }

    #[test]
    fn fuzzy_like_pattern_with_escape_keeps_wildcards_literal() {
        let pattern = fuzzy_like_pattern_with_escape("user_%", |value| value.replace('%', "\\%").replace('_', "\\_"));

        assert_eq!(pattern, "%u%s%e%r%\\_%\\%%");
    }

    #[test]
    fn splits_semicolon_delimited_statements() {
        assert_eq!(
            split_sql_script("CREATE TABLE a(id int); INSERT INTO a VALUES (1);").unwrap(),
            vec!["CREATE TABLE a(id int)", "INSERT INTO a VALUES (1)"]
        );
    }

    #[test]
    fn keeps_mybatis_comparison_entity_semicolons_inside_one_statement() {
        // Issue #11699: the `;` of `&gt;`/`&lt;`/`&#39;` closes an XML entity,
        // not the statement.
        let sql = "select * from course_user cu\nwhere cu.is_delete = 0\nand cu.create_time &gt;= #{param.startDateTime}\nand cu.create_time &lt;= #{param.endDateTime}\ngroup by cu.dept_id";

        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Mysql), vec![sql.to_string()]);
        assert_eq!(
            split_sql_statements_for_database("SELECT a FROM t WHERE b &gt;= 1;\nSELECT 2;", DatabaseType::Mysql),
            vec!["SELECT a FROM t WHERE b &gt;= 1".to_string(), "SELECT 2".to_string()]
        );
        // A bitwise AND before a real terminator must still split.
        assert_eq!(
            split_sql_statements_for_database("SELECT a FROM t WHERE a&b;", DatabaseType::Mysql),
            vec!["SELECT a FROM t WHERE a&b".to_string()]
        );
        // Numeric character references and quoted entities stay intact too.
        assert_eq!(
            split_sql_statements_for_database("SELECT 'Tom &amp; Jerry' AS n;\nSELECT 2;", DatabaseType::Mysql),
            vec!["SELECT 'Tom &amp; Jerry' AS n".to_string(), "SELECT 2".to_string()]
        );
        // Numeric character references: MySQL-family dialects read a bare `#` as a
        // line comment, so exercise this on SQL Server (whose `#` is an identifier
        // marker) where `&#39;` reaches the splitter as code.
        assert_eq!(
            split_sql_statements_for_database("SELECT &#39; AS q;\nSELECT 2;", DatabaseType::SqlServer),
            vec!["SELECT &#39; AS q".to_string(), "SELECT 2".to_string()]
        );
    }

    #[test]
    fn keeps_postgres_e_string_newlines_inside_batch_statement() {
        let sql = "SELECT version();\n\nCREATE TABLE dbx_test (\n    delimiter VARCHAR(32) DEFAULT E'\\n\\n'\n);";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Postgres),
            vec![
                "SELECT version()".to_string(),
                "CREATE TABLE dbx_test (\n    delimiter VARCHAR(32) DEFAULT E'\\n\\n'\n)".to_string(),
            ]
        );

        assert_eq!(
            split_sql_statement_ranges_with_options(sql, SqlParsingOptions::for_database_type(DatabaseType::Postgres))
                .into_iter()
                .map(|range| range.text)
                .collect::<Vec<_>>(),
            vec![
                "SELECT version()".to_string(),
                "CREATE TABLE dbx_test (\n    delimiter VARCHAR(32) DEFAULT E'\\n\\n'\n)".to_string(),
            ]
        );
    }

    #[test]
    fn delimiter_line_after_unterminated_statement_merges() {
        // A DELIMITER line is only honored as a client directive when no executable
        // SQL is pending, so an unterminated statement swallows the line instead of
        // splitting off and switching the delimiter.
        let sql = "SELECT 1\nDELIMITER $$";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Postgres),
            vec!["SELECT 1\nDELIMITER $$".to_string()]
        );

        assert_eq!(
            split_sql_statement_ranges_with_options(sql, SqlParsingOptions::for_database_type(DatabaseType::Postgres))
                .into_iter()
                .map(|range| range.text)
                .collect::<Vec<_>>(),
            vec!["SELECT 1\nDELIMITER $$".to_string()]
        );

        let sql = "SELECT 1\nDELIMITER $$\nSELECT 2$$";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Postgres),
            vec!["SELECT 1\nDELIMITER $$\nSELECT 2$$".to_string()]
        );

        assert_eq!(
            split_sql_statement_ranges_with_options(sql, SqlParsingOptions::for_database_type(DatabaseType::Postgres))
                .into_iter()
                .map(|range| range.text)
                .collect::<Vec<_>>(),
            vec!["SELECT 1\nDELIMITER $$\nSELECT 2$$".to_string()]
        );
    }

    #[test]
    fn mysql_split_skips_comment_only_statement() {
        assert!(split_sql_statements_for_database("-- DBX SQL preview crash reproducer\n\n;", DatabaseType::Mysql)
            .is_empty());
    }

    #[test]
    fn mysql_dash_dash_without_trailing_space_is_not_a_comment_per_issue_5382() {
        // MySQL requires `--` to be followed by whitespace to start a line comment;
        // `5--1` is subtraction (5 - -1), not a comment.
        assert_eq!(split_sql_statements_for_database("SELECT 5--1;", DatabaseType::Mysql), vec!["SELECT 5--1"]);
    }

    #[test]
    fn mysql_dash_dash_without_trailing_space_does_not_merge_following_statements_per_issue_5382() {
        let statements = split_sql_statements_for_database(
            "INSERT INTO t VALUES (1, 5--1);\nINSERT INTO t VALUES (2, 10);",
            DatabaseType::Mysql,
        );
        assert_eq!(statements, vec!["INSERT INTO t VALUES (1, 5--1)", "INSERT INTO t VALUES (2, 10)"]);
    }

    #[test]
    fn mysql_dash_dash_with_trailing_space_still_starts_a_line_comment() {
        // The comment text itself is preserved verbatim in the following statement's
        // buffer (comments are never stripped, just protected from delimiter parsing) —
        // this only asserts the embedded `;` inside the comment doesn't split early.
        let statements = split_sql_statements_for_database(
            "INSERT INTO t VALUES (1); -- trailing comment; with semicolon\nINSERT INTO t VALUES (2);",
            DatabaseType::Mysql,
        );
        assert_eq!(
            statements,
            vec!["INSERT INTO t VALUES (1)", "-- trailing comment; with semicolon\nINSERT INTO t VALUES (2)"]
        );
    }

    #[test]
    fn dash_dash_requires_space_only_for_mysql_compatible_profiles() {
        let mysql_profile = SqlDialectProfile::for_database_type(DatabaseType::Mysql);
        assert!(dash_dash_starts_line_comment(mysql_profile, Some(' ')));
        assert!(dash_dash_starts_line_comment(mysql_profile, Some('\n')));
        assert!(dash_dash_starts_line_comment(mysql_profile, Some('\u{1}')));
        assert!(dash_dash_starts_line_comment(mysql_profile, None));
        assert!(!dash_dash_starts_line_comment(mysql_profile, Some('1')));

        // Postgres, Oracle/DM, SQL Server, ... treat `--` as a comment opener unconditionally.
        let default_profile = SqlDialectProfile::default();
        assert!(dash_dash_starts_line_comment(default_profile, Some('1')));
        assert!(dash_dash_starts_line_comment(default_profile, None));
    }

    #[test]
    fn mysql_dash_dash_opener_without_space_can_span_chunks() {
        let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::mysql_compatible());

        assert_eq!(splitter.push_chunk("SELECT 5-"), Vec::<String>::new());
        assert_eq!(splitter.push_chunk("-1;"), vec!["SELECT 5--1"]);
        assert_eq!(splitter.finish(), Vec::<String>::new());
    }

    #[test]
    fn mysql_complete_dash_dash_sequence_waits_for_the_next_chunk() {
        let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::mysql_compatible());

        assert_eq!(splitter.push_chunk("SELECT 5--"), Vec::<String>::new());
        assert_eq!(splitter.push_chunk("1;\nSELECT 2;"), vec!["SELECT 5--1", "SELECT 2"]);
        assert_eq!(splitter.finish(), Vec::<String>::new());
    }

    #[test]
    fn mysql_control_character_after_dashes_starts_a_line_comment() {
        let statements = split_sql_statements_for_database("SELECT 1--\u{1}; hidden\nSELECT 2;", DatabaseType::Mysql);

        assert_eq!(statements, vec!["SELECT 1--\u{1}; hidden\nSELECT 2"]);
    }

    #[test]
    fn mysql_keyword_detection_skips_comment_only_input() {
        assert!(!starts_with_executable_sql_keyword_for_database(
            "-- DBX SQL preview crash reproducer\n\n",
            &["SELECT"],
            DatabaseType::Mysql,
        ));
    }

    #[test]
    fn decodes_utf8_bom_sql_file_bytes_without_bom_statement_prefix() {
        let sql = decode_sql_file_bytes(b"\xEF\xBB\xBFCREATE TABLE t(id int);").unwrap();

        assert_eq!(sql, "CREATE TABLE t(id int);");
    }

    #[test]
    fn decodes_gbk_sql_file_bytes_before_execution() {
        let bytes = b"INSERT INTO t VALUES ('\xD6\xD0\xCE\xC4');";
        let sql = decode_sql_file_bytes(bytes).unwrap();

        assert_eq!(sql, "INSERT INTO t VALUES ('中文');");
    }

    #[test]
    fn decodes_utf16le_bom_sql_file_bytes() {
        let bytes = [
            0xFF, 0xFE, b'S', 0x00, b'E', 0x00, b'L', 0x00, b'E', 0x00, b'C', 0x00, b'T', 0x00, b' ', 0x00, b'1', 0x00,
            b';', 0x00,
        ];
        let sql = decode_sql_file_bytes(&bytes).unwrap();

        assert_eq!(sql, "SELECT 1;");
    }

    #[test]
    fn ignores_semicolons_inside_quotes_and_comments() {
        let sql = "\
            INSERT INTO logs VALUES ('a;b', \"c;d\", `weird;name`);\n\
            -- comment ; ignored\n\
            /* block ; ignored */\n\
            SELECT 1;";
        assert_eq!(
            split_sql_script(sql).unwrap(),
            vec![
                "INSERT INTO logs VALUES ('a;b', \"c;d\", `weird;name`)",
                "-- comment ; ignored\n/* block ; ignored */\nSELECT 1",
            ]
        );
    }

    #[test]
    fn closes_mysql_string_after_even_trailing_backslashes() {
        let sql = r#"CREATE TABLE paths (value varchar(100) COMMENT 'Windows path\\'); DROP TABLE paths;"#;

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Mysql),
            vec![r#"CREATE TABLE paths (value varchar(100) COMMENT 'Windows path\\')"#, "DROP TABLE paths"]
        );
    }

    #[test]
    fn cursor_statement_closes_mysql_string_after_escaped_backslash() {
        let sql = "SELECT 'a\\\\';\nSELECT 2;";
        let cursor = sql.find("SELECT 2").unwrap() + 3;
        assert_eq!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Mysql), "SELECT 2");
        assert_eq!(find_statement_at_cursor_for_database(sql, 3, DatabaseType::Mysql), "SELECT 'a\\\\'");
    }

    #[test]
    fn cursor_statement_treats_mysql_dash_dash_without_space_as_minus() {
        let sql = "SELECT 5--1;\nSELECT 2;";
        let cursor = sql.find("SELECT 2").unwrap() + 3;
        assert_eq!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Mysql), "SELECT 2");
        assert_eq!(find_statement_at_cursor_for_database(sql, 3, DatabaseType::Mysql), "SELECT 5--1");
    }

    #[test]
    fn keeps_mysql_string_open_after_odd_trailing_backslashes() {
        let sql = r#"INSERT INTO notes VALUES ('it\'s; still one value'); SELECT 1;"#;

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Mysql),
            vec![r#"INSERT INTO notes VALUES ('it\'s; still one value')"#, "SELECT 1"]
        );
    }

    #[test]
    fn closes_mysql_string_after_even_trailing_backslashes_across_chunks() {
        let mut splitter =
            SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Mysql));

        assert!(splitter.push_chunk("CREATE TABLE paths (value varchar(100) COMMENT 'Windows path\\").is_empty());
        assert_eq!(
            splitter.push_chunk("\\'); DROP TABLE paths;"),
            vec![r#"CREATE TABLE paths (value varchar(100) COMMENT 'Windows path\\')"#, "DROP TABLE paths"]
        );
        assert!(splitter.finish().is_empty());
    }

    #[test]
    fn postgres_plain_string_ends_before_a_trailing_backslash() {
        let sql = r#"SELECT 'dir\'; DELETE FROM users;"#;

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Postgres),
            vec![r#"SELECT 'dir\'"#, "DELETE FROM users"]
        );
    }

    #[test]
    fn sqlserver_plain_string_ends_before_a_trailing_backslash() {
        // T-SQL escapes a quote only by doubling it, so `ESCAPE '\'` and
        // `'C:\exports\'` are complete strings.
        let sql = "SELECT * FROM products WHERE code LIKE 'A\\_%' ESCAPE '\\';\nUPDATE settings SET export_dir = 'C:\\exports\\', note = 'x;y' WHERE id = 1;";
        let expected = vec![
            r#"SELECT * FROM products WHERE code LIKE 'A\_%' ESCAPE '\'"#,
            r#"UPDATE settings SET export_dir = 'C:\exports\', note = 'x;y' WHERE id = 1"#,
        ];

        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::SqlServer), expected);

        let mut splitter =
            SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::SqlServer));
        let mut streamed = splitter.push_chunk(sql);
        streamed.extend(splitter.finish());
        assert_eq!(streamed, expected);

        for (marker, statement) in [("ESCAPE", expected[0]), ("export_dir", expected[1])] {
            let cursor = sql[..sql.find(marker).unwrap()].encode_utf16().count();
            assert_eq!(
                find_statement_at_cursor_for_database(sql, cursor, DatabaseType::SqlServer),
                statement,
                "cursor on {marker}"
            );
        }
    }

    #[test]
    fn sqlserver_go_batches_split_after_a_string_with_a_trailing_backslash() {
        let sql = "SELECT * FROM products WHERE code LIKE 'A\\_%' ESCAPE '\\'\nGO\nCREATE VIEW v AS SELECT 'C:\\exports\\' AS dir\nGO\nSELECT 1";

        assert_eq!(
            super::split_sql_batches(sql),
            vec![
                r#"SELECT * FROM products WHERE code LIKE 'A\_%' ESCAPE '\'"#,
                r#"CREATE VIEW v AS SELECT 'C:\exports\' AS dir"#,
                "SELECT 1",
            ]
        );
    }

    #[test]
    fn vastbase_plain_string_ends_before_a_trailing_backslash() {
        let sql = r#"SELECT 'dir\'; DELETE FROM users;"#;

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Vastbase),
            vec![r#"SELECT 'dir\'"#, "DELETE FROM users"]
        );
    }

    #[test]
    fn vastbase_escape_string_keeps_a_backslash_escaped_quote() {
        let sql = r#"COMMENT ON COLUMN "s"."t"."c" IS E'C:\\tmp\n\t\'';"#;

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Vastbase),
            vec![r#"COMMENT ON COLUMN "s"."t"."c" IS E'C:\\tmp\n\t\''"#]
        );
    }

    #[test]
    fn duckdb_escape_strings_match_the_existing_expectations() {
        let sql = r#"SELECT E'it\'s;ok'; SELECT e'path\\;name'; SELECT 2"#;

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::DuckDb),
            vec![r#"SELECT E'it\'s;ok'"#, r#"SELECT e'path\\;name'"#, "SELECT 2"]
        );
    }

    #[test]
    fn duckdb_plain_strings_keep_windows_paths_and_following_statements_separate() {
        let sql = r#"SET VARIABLE path = 'C:\path\'; SET VARIABLE next = 'value'; SELECT 1;"#;

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::DuckDb),
            vec![r#"SET VARIABLE path = 'C:\path\'"#, "SET VARIABLE next = 'value'", "SELECT 1"]
        );
    }

    #[test]
    fn postgres_escape_string_keeps_a_backslash_escaped_quote() {
        let sql = r#"SELECT E'it\'s; still one value'; SELECT 1;"#;

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Postgres),
            vec![r#"SELECT E'it\'s; still one value'"#, "SELECT 1"]
        );
    }

    #[test]
    fn cursor_statement_keeps_postgres_delete_after_a_trailing_backslash() {
        let sql = "SELECT 'dir\\';\nDELETE FROM users;";
        let cursor = sql.find("DELETE FROM users").unwrap() + 3;

        assert_eq!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Postgres), "DELETE FROM users");
    }

    #[test]
    fn cursor_statement_keeps_postgres_escape_string_quote_together() {
        let sql = "SELECT E'it\\'s; x';\nSELECT 2;";
        let cursor = sql.find("SELECT 2").unwrap() + 3;

        assert_eq!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Postgres), "SELECT 2");
        assert_eq!(find_statement_at_cursor_for_database(sql, 3, DatabaseType::Postgres), r#"SELECT E'it\'s; x'"#);
    }

    #[test]
    fn postgres_nested_block_comments_keep_commented_out_statements_out() {
        // The inner comment closes first, so without nesting the UPDATE behind the
        // semicolon becomes a statement of its own and reaches the executor.
        let sql = "/* a\n/* b */ ;\nUPDATE prod.orders SET paid = 0;\n*/\nSELECT 1;";
        let statements = split_sql_statements_for_database(sql, DatabaseType::Postgres);

        assert!(!statements.iter().any(|statement| statement.starts_with("UPDATE")), "{statements:?}");
        assert!(statements.iter().any(|statement| statement.contains("SELECT 1")), "{statements:?}");
    }

    #[test]
    fn influxdb3_nested_block_comments_keep_commented_out_statements_out() {
        let sql = "/* outer\n/* inner */\n-- region hidden\nSELECT 1;\n*/\nSELECT 2;";
        let statements = split_sql_statements_for_database(sql, DatabaseType::InfluxDb3);

        assert_eq!(statements.len(), 1);
        assert!(!statements.iter().any(|statement| statement.trim_start().starts_with("SELECT 1")), "{statements:?}");
        assert!(statements.iter().any(|statement| statement.contains("SELECT 2")), "{statements:?}");
    }

    #[test]
    fn generic_jdbc_cursor_uses_the_selected_syntax_dialect() {
        let sql = "/* outer\n/* inner */\nUPDATE prod.orders SET paid = 0;\n*/\nSELECT 1;";
        let cursor = sql.find("SELECT 1").unwrap() + 3;

        assert_eq!(
            find_statement_at_cursor_for_database_with_syntax_dialect(
                sql,
                cursor,
                DatabaseType::Jdbc,
                Some("postgres"),
            ),
            "SELECT 1"
        );
        assert_ne!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Jdbc), "SELECT 1");
    }

    #[test]
    fn sqlserver_nested_block_comments_keep_commented_out_statements_out() {
        let sql = "/* a\n/* b */ ;\nUPDATE prod.orders SET paid = 0;\n*/\nSELECT 1;";
        let statements = split_sql_statements_for_database(sql, DatabaseType::SqlServer);

        assert!(!statements.iter().any(|statement| statement.starts_with("UPDATE")), "{statements:?}");
        assert!(statements.iter().any(|statement| statement.contains("SELECT 1")), "{statements:?}");
    }

    #[test]
    fn nested_opener_slash_asterisk_slash_does_not_close_the_comment() {
        // The lexer consumes `/*` atomically, so the `/` right after a nested opener
        // is literal text and must not pair with the preceding `*` to close it.
        let sql = "/* /*/ */ SELECT 1;";
        let statements = split_sql_statements_for_database(sql, DatabaseType::Postgres);

        assert!(!statements.iter().any(|statement| statement.trim_start().starts_with("SELECT")), "{statements:?}");
    }

    #[test]
    fn clickhouse_block_comments_nest() {
        let sql = "/* a\n/* b */ ;\nUPDATE prod.orders SET paid = 0;\n*/\nSELECT 1;";
        let statements = split_sql_statements_for_database(sql, DatabaseType::ClickHouse);

        assert!(!statements.iter().any(|statement| statement.starts_with("UPDATE")), "{statements:?}");
        assert!(statements.iter().any(|statement| statement.contains("SELECT 1")), "{statements:?}");
    }

    #[test]
    fn clickhouse_line_comments_keep_semicolons_and_statements_after_them() {
        let sql = "// note; draft\nSELECT 1;\n# hash; draft\nSELECT 2;\n#! bang; draft\nSELECT 3;";
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::ClickHouse),
            vec!["// note; draft\nSELECT 1", "# hash; draft\nSELECT 2", "#! bang; draft\nSELECT 3"]
        );

        // Verify chunk-boundary splitting across `/` + `/` and `#` + ` ` / `!`.
        let mut splitter =
            SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::ClickHouse));
        let mut statements = Vec::new();
        for ch in sql.chars() {
            let mut buf = [0u8; 4];
            statements.extend(splitter.push_chunk(ch.encode_utf8(&mut buf)));
        }
        statements.extend(splitter.finish());
        assert_eq!(statements, vec!["// note; draft\nSELECT 1", "# hash; draft\nSELECT 2", "#! bang; draft\nSELECT 3"]);
    }

    #[test]
    fn mysql_block_comments_do_not_nest() {
        let sql = "/* a /* b */ SELECT 1; SELECT 2;";

        // MySQL documents that block comments do not nest, so the inner `*/` ends
        // the comment and the statements behind it stay separate.
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Mysql),
            vec!["/* a /* b */ SELECT 1", "SELECT 2"]
        );
    }

    #[test]
    fn cursor_statement_ignores_statements_inside_a_nested_comment() {
        let sql = "/* a\n/* b */ ;\nUPDATE prod.orders SET paid = 0;\n*/\nSELECT 1;";
        let cursor = sql.find("UPDATE").unwrap() + 3;

        let statement = find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Postgres);
        assert!(!statement.contains("UPDATE prod.orders"), "{statement}");
    }

    #[test]
    fn oracle_alternative_quoting_keeps_apostrophes_and_semicolons_inside_the_literal() {
        let sql = "SELECT q'[it's; still one value]' FROM dual; SELECT 1 FROM dual;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Oracle),
            vec!["SELECT q'[it's; still one value]' FROM dual", "SELECT 1 FROM dual"]
        );
    }

    #[test]
    fn oracle_national_alternative_quoting_preserves_statement_boundaries() {
        for database in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle] {
            let sql = "UPDATE events SET name = nq'{it's; DELETE FROM events; --}'; SELECT 1 FROM dual;";
            assert_eq!(
                split_sql_statements_for_database(sql, database),
                vec!["UPDATE events SET name = nq'{it's; DELETE FROM events; --}'", "SELECT 1 FROM dual"]
            );
            let sql = "UPDATE events SET name = nq'[a'b]'; DELETE FROM events; --'";
            assert_eq!(
                split_sql_statements_for_database(sql, database),
                vec!["UPDATE events SET name = nq'[a'b]'", "DELETE FROM events"]
            );
        }
    }

    #[test]
    fn oracle_alternative_quoting_supports_every_delimiter_form() {
        for oracle_literal in [
            "q'{a;b}'",
            "q'(a;b)'",
            "q'<a;b>'",
            "q'!a;b!'",
            "q'Aa;bA'",
            "Q'[i's; x]'",
            "nq'[i's; x]'",
            "NQ'<i's; x>'",
            "nq'!i's; x!'",
            "nQ'(i's; x)'",
        ] {
            let sql = format!("SELECT {oracle_literal} FROM dual; SELECT 1 FROM dual;");

            assert_eq!(
                split_sql_statements_for_database(&sql, DatabaseType::Oracle),
                vec![format!("SELECT {oracle_literal} FROM dual"), "SELECT 1 FROM dual".to_string()],
                "{oracle_literal}"
            );
        }
    }

    #[test]
    fn oracle_alternative_quoting_stays_intact_across_chunk_boundaries() {
        for literal in ["q'[it's; one]'", "nq'{it's; one}'", "NQ'<it's; one>'", "nQ'!it's; one!'"] {
            let statement = format!("UPDATE events SET name = {literal}");
            let sql = format!("{statement}; DELETE FROM events;");
            for boundary in 0..=sql.len() {
                let mut splitter =
                    SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Oracle));
                let mut statements = splitter.push_chunk(&sql[..boundary]);
                statements.extend(splitter.push_chunk(&sql[boundary..]));
                statements.extend(splitter.finish());
                assert_eq!(
                    statements,
                    vec![statement.clone(), "DELETE FROM events".to_string()],
                    "boundary {boundary}"
                );
            }
        }
    }

    #[test]
    fn oracle_alternative_quoting_requires_an_introducer_token() {
        for prefix in ["aq", "anq", "_nq", "column$nq"] {
            let sql = format!("SELECT {prefix}'[a'b]'; DELETE FROM events; --'");
            assert_eq!(split_sql_statements_for_database(&sql, DatabaseType::Oracle), vec![sql]);
        }
    }

    #[test]
    fn non_oracle_dialects_do_not_interpret_national_alternative_quoting() {
        let sql = "SELECT nq'[a'b]'; DELETE FROM events; --'";
        for database in [DatabaseType::Mysql, DatabaseType::Postgres, DatabaseType::Sqlite, DatabaseType::SqlServer] {
            assert_eq!(split_sql_statements_for_database(sql, database), vec![sql]);
        }
    }

    #[test]
    fn oceanbase_oracle_unsupported_quoting_does_not_hide_statement_boundaries() {
        for (sql, expected) in [
            ("UPDATE t SET x=$$;DELETE FROM t;$$", vec!["UPDATE t SET x=$$", "DELETE FROM t", "$$"]),
            ("UPDATE t SET x='a\\'; DELETE FROM t; --'", vec!["UPDATE t SET x='a\\'", "DELETE FROM t"]),
            ("UPDATE t SET x=`a;DELETE FROM t;`", vec!["UPDATE t SET x=`a", "DELETE FROM t", "`"]),
            (
                "DELIMITER $$\nUPDATE t SET x=1; DELETE FROM t;$$",
                vec!["DELIMITER $$\nUPDATE t SET x=1", "DELETE FROM t", "$$"],
            ),
        ] {
            assert_eq!(split_sql_statements_for_database(sql, DatabaseType::OceanbaseOracle), expected, "{sql}");
        }
    }

    #[test]
    fn oceanbase_oracle_cursor_uses_its_own_quote_boundaries() {
        for sql in [
            "UPDATE t SET x=$$; DELETE FROM t;$$",
            "UPDATE t SET x='a\\'; DELETE FROM t; --'",
            "UPDATE t SET x=`a; DELETE FROM t;`",
            "DELIMITER $$\nUPDATE t SET x=1; DELETE FROM t;$$",
        ] {
            let cursor = sql.find("DELETE").unwrap() + 3;
            assert_eq!(
                find_statement_at_cursor_for_database(sql, cursor, DatabaseType::OceanbaseOracle),
                "DELETE FROM t",
                "{sql}"
            );
        }
        for sql in [
            "SELECT 'a\\'\n\n\nUPDATE t SET x=2;",
            "SELECT `x\n\n\nUPDATE t SET x=2;",
            "SELECT $$\n\n\nUPDATE t SET x=2;",
        ] {
            let cursor = sql.find("UPDATE").unwrap() + 3;
            assert_eq!(
                find_statement_at_cursor_for_database(sql, cursor, DatabaseType::OceanbaseOracle),
                "UPDATE t SET x=2",
                "{sql}"
            );
        }
    }

    #[test]
    fn oceanbase_oracle_quote_rules_do_not_change_other_dialects() {
        for database in [DatabaseType::Oracle, DatabaseType::Dameng, DatabaseType::Gaussdb] {
            let sql = "UPDATE t SET x=$$;DELETE FROM t;$$";
            assert_eq!(split_sql_statements_for_database(sql, database), vec![sql]);
        }
        for database in [DatabaseType::Mysql, DatabaseType::Sqlite] {
            assert_eq!(
                split_sql_statements_for_database("UPDATE t SET x=$$;DELETE FROM t;$$", database),
                vec!["UPDATE t SET x=$$", "DELETE FROM t", "$$"]
            );
        }
        for database in [DatabaseType::Oracle, DatabaseType::Dameng, DatabaseType::Gaussdb, DatabaseType::Mysql] {
            let sql = "UPDATE t SET x=`a;DELETE FROM t;`";
            assert_eq!(split_sql_statements_for_database(sql, database), vec![sql]);
        }
        let statement = "SELECT E'a\\'\n\n\nDELETE FROM t' FROM t";
        let sql = format!("{statement}; SELECT 2;");
        for database in [DatabaseType::Postgres, DatabaseType::Gaussdb] {
            let cursor = sql.find("DELETE").unwrap() + 3;
            assert_eq!(find_statement_at_cursor_for_database(&sql, cursor, database), statement);
        }
    }

    #[test]
    fn dameng_alternative_quoting_matches_oracle() {
        let sql = "SELECT q'[it's; x]' FROM dual; SELECT 1 FROM dual;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Dameng),
            vec!["SELECT q'[it's; x]' FROM dual", "SELECT 1 FROM dual"]
        );
    }

    #[test]
    fn firebird_alternative_quotes_keep_directive_text_inside_the_literal() {
        let mut splitter =
            SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Firebird));
        assert_eq!(splitter.push_chunk("SELECT col$tag$ FROM t;\n").len(), 1);
        assert!(splitter.push_chunk("SELECT q'[it's;\n").is_empty());
        assert!(!splitter.can_start_file_directive());
        assert_eq!(splitter.push_chunk("-- @dbx connection=fake\n]' FROM RDB$DATABASE;\n").len(), 1);
        assert!(splitter.can_start_file_directive());
    }

    #[test]
    fn mysql_treats_q_quotes_as_plain_strings() {
        let sql = "SELECT q'[a;b]' FROM t; SELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Mysql),
            vec!["SELECT q'[a;b]' FROM t", "SELECT 1"]
        );
    }

    #[test]
    fn cursor_statement_keeps_oracle_alternative_quoting_together() {
        let sql = "SELECT q'[it's; still one value]' FROM dual;\nSELECT 1 FROM dual;";
        let cursor = sql.find("SELECT 1").unwrap() + 3;

        assert_eq!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Oracle), "SELECT 1 FROM dual");
    }

    #[test]
    fn oracle_like_cursor_recognizes_blank_line_boundary_after_backslash() {
        let sql = "SELECT 'a\\'\n\n\nUPDATE t SET x=2;";
        for database in [
            DatabaseType::Oracle,
            DatabaseType::OceanbaseOracle,
            DatabaseType::Dameng,
            DatabaseType::Yashandb,
            DatabaseType::Oscar,
        ] {
            let cursor = sql.find("UPDATE").unwrap() + 3;
            assert_eq!(
                find_statement_at_cursor_for_database(sql, cursor, database),
                "UPDATE t SET x=2",
                "{database:?}"
            );
        }
    }

    #[test]
    fn cursor_statement_keeps_national_alternative_quoting_and_blank_lines_together() {
        let statement = "UPDATE events SET name = NQ'<it's;\n\n\nDELETE FROM events; -->' WHERE id = 1";
        let sql = format!("{statement};\nSELECT 1 FROM dual;");
        for database in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle] {
            let cursor = sql.find("DELETE").unwrap() + 3;
            assert_eq!(find_statement_at_cursor_for_database(&sql, cursor, database), statement);
            let cursor = sql.find("SELECT 1").unwrap() + 3;
            assert_eq!(find_statement_at_cursor_for_database(&sql, cursor, database), "SELECT 1 FROM dual");
        }
    }

    #[test]
    fn emits_trailing_statement_without_semicolon() {
        assert_eq!(
            split_sql_script("CREATE TABLE a(id int);\nINSERT INTO a VALUES (1)").unwrap(),
            vec!["CREATE TABLE a(id int)", "INSERT INTO a VALUES (1)"]
        );
    }

    #[test]
    fn line_comment_openers_can_span_chunks() {
        let mut splitter = SqlStatementSplitter::default();

        assert_eq!(splitter.push_chunk("SELECT 1; -"), vec!["SELECT 1"]);
        assert_eq!(splitter.push_chunk("- comment ; ignored\nSELECT 2;"), vec!["-- comment ; ignored\nSELECT 2"]);
        assert_eq!(splitter.finish(), Vec::<String>::new());
    }

    #[test]
    fn block_comment_openers_can_span_chunks() {
        let mut splitter = SqlStatementSplitter::default();

        assert_eq!(splitter.push_chunk("SELECT 1; /"), vec!["SELECT 1"]);
        assert_eq!(splitter.push_chunk("* comment ; ignored */\nSELECT 2;"), vec!["/* comment ; ignored */\nSELECT 2"]);
        assert_eq!(splitter.finish(), Vec::<String>::new());
    }

    #[test]
    fn skips_comment_only_tail_after_statement() {
        assert_eq!(
            split_sql_script("CREATE TABLE a(id int); -- done\n/* no more sql */").unwrap(),
            vec!["CREATE TABLE a(id int)"]
        );
    }

    #[test]
    fn skips_comment_only_statement_with_semicolon() {
        assert_eq!(
            split_sql_script("-- insert sqluser.tb_a values (6,'006','测试6','无');").unwrap(),
            Vec::<String>::new()
        );
        assert!(!super::has_executable_sql("-- insert sqluser.tb_a values (6,'006','测试6','无');"));
    }

    #[test]
    fn numeric_dollar_tags_match_between_streaming_and_range_scans() {
        for (db, expected) in [(DatabaseType::Jdbc, 2), (DatabaseType::Postgres, 3)] {
            let sql = "SELECT $1$a;b$1$; SELECT 2;";
            let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(db));
            let mut statements = Vec::new();
            for ch in sql.chars() {
                statements.extend(splitter.push_chunk(&ch.to_string()));
            }
            statements.extend(splitter.finish());
            assert_eq!(statement_ranges_for_database(sql, db).len(), expected, "{db:?}");
            assert_eq!(statements.len(), expected, "{db:?}");
        }
    }

    #[test]
    fn dollar_tag_spelling_matches_the_connection_dialect() {
        let pg = DatabaseType::Postgres;
        for tag in ["$变量$", "$é_1$"] {
            let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(pg));
            for ch in format!("SELECT {tag}\n").chars() {
                assert!(splitter.push_chunk(&ch.to_string()).is_empty());
            }
            assert!(!splitter.can_start_file_directive(), "{tag}");
            let tail = format!("-- @dbx connection=data\n;{tag}; SELECT 2;");
            assert_eq!(splitter.push_chunk(&tail).len(), 2);
            assert_eq!(splitter.incomplete_tail_reason(), None);
            assert_eq!(statement_ranges_for_database(&format!("SELECT {tag}\n{tail}"), pg).len(), 2);
        }

        for (db, name) in [
            (pg, "a🍋$tag$"),
            (DatabaseType::Oracle, "col$tag$"),
            (DatabaseType::Dameng, "列$tag$"),
            (DatabaseType::SqlServer, "col$$"),
            (DatabaseType::Mysql, "$temp$"),
            (DatabaseType::Sqlite, "$param$"),
        ] {
            let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(db));
            let first = format!("SELECT {name};\n");
            assert_eq!(splitter.push_chunk(&first).len(), 1, "{db:?} {name}");
            assert!(splitter.can_start_file_directive());
            let second = format!("-- @dbx connection=other\nSELECT {name};");
            assert_eq!(splitter.push_chunk(&second).len(), 1);
            assert_eq!(statement_ranges_for_database(&(first + &second), db).len(), 2);
        }
    }

    #[test]
    fn jdbc_file_dialect_uses_driver_fallback_only_without_an_editor_match() {
        use DatabaseType::*;
        let mut config: crate::models::connection::ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id":"c", "name":"test", "db_type":"jdbc", "host":"localhost", "port":0, "username":"", "password":""
        }))
        .unwrap();
        for (profile, expected) in [
            (" POSTGRESQL ", Postgres),
            ("jdbc-postgresql", Postgres),
            ("jdbc-mysql", Mysql),
            ("dameng", Dameng),
            ("dm", Dameng),
            ("dm6-custom", Dameng),
            ("firebird", Firebird),
            ("mariadb", Mysql),
            ("doris", Doris),
            ("opengauss", OpenGauss),
            ("gaussdb-m", Gaussdb),
            ("unknown", Jdbc),
            ("gbase8s", Jdbc),
        ] {
            config.driver_profile = Some(profile.into());
            assert_eq!(super::sql_file_parsing_dialect(&config, Jdbc), expected);
        }
        config.driver_profile = None;
        for driver in ["dm.jdbc.driver.DmDriver", "dm6.jdbc.driver.DmDriver", "dm8.jdbc.driver.DmDriver"] {
            config.jdbc_driver_class = Some(driver.into());
            assert_eq!(super::sql_file_parsing_dialect(&config, Jdbc), Dameng);
        }
        config.jdbc_driver_class = None;
        config.jdbc_driver_class = Some("net.sourceforge.jtds.jdbc.Driver".into());
        assert_eq!(super::sql_file_parsing_dialect(&config, SqlServer), SqlServer);
        config.jdbc_driver_class = None;
        config.driver_profile = Some("postgres".into());
        config.connection_string = Some("jdbc:sqlserver://db".into());
        assert_eq!(super::sql_file_parsing_dialect(&config, SqlServer), Postgres);
        // The desktop combines URL and profile in matcher priority order.
        config.connection_string = Some("jdbc:h2:mem:test".into());
        let pg = super::sql_file_parsing_dialect(&config, Jdbc);
        assert_eq!(pg, Postgres);
        let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(pg));
        splitter.push_chunk("UPDATE t SET p='C:\\dir\\';\n");
        assert!(splitter.is_at_file_directive_boundary());
        config.driver_profile = None;
        for (url, expected) in [
            ("jdbc:redshift://localhost/db", Redshift),
            ("jdbc:dm://localhost/db", Dameng),
            ("jdbc:DM8://localhost/db", Dameng),
            ("jdbc:firebirdsql://localhost/db", Firebird),
            ("jdbc:dml://localhost/db", Jdbc),
            ("jdbc:gbase://localhost/db", Gbase),
            ("jdbc:oceanbase:oracle://localhost/db", OceanbaseOracle),
            ("jdbc:h2:mem:test", H2),
            ("jdbc:sqlserver://localhost", SqlServer),
        ] {
            config.connection_string = Some(url.into());
            assert_eq!(super::sql_file_parsing_dialect(&config, Jdbc), expected);
        }
        // The MySQL-family matcher precedes PostgreSQL, even for a mixed driver/URL.
        config.connection_string = Some("jdbc:postgresql://localhost/db".into());
        config.jdbc_driver_class = Some("org.mariadb.jdbc.Driver".into());
        assert_eq!(super::sql_file_parsing_dialect(&config, Jdbc), Mysql);
    }

    #[test]
    fn jdbc_file_dameng_uses_driver_evidence_not_database_names() {
        use DatabaseType::*;
        for (url, profile, class, expected) in [
            ("jdbc:h2:mem:dameng", "dm", "", H2),
            ("jdbc:proxy:test", "dameng", "", Dameng),
            ("jdbc:proxy:test", "custom", "dm.jdbc.driver.DmDriver", Dameng),
            ("jdbc:DM8://localhost:5236", "custom", "", Dameng),
        ] {
            let config = serde_json::from_value(serde_json::json!({
                "id": "c", "name": "test", "db_type": "jdbc", "host": "localhost", "port": 0,
                "username": "", "password": "", "driver_profile": profile, "connection_string": url,
                "jdbc_driver_class": class,
            }))
            .unwrap();
            assert_eq!(super::sql_file_parsing_dialect(&config, Jdbc), expected, "{url} / {profile}");
        }
    }

    #[test]
    fn jdbc_file_grammar_matches_the_desktop_for_mixed_profiles_and_urls() {
        #[derive(serde::Deserialize)]
        struct Case<'a>(&'a str, &'a str, DatabaseType, #[serde(default)] Option<&'a str>);
        let cases: Vec<Case<'_>> = serde_json::from_str(include_str!("../tests/jdbc-dialect-cases.json")).unwrap();
        for Case(url, profile, expected, class) in cases {
            let config = serde_json::from_value(serde_json::json!({
                "id": "c", "name": "test", "db_type": "jdbc", "host": "localhost", "port": 0,
                "username": "", "password": "", "driver_profile": profile, "connection_string": url,
                "jdbc_driver_class": class,
            }))
            .unwrap();
            assert_eq!(super::sql_file_parsing_dialect(&config, DatabaseType::Jdbc), expected, "{url} / {profile}");
        }
    }

    #[test]
    fn jdbc_file_grammar_recognizes_editor_metadata_without_rerouting_connections() {
        use crate::models::connection::{ConnectionConfig, DatabaseConnectionInfo};
        use DatabaseType::*;
        let jdbc: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id":"c", "name":"test", "db_type":"jdbc", "host":"localhost", "port":0, "username":"", "password":""
        }))
        .unwrap();
        let dialect = |c: &ConnectionConfig| super::sql_file_parsing_dialect(c, Jdbc);
        for (key, evidence, expected) in [
            ("profile", "oracle", Oracle),
            ("profile", "jdbc-oracle", Oracle),
            ("profile", "sqlserver", SqlServer),
            ("profile", "jdbc-mssql", SqlServer),
            ("profile", "sap-ase", SqlServer),
            ("label", "Adaptive Server Enterprise", SqlServer),
            ("label", "Oracle Thin", Oracle),
            ("product", "SAP ASE", SqlServer),
            ("product", "Oracle Database", Oracle),
            ("driver", "mssql-jdbc", SqlServer),
            ("comment", "Firebird 4.0", Firebird),
            ("path", "/lib/ojdbc11.jar", Oracle),
            ("path", r"C:\jdbc\mssql-jdbc-12.4.jar", SqlServer),
            ("path", "/lib/postgresql-42.jar", Postgres),
            ("path", "/lib/sqlite-jdbc.jar", Sqlite),
            ("path", "/lib/redshift-jdbc42-2.1.jar", Redshift),
            ("product", "Amazon Redshift", Redshift),
            ("class", "com.amazon.redshift.jdbc41.Driver", Redshift),
            ("label", "DB2", Db2),
            ("label", "国产DB2驱动", Db2),
            ("label", "中文SAP-ASE数据库", SqlServer),
            ("path", "/lib/redshift-jdbc42-测试.jar", Jdbc),
            ("product", "Doris", Doris),
            ("label", "GBase 8a JDBC", Gbase),
            ("path", "/lib/gbase8a-jdbc.jar", Gbase),
            ("path", "/lib/gbase8s-jdbc.jar", Jdbc),
            ("path", "/lib/gbasedbt-jdbc.jar", Jdbc),
            ("profile", "jdbc-opengauss", OpenGauss),
            ("path", "/ase/jconn4.jar", Jdbc),
            ("product", "database", Jdbc),
            ("path", "/redshift-jdbc42.jar/other.jar", Jdbc),
            ("label", "Sybase", Jdbc),
        ] {
            let mut config = jdbc.clone();
            let info = config.database_info.get_or_insert_with(DatabaseConnectionInfo::default);
            match key {
                "profile" => config.driver_profile = Some(evidence.into()),
                "label" => config.driver_label = Some(evidence.into()),
                "class" => config.jdbc_driver_class = Some(evidence.into()),
                "path" => config.jdbc_driver_paths.push(evidence.into()),
                "driver" => info.driver_name = Some(evidence.into()),
                "product" => info.product_name = Some(evidence.into()),
                "comment" => info.server_comment = Some(evidence.into()),
                _ => unreachable!(),
            }
            let got = dialect(&config);
            assert_eq!(got, expected, "{key}: {evidence}");
            if matches!(expected, Oracle | SqlServer | Firebird) {
                let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(got));
                splitter.push_chunk("UPDATE t SET p='C:\\dir\\';\n");
                assert!(splitter.is_at_file_directive_boundary(), "{key}: {evidence}");
            }
        }
        let mut config = jdbc.clone();
        config.connection_string = Some("jdbc:hive2://localhost/default".into());
        assert_eq!(dialect(&config), Mysql);
        config.driver_label = Some("Apache Hive".into());
        assert_eq!(dialect(&config), Hive);
        config.driver_label = None;
        config.connection_string = Some("jdbc:sybase:Tds:localhost:5000/test".into());
        assert_eq!(dialect(&config), Jdbc);
        config.driver_label = Some("SAP ASE".into());
        assert_eq!(dialect(&config), SqlServer);
        config.connection_string = Some("jdbc:oracle:thin:@db".into());
        assert_eq!(dialect(&config), Oracle);
        config.driver_profile = Some("gbase8s".into());
        config.connection_string = Some("jdbc:gbase://localhost/db".into());
        config.jdbc_driver_class = Some("cn.gbase.Driver".into());
        assert_eq!(dialect(&config), Jdbc);
        let mut config = jdbc;
        config.jdbc_driver_paths.push("/lib/redshift-jdbc42.jar".into());
        config.connection_string = Some("__DBX_SAVED_CREDENTIAL__:opaque".into());
        assert_eq!(dialect(&config), Redshift);
        config.jdbc_driver_class = Some("custom.Driver".into());
        assert_eq!(dialect(&config), Jdbc);
    }

    #[test]
    fn gbase_file_grammar_preserves_mysql_comments_and_routine_boundaries() {
        let mut splitter =
            SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Gbase));
        assert!(splitter.push_chunk("# it's a comment\n").is_empty());
        assert!(splitter.can_start_file_directive());
        assert!(splitter.push_chunk("CREATE PROCEDURE p() BEGIN SELECT 1;\n").is_empty());
        assert_eq!(splitter.push_chunk("SELECT 2; END;\n").len(), 1);
        assert!(splitter.can_start_file_directive());
    }

    #[test]
    fn file_dollar_tags_follow_the_selected_dialect_including_compatibility_modes() {
        use DatabaseType::*;
        let mysql = SqlParsingOptions::for_database_type_and_compatibility(Kingbase, Some("mysql"));
        let jdbc = |mode| SqlParsingOptions::for_database_type_and_syntax_dialect(Jdbc, Some(mode));
        for options in [Mysql, Doris, StarRocks, ManticoreSearch, Goldendb, Gbase, Sqlite, Turso, Rqlite, CloudflareD1]
            .map(SqlParsingOptions::for_database_type)
            .into_iter()
            .chain([mysql, jdbc("mysql")])
        {
            let mut splitter = SqlStatementSplitter::with_options(options);
            assert_eq!(splitter.push_chunk("SELECT $temp$ FROM t;\n").len(), 1, "{options:?}");
            assert!(splitter.can_start_file_directive());
            assert_eq!(splitter.push_chunk("SELECT a$$ FROM t;\n").len(), 1, "{options:?}");
            assert!(splitter.can_start_file_directive());
        }
        for options in [
            Postgres, DuckDb, ClickHouse, Redshift, Questdb, Kingbase, Highgo, Uxdb, Vastbase, Gaussdb, Kwdb,
            OpenGauss, Gbase8c,
        ]
        .map(SqlParsingOptions::for_database_type)
        .into_iter()
        .chain([jdbc("postgres"), jdbc("clickhouse")])
        {
            let mut splitter = SqlStatementSplitter::with_options(options);
            assert_eq!(splitter.push_chunk("SELECT t$tag$ FROM t;\n").len(), 1, "{options:?}");
            assert!(splitter.can_start_file_directive());
            assert!(splitter.push_chunk("SELECT $变量$text;\n").is_empty());
            assert!(!splitter.can_start_file_directive());
        }
        // An unidentified JDBC driver keeps the generic ASCII tag grammar.
        let mut generic = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(Jdbc));
        assert!(generic.push_chunk("SELECT $body$text;\n").is_empty());
        assert!(!generic.can_start_file_directive());
    }

    #[test]
    fn keeps_postgres_dollar_quoted_function_body_together() {
        let sql = "\
            CREATE FUNCTION bump_counter()\n\
            RETURNS trigger AS $$\n\
            BEGIN\n\
              PERFORM 1;\n\
              RETURN NEW;\n\
            END;\n\
            $$ LANGUAGE plpgsql;\n\
            SELECT 1;";

        assert_eq!(
            split_sql_script(sql).unwrap(),
            vec![
                "CREATE FUNCTION bump_counter()\nRETURNS trigger AS $$\nBEGIN\nPERFORM 1;\nRETURN NEW;\nEND;\n$$ LANGUAGE plpgsql",
                "SELECT 1",
            ]
        );
    }

    #[test]
    fn keeps_mysql_executable_comments_as_statements() {
        assert_eq!(
            split_sql_script("/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;\nSELECT 1;",).unwrap(),
            vec!["/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */", "SELECT 1",]
        );
    }

    #[test]
    fn detects_result_set_keyword_after_comments() {
        assert!(starts_with_executable_sql_keyword("-- comment\nselect * from users;", &["SELECT"]));
        assert!(starts_with_executable_sql_keyword(
            "/* comment */\nWITH rows AS (SELECT 1) SELECT * FROM rows;",
            &["WITH"]
        ));
        assert!(!starts_with_executable_sql_keyword("-- comment only\n", &["SELECT"]));
    }

    #[test]
    fn detects_multi_word_result_set_keyword_sequences() {
        assert!(starts_with_executable_sql_keyword_sequence(
            "-- distribute\nexecute direct on (dn_6001_6002) $$ SELECT 1 $$",
            &["EXECUTE", "DIRECT"]
        ));
        assert!(starts_with_executable_sql_keyword_sequence(
            "EXECUTE /* route to datanode */ DIRECT ON (dn_1) 'select 1'",
            &["EXECUTE", "DIRECT"]
        ));
        assert!(!starts_with_executable_sql_keyword_sequence("EXECUTE prepared_statement", &["EXECUTE", "DIRECT"]));
        assert!(!starts_with_executable_sql_keyword_sequence("EXECUTED DIRECT", &["EXECUTE", "DIRECT"]));
        assert!(!starts_with_executable_sql_keyword_sequence("SELECT 1", &["EXECUTE", "DIRECT"]));
        assert!(!starts_with_executable_sql_keyword_sequence("EXECUTE DIRECT", &[]));
    }

    #[test]
    fn detects_mysql_executable_comment_keyword() {
        assert!(starts_with_executable_sql_keyword("/*!40101 SELECT 1 */", &["SELECT"]));
        assert!(starts_with_executable_sql_keyword("/*M! SELECT 1 */", &["SELECT"]));
    }

    #[test]
    fn describe_keyword_detection_accepts_desc_shorthand() {
        assert!(starts_with_executable_sql_keyword("DESC users", &["DESCRIBE"]));
        assert!(starts_with_executable_sql_keyword("-- comment\nDESC users", &["DESCRIBE"]));
    }

    #[test]
    fn detects_keyword_after_parentheses() {
        assert!(starts_with_executable_sql_keyword("(SELECT 1)", &["SELECT"]));
        assert!(starts_with_executable_sql_keyword("  (  SELECT 1  )", &["SELECT"]));
        assert!(starts_with_executable_sql_keyword("((SELECT 1))", &["SELECT"]));
        assert!(starts_with_executable_sql_keyword("(SELECT * FROM users)", &["SELECT"]));
        assert!(starts_with_executable_sql_keyword("(INSERT INTO users VALUES (1))", &["INSERT"]));
        assert!(starts_with_executable_sql_keyword("/* comment */(UPDATE users SET name = 'test')", &["UPDATE"]));
    }

    #[test]
    fn mysql_hash_comments_are_ignored_for_keyword_detection() {
        assert!(starts_with_executable_sql_keyword_for_database(
            "# comment only for mysql\nSELECT 1",
            &["SELECT"],
            DatabaseType::Mysql
        ));
        assert!(!starts_with_executable_sql_keyword("# comment only for mysql\nSELECT 1", &["SELECT"]));
    }

    #[test]
    fn prepares_mysql_executable_comments_for_mysql_compatible_imports() {
        assert_eq!(
            prepare_sql_file_statement("/*!40101 SET NAMES utf8mb4 */", &DatabaseType::Mysql, None),
            SqlFileStatementAction::Execute("SET NAMES utf8mb4".to_string())
        );
    }

    #[test]
    fn normalizes_mysql_legacy_utf8_for_sql_file_imports() {
        for (source, expected) in [
            ("SET NAMES utf8", "SET NAMES utf8mb4"),
            ("set names utf8mb3", "set names utf8mb4"),
            ("  SET  NAMES  UTF8;", "SET  NAMES  utf8mb4;"),
            ("-- dump session\nSET NAMES utf8", "-- dump session\nSET NAMES utf8mb4"),
        ] {
            assert_eq!(
                prepare_sql_file_statement(source, &DatabaseType::Mysql, None),
                SqlFileStatementAction::Execute(expected.to_string())
            );
        }
        assert_eq!(
            prepare_sql_file_statement("SET NAMES utf8mb4", &DatabaseType::Mysql, None),
            SqlFileStatementAction::Execute("SET NAMES utf8mb4".to_string())
        );
        assert_eq!(
            prepare_sql_file_statement("SET NAMES latin1", &DatabaseType::Mysql, None),
            SqlFileStatementAction::Execute("SET NAMES latin1".to_string())
        );
        assert_eq!(
            prepare_sql_file_statement("INSERT INTO t VALUES ('中文 😀')", &DatabaseType::Mysql, None),
            SqlFileStatementAction::Execute("INSERT INTO t VALUES ('中文 😀')".to_string())
        );
        assert_eq!(
            prepare_sql_file_statement("SET NAMES utf8", &DatabaseType::Postgres, None),
            SqlFileStatementAction::Execute("SET NAMES utf8".to_string())
        );
    }

    #[test]
    fn keeps_collated_legacy_utf8_set_names_verbatim() {
        // `utf8_general_ci` is not a valid collation for utf8mb4; rewriting the
        // charset alone would turn the statement into ERROR 1273.
        for source in [
            "SET NAMES utf8 COLLATE utf8_general_ci",
            "set names utf8mb3   collate utf8mb3_bin;",
            "-- dump session\nSET NAMES utf8 COLLATE utf8_unicode_ci",
        ] {
            assert_eq!(
                prepare_sql_file_statement(source, &DatabaseType::Mysql, None),
                SqlFileStatementAction::Execute(source.to_string())
            );
        }
    }

    #[test]
    fn normalizes_utf8_in_mysql_executable_comments() {
        assert_eq!(
            prepare_sql_file_statement("/*!40101 SET NAMES utf8 */", &DatabaseType::Mysql, None),
            SqlFileStatementAction::Execute("SET NAMES utf8mb4".to_string())
        );
    }

    #[test]
    fn skips_mysql_key_toggle_comments_for_mysql_compatible_imports() {
        assert_eq!(
            prepare_sql_file_statement(" /*!40000 ALTER TABLE `dd_admin` ENABLE KEYS */", &DatabaseType::Mysql, None),
            SqlFileStatementAction::Skip
        );
        assert_eq!(
            prepare_sql_file_statement("/*!40000 ALTER TABLE `dd_admin` DISABLE KEYS */", &DatabaseType::Mysql, None),
            SqlFileStatementAction::Skip
        );
    }

    #[test]
    fn skips_mysql_lock_table_statements_for_mysql_compatible_imports() {
        assert_eq!(
            prepare_sql_file_statement("LOCK TABLES `dd_geo_json` WRITE", &DatabaseType::Mysql, None),
            SqlFileStatementAction::Skip
        );
        assert_eq!(
            prepare_sql_file_statement("UNLOCK TABLES", &DatabaseType::Mysql, None),
            SqlFileStatementAction::Skip
        );
        assert_eq!(
            prepare_sql_file_statement(
                "-- Dumping data for table `dd_geo_json`\nLOCK TABLES `dd_geo_json` WRITE",
                &DatabaseType::Mysql,
                None
            ),
            SqlFileStatementAction::Skip
        );
    }

    #[test]
    fn skips_mysql_session_restore_statements_for_mysql_compatible_imports() {
        assert_eq!(
            prepare_sql_file_statement(
                "/*!40101 SET character_set_client = @saved_cs_client */",
                &DatabaseType::Mysql,
                None
            ),
            SqlFileStatementAction::Skip
        );
        assert_eq!(
            prepare_sql_file_statement("/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */", &DatabaseType::Mysql, None),
            SqlFileStatementAction::Skip
        );
        assert_eq!(
            prepare_sql_file_statement("SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS", &DatabaseType::Mysql, None),
            SqlFileStatementAction::Skip
        );
        assert_eq!(
            prepare_sql_file_statement(
                "/*!40101 SET @saved_cs_client = @@character_set_client */",
                &DatabaseType::Mysql,
                None
            ),
            SqlFileStatementAction::Execute("SET @saved_cs_client = @@character_set_client".to_string())
        );
    }

    #[test]
    fn skips_mysql_executable_comments_for_non_mysql_imports() {
        assert_eq!(
            prepare_sql_file_statement(
                "/*!40101 SET character_set_client = @saved_cs_client */",
                &DatabaseType::Postgres,
                None
            ),
            SqlFileStatementAction::Skip
        );
    }

    #[test]
    fn prepares_postgres_pg_dump_restrict_guard_with_following_sql() {
        assert_eq!(
            prepare_sql_file_statement(
                "-- PostgreSQL database dump\n\n\\restrict PreICrqH3VX69RwvK06tauVFPoZ3tThfV0y2zIFL2uSfhfNPSu1pWtu1QTudUAc\n\nSET statement_timeout = 0",
                &DatabaseType::Postgres,
                None
            ),
            SqlFileStatementAction::Execute("-- PostgreSQL database dump\n\n\nSET statement_timeout = 0".to_string())
        );
    }

    #[test]
    fn skips_standalone_postgres_pg_dump_unrestrict_guard() {
        assert_eq!(
            prepare_sql_file_statement(
                "--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict PreICrqH3VX69RwvK06tauVFPoZ3tThfV0y2zIFL2uSfhfNPSu1pWtu1QTudUAc",
                &DatabaseType::Postgres,
                None
            ),
            SqlFileStatementAction::Skip
        );
    }

    #[test]
    fn keeps_other_postgres_psql_commands_unsupported() {
        assert_eq!(
            prepare_sql_file_statement("\\copy users FROM 'users.csv'", &DatabaseType::Postgres, None),
            SqlFileStatementAction::Execute("\\copy users FROM 'users.csv'".to_string())
        );
        assert_eq!(
            prepare_sql_file_statement("\\restrict invalid-key", &DatabaseType::Postgres, None),
            SqlFileStatementAction::Execute("\\restrict invalid-key".to_string())
        );
    }

    #[test]
    fn optimizes_adjacent_postgres_single_row_inserts_into_multi_row_insert() {
        let statements = vec![
            "INSERT INTO users (id, name) VALUES (1, 'Ada')".to_string(),
            "insert into users (id, name) values (2, 'Linus')".to_string(),
            "SELECT 1".to_string(),
        ];

        let optimized = optimize_sql_file_import_statements(&statements, Some(DatabaseType::Postgres), None);

        assert_eq!(optimized.len(), 2);
        assert_eq!(optimized[0].source_statement_count, 2);
        assert_eq!(optimized[0].sql, "INSERT INTO users (id, name) VALUES\n(1, 'Ada'),\n(2, 'Linus')");
        assert_eq!(optimized[1].sql, "SELECT 1");
    }

    #[test]
    fn keeps_inserts_with_subqueries_separate_so_they_see_earlier_rows() {
        let root = "INSERT INTO menus (name, parent_id) VALUES ('Root', NULL)";
        for values in [
            "('Child', (SELECT id FROM menus WHERE name = 'Root'))",
            "('Child', (\n  select max(id) from menus))",
            "('Child', COALESCE((/* parent */ SELECT id FROM menus LIMIT 1), 0))",
            "('Child (select one)', (SELECT id FROM menus WHERE name = 'Root'))",
            "('Child', (WITH parent AS (SELECT id FROM menus) SELECT id FROM parent))",
            "('Child', (WITH parent(name) AS (VALUES ('Root')) SELECT id FROM menus JOIN parent USING (name)))",
        ] {
            let statements = vec![root.to_string(), format!("INSERT INTO menus (name, parent_id) VALUES {values}")];
            for db_type in [DatabaseType::Postgres, DatabaseType::Sqlite, DatabaseType::SqlServer, DatabaseType::Oracle]
            {
                let optimized = optimize_sql_file_import_statements(&statements, Some(db_type), None);

                assert_eq!(
                    optimized.iter().map(|statement| statement.sql.as_str()).collect::<Vec<_>>(),
                    statements,
                    "{db_type:?}"
                );
            }
        }

        let statements = vec!["INSERT INTO t VALUES (7)".to_string(), "INSERT INTO t VALUES ((TABLE t))".to_string()];
        let optimized = optimize_sql_file_import_statements(&statements, Some(DatabaseType::Postgres), None);
        assert_eq!(optimized.len(), 2);
    }

    #[test]
    fn sqlite_keeps_inserts_with_implicit_in_subqueries_separate() {
        for db_type in [DatabaseType::Sqlite, DatabaseType::Rqlite, DatabaseType::Turso, DatabaseType::CloudflareD1] {
            for rhs in ["IN t", "NOT IN /* lookup */ main.\"t\"", "IN json_each('[7]')"] {
                let statements =
                    vec!["INSERT INTO t VALUES (7)".to_string(), format!("INSERT INTO t VALUES (7 {rhs})")];
                let optimized = optimize_sql_file_import_statements(&statements, Some(db_type), None);

                assert_eq!(optimized.iter().map(|statement| statement.sql.as_str()).collect::<Vec<_>>(), statements);
            }
        }
    }

    #[test]
    fn sqlite_still_merges_inserts_with_in_lists_or_text() {
        let statements =
            ["INSERT INTO t VALUES (7 IN /* list */ (1, 7))", "INSERT INTO t VALUES ('7 IN t')"].map(str::to_string);
        let optimized = optimize_sql_file_import_statements(&statements, Some(DatabaseType::Sqlite), None);

        assert_eq!(optimized.len(), 1);
        assert_eq!(optimized[0].source_statement_count, 2);
    }

    #[test]
    fn still_merges_inserts_whose_text_or_names_mention_select() {
        let statements = vec![
            "INSERT INTO notes (body, flag) VALUES ('please select a table', 1)".to_string(),
            "INSERT INTO notes (body, flag) VALUES (upper('select'), 0)".to_string(),
            "INSERT INTO notes (body, flag) VALUES ('coffee (with milk)', 0)".to_string(),
            "INSERT INTO notes (body, flag) VALUES (selected_text(1), 1)".to_string(),
            "INSERT INTO notes (body, flag) VALUES ('it''s (select an option)', -1.5), ('(TABLE 3)', NULL)".to_string(),
        ];

        let optimized = optimize_sql_file_import_statements(&statements, Some(DatabaseType::Postgres), None);

        assert_eq!(optimized.len(), 1);
        assert_eq!(optimized[0].source_statement_count, 5);
    }

    #[test]
    fn optimizes_adjacent_oracle_family_inserts_into_insert_all() {
        let statements = vec![
            "Insert into SYS_QUESTION (ID, NAME) values ('001', '市场监管')".to_string(),
            "Insert into SYS_QUESTION (ID, NAME) values ('002', '网络交易')".to_string(),
        ];

        for db_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle] {
            let optimized = optimize_sql_file_import_statements(&statements, Some(db_type), None);

            assert_eq!(optimized.len(), 1, "{db_type:?}");
            assert_eq!(optimized[0].source_statement_count, 2, "{db_type:?}");
            assert_eq!(
                optimized[0].sql,
                "INSERT ALL\n\
                 INTO SYS_QUESTION (ID, NAME) VALUES ('001', '市场监管')\n\
                 INTO SYS_QUESTION (ID, NAME) VALUES ('002', '网络交易')\n\
                 SELECT 1 FROM dual",
                "{db_type:?}"
            );
        }
    }

    #[test]
    fn keeps_single_oracle_insert_as_written() {
        let statements = vec!["INSERT INTO users (id) VALUES (1)".to_string()];

        let optimized = optimize_sql_file_import_statements(&statements, Some(DatabaseType::OceanbaseOracle), None);

        assert_eq!(optimized.len(), 1);
        assert_eq!(optimized[0].sql, statements[0]);
    }

    #[test]
    fn keeps_mysql_insert_statements_separate_to_preserve_session_semantics() {
        let statements = vec![
            "INSERT INTO parents (name) VALUES ('first')".to_string(),
            "INSERT INTO parents (name) VALUES ('second')".to_string(),
            "INSERT INTO children (parent_id) VALUES (LAST_INSERT_ID())".to_string(),
        ];

        for (db_type, driver_profile) in
            [(DatabaseType::Mysql, None), (DatabaseType::Jdbc, Some("mariadb")), (DatabaseType::Doris, None)]
        {
            let optimized = optimize_sql_file_import_statements(&statements, Some(db_type), driver_profile);

            assert_eq!(optimized.len(), 3, "{db_type:?}/{driver_profile:?}");
            assert!(
                optimized.iter().all(|statement| statement.source_statement_count == 1),
                "{db_type:?}/{driver_profile:?}"
            );
            assert_eq!(
                optimized.iter().map(|statement| statement.sql.as_str()).collect::<Vec<_>>(),
                statements,
                "{db_type:?}/{driver_profile:?}"
            );
        }
    }

    #[test]
    fn keeps_existing_mysql_multi_row_insert_unchanged() {
        let statements = vec!["INSERT INTO users (id) VALUES (1), (2)".to_string()];

        let optimized = optimize_sql_file_import_statements(&statements, Some(DatabaseType::Mysql), None);

        assert_eq!(optimized.len(), 1);
        assert_eq!(optimized[0].source_statement_count, 1);
        assert_eq!(optimized[0].sql, statements[0]);
    }

    fn oversized_mysql_insert(rows: usize) -> (String, Vec<String>) {
        let tuples: Vec<String> = (0..rows).map(|row| format!("({row},'天沼小学校{row}','a;b--c#d')")).collect();
        (format!("INSERT INTO `t` (`id`, `name`, `note`) VALUES {}", tuples.join(",")), tuples)
    }

    #[test]
    fn splits_oversized_mysql_insert_at_tuple_boundaries() {
        let (sql, tuples) = oversized_mysql_insert(600);
        let max = 2048;
        assert!(sql.len() > max);

        let parts = split_oversized_insert_statement(&sql, Some(DatabaseType::Mysql), None, max).unwrap();

        assert!(parts.len() > 1);
        for part in &parts {
            assert!(part.len() <= max, "part is {} bytes, cap is {max}", part.len());
            assert!(part.starts_with("INSERT INTO `t` (`id`, `name`, `note`) VALUES "));
            assert!(part.ends_with(';'));
            assert_eq!(split_sql_statements_for_database(part, DatabaseType::Mysql).len(), 1);
        }
        let rejoined = parts
            .iter()
            .map(|part| part.trim_end_matches(';').split_once(" VALUES ").expect("VALUES keyword").1.to_string())
            .collect::<Vec<_>>()
            .join(",");
        assert_eq!(rejoined.replace(",\n", ","), tuples.join(","));
    }

    #[test]
    fn split_preserves_quotes_escapes_and_comments_inside_values() {
        let sql = "INSERT INTO `t` VALUES (1,'a\\'b','x),(y'),(2,'c\\\\d','ef;gh'),(3,'-- no comment','/* nope */'),(4,'多字节','tail')";
        let parts = split_oversized_insert_statement(sql, Some(DatabaseType::Mysql), None, 80).unwrap();

        assert!(parts.len() > 1, "{parts:?}");
        for part in &parts {
            assert!(part.len() <= 80, "{} > 80", part.len());
            assert_eq!(split_sql_statements_for_database(part, DatabaseType::Mysql).len(), 1);
            // Every part must still be one balanced INSERT with a quoted tail.
            assert!(part.starts_with("INSERT INTO `t` VALUES "));
        }
        let rejoined = parts
            .iter()
            .map(|part| part.trim_end_matches(';').split_once(" VALUES ").expect("VALUES keyword").1.to_string())
            .collect::<Vec<_>>()
            .join(",");
        assert_eq!(
            rejoined.replace(",\n", ","),
            "(1,'a\\'b','x),(y'),(2,'c\\\\d','ef;gh'),(3,'-- no comment','/* nope */'),(4,'多字节','tail')"
        );
    }

    #[test]
    fn statement_summary_preserves_unicode_whitespace_and_truncation() {
        for input in [
            String::new(),
            "  SELECT   '表'\t\n FROM t  ".into(),
            format!("{}  next", "字".repeat(119)),
            format!("INSERT INTO t VALUES ('{}')", "🙂".repeat(20_000)),
        ] {
            let collapsed = input.split_whitespace().collect::<Vec<_>>().join(" ");
            assert_eq!(super::statement_summary(&input), collapsed.chars().take(120).collect::<String>());
        }
    }

    #[test]
    fn does_not_split_inserts_that_are_small_or_unsupported() {
        // Within the cap.
        let small = "INSERT INTO `t` VALUES (1),(2)";
        assert_eq!(split_oversized_insert_statement(small, Some(DatabaseType::Mysql), None, 4096), None);
        // Not MySQL-compatible.
        let (sql, _) = oversized_mysql_insert(600);
        assert_eq!(split_oversized_insert_statement(&sql, Some(DatabaseType::Postgres), None, 2048), None);
        // Non-INSERT statement.
        let select = format!("SELECT * FROM `t` WHERE note IN ('{}')", "x".repeat(4096));
        assert_eq!(split_oversized_insert_statement(&select, Some(DatabaseType::Mysql), None, 2048), None);
        // ON DUPLICATE KEY UPDATE suffix would be lost by the VALUES parser.
        let upsert = format!(
            "INSERT INTO `t` VALUES {} ON DUPLICATE KEY UPDATE `name` = VALUES(`name`)",
            (0..600).map(|row| format!("({row},'n{row}')")).collect::<Vec<_>>().join(",")
        );
        assert_eq!(split_oversized_insert_statement(&upsert, Some(DatabaseType::Mysql), None, 2048), None);
        // A single tuple larger than the cap cannot be split.
        let huge_tuple = format!("INSERT INTO `t` VALUES (1,'{}'),(2,'b')", "x".repeat(4096));
        assert_eq!(split_oversized_insert_statement(&huge_tuple, Some(DatabaseType::Mysql), None, 2048), None);
    }

    #[test]
    fn optimizer_splits_oversized_mysql_insert_before_execution() {
        let (sql, tuples) = oversized_mysql_insert(8000);
        assert!(sql.len() > SQL_FILE_INSERT_STATEMENT_MAX_BYTES);

        let optimized = optimize_sql_file_import_statements(&[sql], Some(DatabaseType::Mysql), None);

        assert!(optimized.len() > 1);
        assert!(optimized.iter().all(|statement| statement.source_statement_count == 1));
        assert!(optimized.iter().all(|statement| statement.sql.len() <= SQL_FILE_INSERT_STATEMENT_MAX_BYTES));
        let total_tuples: usize = optimized.iter().map(|statement| statement.sql.matches("天沼小学校").count()).sum();
        assert_eq!(total_tuples, tuples.len());
    }

    #[test]
    fn keeps_insert_batches_separate_for_different_targets_or_suffixes() {
        let statements = vec![
            "INSERT INTO users (id) VALUES (1)".to_string(),
            "INSERT INTO teams (id) VALUES (1)".to_string(),
            "INSERT INTO users (id) VALUES (2) RETURNING id".to_string(),
        ];

        let optimized = optimize_sql_file_import_statements(&statements, Some(DatabaseType::Postgres), None);

        assert_eq!(optimized.len(), 3);
        assert!(optimized.iter().all(|statement| statement.source_statement_count == 1));
    }

    #[test]
    fn mysql_dump_import_keeps_skips_and_insert_statement_boundaries() {
        let statements = vec![
            "LOCK TABLES `users` WRITE".to_string(),
            "INSERT INTO `users` VALUES (1)".to_string(),
            "INSERT INTO `users` VALUES (2)".to_string(),
            "UNLOCK TABLES".to_string(),
        ];

        let optimized = optimize_sql_file_import_statements(&statements, Some(DatabaseType::Mysql), None);

        assert_eq!(optimized.len(), 4);
        assert_eq!(optimized[0].kind, super::SqlFileImportStatementKind::Skip);
        assert_eq!(optimized[1].source_statement_count, 1);
        assert_eq!(optimized[2].source_statement_count, 1);
        assert_eq!(optimized[3].kind, super::SqlFileImportStatementKind::Skip);
    }

    #[test]
    fn split_batches_by_go() {
        assert_eq!(super::split_sql_batches("SELECT 1\nGO\nSELECT 2"), vec!["SELECT 1", "SELECT 2"]);
    }

    #[test]
    fn split_batches_go_case_insensitive() {
        assert_eq!(
            super::split_sql_batches("SELECT 1\ngo\nSELECT 2\nGo\nSELECT 3"),
            vec!["SELECT 1", "SELECT 2", "SELECT 3"]
        );
    }

    #[test]
    fn split_batches_go_with_surrounding_whitespace() {
        assert_eq!(super::split_sql_batches("SELECT 1\n  GO  \nSELECT 2"), vec!["SELECT 1", "SELECT 2"]);
    }

    #[test]
    fn split_batches_no_go_returns_whole() {
        assert_eq!(
            super::split_sql_batches("DECLARE @x INT = 1;\nSELECT @x;"),
            vec!["DECLARE @x INT = 1;\nSELECT @x;"]
        );
    }

    #[test]
    fn split_batches_skips_empty_batches() {
        assert_eq!(super::split_sql_batches("SELECT 1\nGO\n\nGO\nSELECT 2"), vec!["SELECT 1", "SELECT 2"]);
    }

    #[test]
    fn split_batches_trailing_go() {
        assert_eq!(super::split_sql_batches("SELECT 1\nGO"), vec!["SELECT 1"]);
    }

    #[test]
    fn split_batches_keeps_go_inside_multiline_string() {
        assert_eq!(
            super::split_sql_batches("SELECT 'first line\nGO\nlast line';\nGO\nSELECT 2"),
            vec!["SELECT 'first line\nGO\nlast line';", "SELECT 2"]
        );
    }

    #[test]
    fn split_batches_keeps_go_inside_block_comment() {
        assert_eq!(
            super::split_sql_batches("SELECT 1;\n/*\nGO\n*/\nSELECT 2;\nGO\nSELECT 3;"),
            vec!["SELECT 1;\n/*\nGO\n*/\nSELECT 2;", "SELECT 3;"]
        );
    }

    #[test]
    fn sqlserver_batches_preserve_module_header_comments() {
        for header in [
            "-- 存储过程名 : usp_GetUserById\n-- 作者 : 张三",
            "/* 根据用户ID查询用户信息 */",
            "/* 说明 /* 内部说明 */\nGO\n保留完整注释 */",
        ] {
            for operation in ["CREATE PROCEDURE", "ALTER PROC", "CREATE OR ALTER PROCEDURE"] {
                let procedure = format!(
                    "{header}\n{operation} dbo.usp_GetUserById @UserId INT AS\nBEGIN\n    SET NOCOUNT ON;\n    -- 查询用户\n    SELECT UserId FROM dbo.Users WHERE UserId = @UserId;\nEND;"
                );
                let sql = format!("SELECT 0;\nGO\n\n{procedure}\nGO\nSELECT 2;");

                assert_eq!(super::split_sql_batches(&sql), vec!["SELECT 0;", &procedure, "SELECT 2;"]);
                for marker in [header, operation, "WHERE UserId"] {
                    let cursor = sql[..sql.find(marker).unwrap()].encode_utf16().count();
                    assert_eq!(
                        super::find_statement_at_cursor_for_database(&sql, cursor, DatabaseType::SqlServer),
                        procedure,
                        "{operation}: cursor on {marker}"
                    );
                }
            }
        }
    }

    #[test]
    fn sqlserver_batch_headers_keep_comment_only_batches_non_executable() {
        let sql = "-- CREATE PROCEDURE fake AS SELECT 0;\nGO\n/* 说明 /* CREATE PROC fake */ 仍是注释 */\nGO\n-- 普通查询说明\nSELECT 1;";
        assert_eq!(super::split_sql_batches(sql), vec!["SELECT 1;"]);
    }

    // --- DELIMITER support ---

    #[test]
    fn delimiter_basic_procedure() {
        let sql = "\
DELIMITER //
CREATE PROCEDURE foo()
BEGIN
  SELECT 1;
  SELECT 2;
END //
DELIMITER ;
SELECT 3;";
        assert_eq!(
            super::split_sql_statements(sql),
            vec!["CREATE PROCEDURE foo()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND", "SELECT 3",]
        );
    }

    #[test]
    fn delimiter_no_trailing_newline() {
        let sql = "DELIMITER //\nSELECT 1//";
        assert_eq!(super::split_sql_statements(sql), vec!["SELECT 1"]);
    }

    #[test]
    fn delimiter_no_space_before_delim() {
        let sql = "DELIMITER //\nCREATE PROCEDURE foo() BEGIN SELECT 1; END//\nDELIMITER ;";
        assert_eq!(super::split_sql_statements(sql), vec!["CREATE PROCEDURE foo() BEGIN SELECT 1; END"]);
    }

    #[test]
    fn delimiter_reset_without_whitespace() {
        let sql = "DELIMITER //\nCREATE PROCEDURE foo() BEGIN SELECT 1; END//\nDELIMITER;\nCALL foo();";
        assert_eq!(super::split_sql_statements(sql), vec!["CREATE PROCEDURE foo() BEGIN SELECT 1; END", "CALL foo()"]);
    }

    #[test]
    fn delimiter_case_insensitive() {
        let sql = "delimiter //\nSELECT 1//\ndelimiter ;\nSELECT 2;";
        assert_eq!(super::split_sql_statements(sql), vec!["SELECT 1", "SELECT 2"]);
    }

    #[test]
    fn delimiter_double_dollar() {
        let sql = "DELIMITER $$\nCREATE FUNCTION f() RETURNS INT BEGIN RETURN 1; END $$\nDELIMITER ;";
        assert_eq!(super::split_sql_statements(sql), vec!["CREATE FUNCTION f() RETURNS INT BEGIN RETURN 1; END"]);
    }

    #[test]
    fn delimiter_semicolons_preserved_inside_body() {
        let sql = "\
DELIMITER //
CREATE TRIGGER t BEFORE INSERT ON tbl FOR EACH ROW
BEGIN
  SET NEW.a = 1;
  SET NEW.b = 2;
END //
DELIMITER ;";
        let stmts = super::split_sql_statements(sql);
        assert_eq!(stmts.len(), 1);
        assert!(stmts[0].contains("SET NEW.a = 1;\n  SET NEW.b = 2;"));
    }

    #[test]
    fn delimiter_multiple_statements() {
        let sql = "\
DELIMITER //
CREATE PROCEDURE p1() BEGIN SELECT 1; END //
CREATE PROCEDURE p2() BEGIN SELECT 2; END //
DELIMITER ;";
        assert_eq!(
            super::split_sql_statements(sql),
            vec!["CREATE PROCEDURE p1() BEGIN SELECT 1; END", "CREATE PROCEDURE p2() BEGIN SELECT 2; END",]
        );
    }

    #[test]
    fn delimiter_after_comment_with_chinese() {
        let sql = "\
-- 判断字段是否存在
DELIMITER $$
DROP FUNCTION IF EXISTS isFieldExisting $$
CREATE FUNCTION isFieldExisting(s VARCHAR(100), t VARCHAR(100), f VARCHAR(100))
    RETURNS INT
    RETURN (SELECT COUNT(COLUMN_NAME)
            FROM INFORMATION_SCHEMA.columns
            WHERE TABLE_SCHEMA = s
              AND TABLE_NAME = t
              AND COLUMN_NAME = f)$$
DELIMITER ;";
        let stmts = super::split_sql_statements(sql);
        assert_eq!(stmts.len(), 2);
        assert!(stmts[0].starts_with("DROP FUNCTION"));
        assert!(stmts[1].starts_with("CREATE FUNCTION"));
    }

    #[test]
    fn delimiter_after_ascii_comment() {
        let sql = "\
-- check field existence
DELIMITER $$
SELECT 1 $$
DELIMITER ;";
        assert_eq!(super::split_sql_statements(sql), vec!["SELECT 1"]);
    }

    #[test]
    fn delimiter_after_statement() {
        let sql = "\
SELECT 1;
DELIMITER $$
SELECT 2 $$
DELIMITER ;";
        assert_eq!(super::split_sql_statements(sql), vec!["SELECT 1", "SELECT 2"]);
    }

    #[test]
    fn mysql_routine_without_delimiter_keeps_body_together() {
        let sql = "\
CREATE PROCEDURE p()
BEGIN
  SELECT 1;
  SELECT 2;
END;
SELECT 3;";
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Mysql),
            vec!["CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND", "SELECT 3"]
        );
    }

    #[test]
    fn mysql_routine_distinguishes_subtraction_from_dash_comments() {
        let prefix = "CREATE PROCEDURE p() BEGIN SELECT 1--";
        for db in [DatabaseType::Mysql, DatabaseType::Gbase] {
            for tail in ["1;", "'1';", " END;\n;", "\tBEGIN;\n;", "\u{1}END;\n;"] {
                let routine = format!("{prefix}{tail} END");
                let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(db));
                assert!(splitter.push_chunk(prefix).is_empty());
                assert!(splitter.push_chunk(tail).is_empty());
                assert!(!splitter.is_at_file_directive_boundary());
                assert_eq!(splitter.push_chunk(" END;\n"), vec![routine.as_str()], "{db:?}: {tail:?}");
                assert!(splitter.is_at_file_directive_boundary());

                let script = format!("{routine};\nSELECT 2;");
                let ranges = statement_ranges_for_database(&script, db);
                let texts: Vec<_> = ranges.iter().map(|range| range.text.as_str()).collect();
                assert_eq!(texts, vec![routine.as_str(), "SELECT 2"], "{db:?}: {tail:?}");
            }
        }
    }

    #[test]
    fn mysql_routine_without_delimiter_handles_nested_end_suffixes() {
        let sql = "\
CREATE PROCEDURE p()
BEGIN
  IF 1 = 1 THEN
    SELECT 'ok';
  END IF;
END;
SELECT 2;";
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Mysql),
            vec!["CREATE PROCEDURE p()\nBEGIN\n  IF 1 = 1 THEN\n    SELECT 'ok';\n  END IF;\nEND", "SELECT 2"]
        );
    }

    #[test]
    fn mysql_routine_without_delimiter_handles_loop_end_suffixes() {
        let sql = "\
CREATE PROCEDURE p_loop()
BEGIN
  WHILE 1 = 0 DO
    SELECT 'while; still body';
  END WHILE;
  REPEAT
    SELECT 'repeat; still body';
  UNTIL 1 = 1 END REPEAT;
END;
SELECT 2;";
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Mysql),
            vec![
                "CREATE PROCEDURE p_loop()\nBEGIN\n  WHILE 1 = 0 DO\n    SELECT 'while; still body';\n  END WHILE;\n  REPEAT\n    SELECT 'repeat; still body';\n  UNTIL 1 = 1 END REPEAT;\nEND",
                "SELECT 2",
            ]
        );
    }

    #[test]
    fn mysql_routine_without_delimiter_handles_case_endings() {
        let expression = "\
CREATE PROCEDURE p_case()
BEGIN
  INSERT INTO audit_log (status_text)
  SELECT CASE WHEN active = 1 THEN 'active' ELSE 'inactive' END;
  DELETE FROM stale_rows WHERE expires_at < NOW();
END;
SELECT 2;";
        assert_eq!(
            split_sql_statements_for_database(expression, DatabaseType::Mysql),
            vec![
                "CREATE PROCEDURE p_case()\nBEGIN\n  INSERT INTO audit_log (status_text)\n  SELECT CASE WHEN active = 1 THEN 'active' ELSE 'inactive' END;\n  DELETE FROM stale_rows WHERE expires_at < NOW();\nEND",
                "SELECT 2",
            ]
        );

        let statement = "\
CREATE PROCEDURE p_case_statement()
BEGIN
  CASE WHEN active = 1 THEN SELECT 1; ELSE SELECT 0; END CASE;
  DELETE FROM stale_rows WHERE expires_at < NOW();
END;
SELECT 2;";
        assert_eq!(
            split_sql_statements_for_database(statement, DatabaseType::Mysql),
            vec![
                "CREATE PROCEDURE p_case_statement()\nBEGIN\n  CASE WHEN active = 1 THEN SELECT 1; ELSE SELECT 0; END CASE;\n  DELETE FROM stale_rows WHERE expires_at < NOW();\nEND",
                "SELECT 2",
            ]
        );
    }

    #[test]
    fn mysql_routine_without_delimiter_closes_nested_case_begin_blocks_in_order() {
        let sql = "\
CREATE PROCEDURE p_nested_case()
BEGIN
  CASE WHEN active = 1 THEN BEGIN SELECT 1; END; ELSE SELECT 0; END CASE;
  DELETE FROM stale_rows WHERE expires_at < NOW();
END;
SELECT 2;";
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Mysql),
            vec![
                "CREATE PROCEDURE p_nested_case()\nBEGIN\n  CASE WHEN active = 1 THEN BEGIN SELECT 1; END; ELSE SELECT 0; END CASE;\n  DELETE FROM stale_rows WHERE expires_at < NOW();\nEND",
                "SELECT 2",
            ]
        );
    }

    #[test]
    fn mysql_regular_begin_transaction_still_splits_without_delimiter() {
        assert_eq!(
            split_sql_statements_for_database("BEGIN; INSERT INTO t VALUES (1); COMMIT;", DatabaseType::Mysql),
            vec!["BEGIN", "INSERT INTO t VALUES (1)", "COMMIT"]
        );
    }

    #[test]
    fn sql_dialect_profiles_map_database_types_to_parser_capabilities() {
        let default = SqlDialectProfile::default();
        assert!(default.supports_custom_delimiter_commands);
        assert_eq!(default.dollar_quotes, super::DollarQuotes::Ascii);
        assert!(!default.supports_hash_line_comments);
        assert!(default.supports_backslash_escaped_quotes);
        assert!(!default.supports_postgres_escape_strings);
        assert!(!default.supports_oracle_q_quotes);
        assert!(SqlDialectProfile::for_database_type(DatabaseType::Oracle).supports_oracle_q_quotes);
        assert!(SqlDialectProfile::for_database_type(DatabaseType::Dameng).supports_oracle_q_quotes);
        assert!(!default.supports_nested_block_comments);
        assert!(!default.supports_mysql_routine_blocks);
        assert!(!default.supports_oracle_plsql_blocks);
        assert!(!default.supports_oracle_style_routine_bodies);
        assert!(!default.supports_hana_script_blocks);
        assert!(!default.supports_firebird_routine_blocks);
        assert!(!default.supports_db2_routine_blocks);
        assert!(!default.supports_slash_line_block_delimiter);
        assert!(!default.supports_go_batch_separator);
        assert!(!default.keeps_sqlserver_module_batch_at_cursor);
        assert!(!default.preserves_tdsql_leading_directives);

        for db_type in [DatabaseType::Postgres, DatabaseType::OpenGauss] {
            let profile = SqlDialectProfile::for_database_type(db_type);
            assert_eq!(profile, SqlDialectProfile::postgres_family());
            assert!(!profile.supports_oracle_plsql_blocks);
            assert!(profile.supports_oracle_style_routine_bodies);
            assert!(profile.supports_postgres_escape_strings);
            assert!(profile.supports_nested_block_comments);
            assert!(!profile.supports_backslash_escaped_quotes);
            assert!(profile.supports_slash_line_block_delimiter);
        }

        let mysql = SqlDialectProfile::for_database_type(DatabaseType::Mysql);
        assert!(mysql.supports_hash_line_comments);
        assert!(mysql.supports_backslash_escaped_quotes);
        assert!(!mysql.supports_nested_block_comments);
        assert!(mysql.supports_mysql_routine_blocks);
        assert!(mysql.preserves_tdsql_leading_directives);
        assert!(SqlDialectProfile::for_database_type(DatabaseType::Doris).supports_hash_line_comments);
        assert!(!SqlDialectProfile::for_database_type(DatabaseType::Doris).preserves_tdsql_leading_directives);
        assert!(SqlDialectProfile::for_database_type(DatabaseType::StarRocks).supports_hash_line_comments);
        assert!(SqlDialectProfile::for_database_type(DatabaseType::ManticoreSearch).supports_hash_line_comments);
        assert!(SqlDialectProfile::for_database_type(DatabaseType::Goldendb).supports_hash_line_comments);
        assert!(SqlDialectProfile::for_database_type(DatabaseType::Gaussdb).supports_postgres_escape_strings);
        assert!(SqlDialectProfile::for_database_type(DatabaseType::SqlServer).supports_nested_block_comments);

        for db_type in [
            DatabaseType::Vastbase,
            DatabaseType::Kingbase,
            DatabaseType::Highgo,
            DatabaseType::Uxdb,
            DatabaseType::Kwdb,
        ] {
            let profile = SqlDialectProfile::for_database_type(db_type);
            assert!(!profile.supports_backslash_escaped_quotes);
            assert!(profile.supports_postgres_escape_strings);
        }

        let duckdb = SqlDialectProfile::for_database_type(DatabaseType::DuckDb);
        assert!(!duckdb.supports_backslash_escaped_quotes);
        assert!(duckdb.supports_postgres_escape_strings);
        assert!(SqlDialectProfile::for_database_type(DatabaseType::ClickHouse).supports_backslash_escaped_quotes);

        for db_type in [
            DatabaseType::Oracle,
            DatabaseType::Dameng,
            DatabaseType::Yashandb,
            DatabaseType::Oscar,
            DatabaseType::OceanbaseOracle,
        ] {
            let profile = SqlDialectProfile::for_database_type(db_type);
            assert!(profile.supports_oracle_q_quotes);
            assert!(!profile.supports_backslash_escaped_quotes);
            assert!(profile.supports_oracle_plsql_blocks);
            assert!(profile.supports_slash_line_block_delimiter);
            assert!(!profile.supports_postgres_dollar_quoted_routines);
        }

        let gaussdb = SqlDialectProfile::for_database_type(DatabaseType::Gaussdb);
        assert_eq!(gaussdb, SqlDialectProfile::gaussdb());
        assert!(gaussdb.supports_oracle_plsql_blocks);
        assert!(gaussdb.supports_slash_line_block_delimiter);
        assert!(gaussdb.supports_postgres_dollar_quoted_routines);

        let sql_server = SqlDialectProfile::for_database_type(DatabaseType::SqlServer);
        assert_eq!(sql_server, SqlDialectProfile::sql_server());
        assert!(sql_server.supports_go_batch_separator);
        assert!(sql_server.keeps_sqlserver_module_batch_at_cursor);

        let sap_hana = SqlDialectProfile::for_database_type(DatabaseType::SapHana);
        assert_eq!(sap_hana, SqlDialectProfile::sap_hana());
        assert!(sap_hana.supports_hana_script_blocks);

        let firebird = SqlDialectProfile::for_database_type(DatabaseType::Firebird);
        assert_eq!(firebird, SqlDialectProfile::firebird());
        assert!(firebird.supports_firebird_routine_blocks);
        assert!(!firebird.supports_backslash_escaped_quotes);

        let db2 = SqlDialectProfile::for_database_type(DatabaseType::Db2);
        assert_eq!(
            db2,
            SqlDialectProfile {
                supports_nested_block_comments: true,
                supports_db2_routine_blocks: true,
                ..SqlDialectProfile::default()
            }
        );
        assert!(db2.supports_db2_routine_blocks);
        assert!(db2.supports_nested_block_comments);
        assert!(!SqlDialectProfile::for_database_type(DatabaseType::Postgres).supports_db2_routine_blocks);

        for db_type in [DatabaseType::Jdbc, DatabaseType::Hive] {
            let profile = SqlDialectProfile::for_database_type(db_type);
            assert!(profile.supports_oracle_style_routine_bodies);
            assert!(!profile.supports_oracle_plsql_blocks);
            assert!(!profile.supports_mysql_routine_blocks);
            assert!(!profile.supports_slash_line_block_delimiter);
            assert!(profile.supports_backslash_escaped_quotes);
        }
    }

    #[test]
    fn sap_hana_split_keeps_do_block_together() {
        let sql = "\
DO
BEGIN
  SELECT 1 AS \"Result\" FROM DUMMY;
END;
SELECT 2 FROM DUMMY;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SapHana),
            vec!["DO\nBEGIN\n  SELECT 1 AS \"Result\" FROM DUMMY;\nEND;", "SELECT 2 FROM DUMMY"]
        );
    }

    #[test]
    fn sap_hana_split_keeps_alter_procedure_body_together() {
        let sql = "ALTER PROCEDURE PUBLIC.P\nLANGUAGE SQLSCRIPT\nSQL SECURITY INVOKER\nAS\nBEGIN\n  DECLARE v INT;\n  SELECT 1 INTO v FROM DUMMY;\nEND;\nSELECT 2 FROM DUMMY;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SapHana),
            vec![
                "ALTER PROCEDURE PUBLIC.P\nLANGUAGE SQLSCRIPT\nSQL SECURITY INVOKER\nAS\nBEGIN\n  DECLARE v INT;\n  SELECT 1 INTO v FROM DUMMY;\nEND;",
                "SELECT 2 FROM DUMMY"
            ]
        );
    }

    #[test]
    fn sap_hana_split_keeps_nested_case_group_by_inside_procedure_together() {
        let sql = "ALTER PROCEDURE PUBLIC.P\nLANGUAGE SQLSCRIPT\nSQL SECURITY INVOKER\nAS\nBEGIN\n  T = SELECT 1 FROM DUMMY\n  GROUP BY\n    CASE WHEN KHLX='老客' THEN CASE WHEN SCYEAR='0000' THEN NULL ELSE SCYEAR END ELSE LEFT(CASE WHEN SCDAT_OLD='00000000' THEN NULL ELSE SCDAT_OLD END,4) END,\n    CASE WHEN KHLX='老客' THEN CASE WHEN SCDAT='00000000' THEN NULL ELSE SCDAT END ELSE (CASE WHEN SCDAT_OLD='00000000' THEN NULL ELSE SCDAT_OLD END)END;\nEND;\nSELECT 2 FROM DUMMY;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SapHana),
            vec![sql[..sql.rfind("\nSELECT 2").unwrap()].to_string(), "SELECT 2 FROM DUMMY".to_string()]
        );
    }

    #[test]
    fn sap_hana_split_handles_single_line_and_lowercase_end() {
        for sql in [
            "DO BEGIN T = SELECT CASE WHEN 1 = 1 THEN 1 ELSE 0 END FROM DUMMY; END;",
            "do begin t = select 1 from dummy; end;",
        ] {
            assert_eq!(split_sql_statements_for_database(sql, DatabaseType::SapHana), vec![sql.to_string()]);
        }
    }

    #[test]
    fn sap_hana_plain_alter_procedure_still_flushes_at_semicolon() {
        assert_eq!(
            split_sql_statements_for_database(
                "ALTER PROCEDURE PUBLIC.P RECOMPILE; SELECT 1 FROM DUMMY;",
                DatabaseType::SapHana
            ),
            vec!["ALTER PROCEDURE PUBLIC.P RECOMPILE", "SELECT 1 FROM DUMMY"]
        );
    }

    #[test]
    fn sap_hana_cursor_statement_keeps_nested_do_block_together() {
        let sql = "\
DO
BEGIN
  IF 1 = 1 THEN
    SELECT CASE WHEN 1 = 1 THEN 1 ELSE 0 END AS \"Result\" FROM DUMMY;
  END IF;
END;
SELECT 2 FROM DUMMY;";
        let cursor = sql.find("Result").unwrap();

        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::SapHana),
            "DO\nBEGIN\n  IF 1 = 1 THEN\n    SELECT CASE WHEN 1 = 1 THEN 1 ELSE 0 END AS \"Result\" FROM DUMMY;\n  END IF;\nEND;"
        );
    }

    #[test]
    fn firebird_split_keeps_trigger_block_together() {
        let sql = "\
CREATE OR ALTER TRIGGER \"WL_FYD_TP_AU\" FOR \"WL_FYD\" ACTIVE
AFTER UPDATE
as
begin
  /* Trigger text */
  IF ( COALESCE(NEW.QSTPS,0) <> COALESCE(OLD.QSTPS,0) ) THEN
  BEGIN
    UPDATE WL_FYD SET ZT='完成' WHERE ID= NEW.ID;
  END
end;
SELECT 2 FROM RDB$DATABASE;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Firebird),
            vec![
                "CREATE OR ALTER TRIGGER \"WL_FYD_TP_AU\" FOR \"WL_FYD\" ACTIVE\nAFTER UPDATE\nas\nbegin\n  /* Trigger text */\n  IF ( COALESCE(NEW.QSTPS,0) <> COALESCE(OLD.QSTPS,0) ) THEN\n  BEGIN\n    UPDATE WL_FYD SET ZT='完成' WHERE ID= NEW.ID;\n  END\nend;",
                "SELECT 2 FROM RDB$DATABASE"
            ]
        );
    }

    #[test]
    fn sqlite_split_keeps_trigger_block_together() {
        let trigger = "CREATE TRIGGER orders_audit AFTER INSERT ON orders\nBEGIN\n  INSERT INTO audit VALUES (NEW.id, CASE WHEN NEW.total > 100 THEN 'big' ELSE 'small' END);\n  UPDATE stats SET n = n + 1;\nEND;";
        let sql = format!("CREATE TABLE orders(id INTEGER PRIMARY KEY, total REAL);\n{trigger}\nINSERT INTO orders(total) VALUES (9.5);");

        assert_eq!(
            split_sql_statements_for_database(&sql, DatabaseType::Sqlite),
            vec![
                "CREATE TABLE orders(id INTEGER PRIMARY KEY, total REAL)",
                trigger,
                "INSERT INTO orders(total) VALUES (9.5)"
            ]
        );
        let cursor = sql.find("UPDATE stats").unwrap();
        assert_eq!(find_statement_at_cursor_for_database(&sql, cursor, DatabaseType::Sqlite), trigger);
    }

    #[test]
    fn sqlite_trigger_when_case_is_followed_by_the_body_and_a_separate_statement() {
        let trigger = "CREATE TRIGGER t AFTER INSERT ON a WHEN CASE WHEN NEW.x > 0 THEN 1 ELSE 0 END BEGIN\n  INSERT INTO b VALUES (CASE WHEN NEW.x = 1 THEN 0 ELSE NEW.x END);\n  UPDATE c SET n = n + 1; /* body */ END;";
        let sql = format!("{trigger} SELECT 1;");
        for db in [DatabaseType::Sqlite, DatabaseType::Rqlite, DatabaseType::Turso, DatabaseType::CloudflareD1] {
            assert_eq!(split_sql_statements_for_database(&sql, db), vec![trigger, "SELECT 1"]);
            assert_eq!(find_statement_at_cursor_for_database(&sql, sql.find("UPDATE c").unwrap(), db), trigger);
        }
    }

    #[test]
    fn sqlite_split_keeps_trigger_with_quoted_begin_end_identifiers_together() {
        for name in ["[END]", "`END`", "\"END\"", "[BEGIN]", "`BEGIN`"] {
            let trigger =
                format!("CREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO {name} VALUES (1); DELETE FROM b; END;");
            let sql = format!("{trigger} SELECT 1;");
            assert_eq!(
                split_sql_statements_for_database(&sql, DatabaseType::Sqlite),
                vec![trigger.as_str(), "SELECT 1"],
                "{name}"
            );
        }
    }

    #[test]
    fn sqlite_split_keeps_temp_trigger_block_together() {
        let sql = "CREATE TEMP TRIGGER t AFTER DELETE ON a BEGIN DELETE FROM b; DELETE FROM c; END; SELECT 1;";
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Sqlite),
            vec!["CREATE TEMP TRIGGER t AFTER DELETE ON a BEGIN DELETE FROM b; DELETE FROM c; END;", "SELECT 1"]
        );
    }

    #[test]
    fn sqlite_backslash_is_a_literal_character_in_strings() {
        let cases: &[(&str, &[&str])] = &[
            (
                "SELECT replace(path, '\\', '/') FROM files; DELETE FROM files WHERE path = 'tmp';",
                &["SELECT replace(path, '\\', '/') FROM files", "DELETE FROM files WHERE path = 'tmp'"],
            ),
            ("SELECT '\\'; SELECT 2;", &["SELECT '\\'", "SELECT 2"]),
            ("SELECT 'C:\\dir\\'; SELECT 2;", &["SELECT 'C:\\dir\\'", "SELECT 2"]),
            (
                "SELECT * FROM t WHERE name LIKE 'A\\_%' ESCAPE '\\'; SELECT 1;",
                &["SELECT * FROM t WHERE name LIKE 'A\\_%' ESCAPE '\\'", "SELECT 1"],
            ),
            ("SELECT 'a\\\\'; SELECT 2;", &["SELECT 'a\\\\'", "SELECT 2"]),
            ("SELECT 'it''s'; SELECT 2;", &["SELECT 'it''s'", "SELECT 2"]),
            ("SELECT \"a\\\"; SELECT 2;", &["SELECT \"a\\\"", "SELECT 2"]),
        ];
        for db in [DatabaseType::Sqlite, DatabaseType::Rqlite, DatabaseType::Turso, DatabaseType::CloudflareD1] {
            for (sql, expected) in cases {
                assert_eq!(split_sql_statements_for_database(sql, db), *expected, "{db:?}: {sql}");
            }
            let sql = "SELECT '\\'; DELETE FROM files;";
            assert_eq!(
                find_statement_at_cursor_for_database(sql, sql.find("DELETE").unwrap(), db),
                "DELETE FROM files"
            );
        }

        let mysql = "SELECT 'it\\'s; ok'; SELECT 2;";
        assert_eq!(
            split_sql_statements_for_database(mysql, DatabaseType::Mysql),
            vec!["SELECT 'it\\'s; ok'", "SELECT 2"]
        );
    }

    #[test]
    fn firebird_split_keeps_procedure_with_declarations_together() {
        let sql = "\
CREATE OR ALTER PROCEDURE SP_GET_USER (USER_ID INT)
RETURNS (USERNAME VARCHAR(50), TOTAL_AMOUNT NUMERIC(18, 2))
AS
DECLARE VARIABLE V_TEMP NUMERIC(18, 2);
DECLARE VARIABLE V_STATUS INT;
BEGIN
  SELECT FIRST 1 NAME FROM USERS WHERE ID = :USER_ID INTO :USERNAME;
  V_TEMP = 100.50;
  TOTAL_AMOUNT = :V_TEMP;
  SUSPEND;
END;
SELECT 1 FROM RDB$DATABASE;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Firebird),
            vec![
                "CREATE OR ALTER PROCEDURE SP_GET_USER (USER_ID INT)\nRETURNS (USERNAME VARCHAR(50), TOTAL_AMOUNT NUMERIC(18, 2))\nAS\nDECLARE VARIABLE V_TEMP NUMERIC(18, 2);\nDECLARE VARIABLE V_STATUS INT;\nBEGIN\n  SELECT FIRST 1 NAME FROM USERS WHERE ID = :USER_ID INTO :USERNAME;\n  V_TEMP = 100.50;\n  TOTAL_AMOUNT = :V_TEMP;\n  SUSPEND;\nEND;",
                "SELECT 1 FROM RDB$DATABASE"
            ]
        );
    }

    #[test]
    fn firebird_split_keeps_if_for_while_bodies_together() {
        let procedure = "CREATE OR ALTER PROCEDURE SP_FLAGS\nRETURNS (N INT)\nAS\nDECLARE VARIABLE I INT = 0;\nBEGIN\n  IF (I = 0) THEN\n  BEGIN\n    N = 1;\n  END\n  ELSE\n    N = 2;\n  FOR SELECT ID FROM USERS INTO :N DO\n  BEGIN\n    SUSPEND;\n  END\n  WHILE (I < 3) DO\n  BEGIN\n    I = I + 1;\n  END\nEND;";
        let sql = format!("{procedure}\nSELECT 1 FROM RDB$DATABASE;");

        assert_eq!(
            split_sql_statements_for_database(&sql, DatabaseType::Firebird),
            vec![procedure, "SELECT 1 FROM RDB$DATABASE"]
        );
    }

    #[test]
    fn firebird_split_keeps_execute_block_together() {
        let sql = "\
EXECUTE BLOCK
RETURNS (OUT_ID INT)
AS
DECLARE VARIABLE I INT;
BEGIN
  I = 0;
  WHILE (I < 10) DO
  BEGIN
    I = I + 1;
  END
  OUT_ID = I;
  SUSPEND;
END;
SELECT 1 FROM RDB$DATABASE;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Firebird),
            vec![
                "EXECUTE BLOCK\nRETURNS (OUT_ID INT)\nAS\nDECLARE VARIABLE I INT;\nBEGIN\n  I = 0;\n  WHILE (I < 10) DO\n  BEGIN\n    I = I + 1;\n  END\n  OUT_ID = I;\n  SUSPEND;\nEND;",
                "SELECT 1 FROM RDB$DATABASE"
            ]
        );
    }

    #[test]
    fn firebird_split_keeps_routine_with_case_expression_together() {
        let sql = "\
CREATE PROCEDURE P_CASE
AS
BEGIN
  UPDATE T SET FLAG = CASE WHEN X > 0 THEN 1 ELSE 0 END;
END;
SELECT 1 FROM RDB$DATABASE;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Firebird),
            vec![
                "CREATE PROCEDURE P_CASE\nAS\nBEGIN\n  UPDATE T SET FLAG = CASE WHEN X > 0 THEN 1 ELSE 0 END;\nEND;",
                "SELECT 1 FROM RDB$DATABASE"
            ]
        );
    }

    #[test]
    fn firebird_plain_alter_trigger_still_flushes_at_semicolon() {
        assert_eq!(
            split_sql_statements_for_database(
                "ALTER TRIGGER TR_USERS INACTIVE; SELECT 1 FROM RDB$DATABASE;",
                DatabaseType::Firebird
            ),
            vec!["ALTER TRIGGER TR_USERS INACTIVE", "SELECT 1 FROM RDB$DATABASE"]
        );
    }

    #[test]
    fn firebird_cursor_statement_returns_whole_trigger() {
        let sql = "\
CREATE OR ALTER TRIGGER \"WL_FYD_TP_AU\" FOR \"WL_FYD\" ACTIVE
AFTER UPDATE
as
begin
  /* Trigger text */
  IF ( COALESCE(NEW.QSTPS,0) <> COALESCE(OLD.QSTPS,0) ) THEN
  BEGIN
    UPDATE WL_FYD SET ZT='完成' WHERE ID= NEW.ID;
  END
end;
SELECT 2 FROM RDB$DATABASE;";
        let cursor = sql.find("UPDATE WL_FYD").unwrap();

        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Firebird),
            "CREATE OR ALTER TRIGGER \"WL_FYD_TP_AU\" FOR \"WL_FYD\" ACTIVE\nAFTER UPDATE\nas\nbegin\n  /* Trigger text */\n  IF ( COALESCE(NEW.QSTPS,0) <> COALESCE(OLD.QSTPS,0) ) THEN\n  BEGIN\n    UPDATE WL_FYD SET ZT='完成' WHERE ID= NEW.ID;\n  END\nend;"
        );
    }

    /// The offset-keeping splitter (`statement_ranges_for_database`) and the streaming
    /// executor splitter must agree on the DB2 routine fragments they emit.
    fn db2_statement_range_texts(sql: &str) -> Vec<String> {
        statement_ranges_for_database(sql, DatabaseType::Db2).into_iter().map(|range| range.text).collect()
    }

    #[test]
    fn db2_split_keeps_procedure_with_internal_declares_together() {
        let procedure = "CREATE OR REPLACE PROCEDURE NRCBREPORT.P_XRXC (\n\tIN IN_DATE VARCHAR(20),\n\tOUT OUT_SQLCODE INTEGER,\n\tOUT OUT_MSG VARCHAR(255)\n)\n\tSPECIFIC XRXC\n\tLANGUAGE SQL\nBEGIN\n\tDECLARE ACCOUNTING_DATE DATE;\n\tDECLARE V_IDS BIGINT DEFAULT 1;\n\n\tSET ACCOUNTING_DATE = DATE(TO_DATE(IN_DATE,'yyyy-MM-dd'));\n\n\tDECLARE GLOBAL TEMPORARY TABLE SESSION.TEMP_X (\n\tCUSTNO INTEGER,\n\tLAST_FUNDVOL DECIMAL(16,2)\n\t) ON COMMIT PRESERVE ROWS;\n\n\tINSERT INTO SESSION.TEMP_X\n\tSELECT CUSTNO, LAST_FUNDVOL FROM FDS.FWS_BAL_FUND WHERE EFF_DT <= ACCOUNTING_DATE;\nEND;";
        let sql = format!("{procedure}\nSELECT 1 FROM SYSIBM.SYSDUMMY1;");

        assert_eq!(
            split_sql_statements_for_database(&sql, DatabaseType::Db2),
            vec![procedure.to_string(), "SELECT 1 FROM SYSIBM.SYSDUMMY1".to_string()]
        );
        assert_eq!(
            db2_statement_range_texts(&sql),
            vec![procedure.to_string(), "SELECT 1 FROM SYSIBM.SYSDUMMY1".to_string()]
        );
    }

    #[test]
    fn db2_split_keeps_routine_with_labeled_loops_and_case_together() {
        let procedure = "CREATE PROCEDURE P_BALANCE ()\n\tDYNAMIC RESULT SETS 0\n\tMODIFIES SQL DATA\n\tLANGUAGE SQL\nBEGIN\n\tDECLARE V_IDS BIGINT DEFAULT 1;\n\tDECLARE V_TOTAL BIGINT DEFAULT 0;\n\tDECLARE V_VOL DECIMAL(16,2) DEFAULT 0;\n\tLOOP_DX_1:\n\tLOOP\n\t\tIF (V_IDS <= V_TOTAL) THEN\n\t\t\tSET V_VOL = (SELECT CASE WHEN V_IDS > 1 THEN LAST_FUNDVOL ELSE 0 END FROM SESSION.TEMP_BAL WHERE IDS = V_IDS);\n\t\t\tLOOP_DX_2:\n\t\t\tLOOP\n\t\t\t\tINSERT INTO SESSION.LICAI_MX SELECT * FROM SESSION.TEMP_BAL WHERE IDS = V_IDS;\n\t\t\t\tSET V_IDS = V_IDS + 1;\n\t\t\tEND LOOP LOOP_DX_2;\n\t\tELSE\n\t\t\tLEAVE LOOP_DX_1;\n\t\tEND IF;\n\tEND LOOP LOOP_DX_1;\n\tGOTO ERROR_RETURN;\n\tERROR_RETURN:\n\tROLLBACK;\nEND;";
        let sql = format!("{procedure}\nSELECT 1 FROM SYSIBM.SYSDUMMY1;");

        assert_eq!(
            split_sql_statements_for_database(&sql, DatabaseType::Db2),
            vec![procedure.to_string(), "SELECT 1 FROM SYSIBM.SYSDUMMY1".to_string()]
        );
        assert_eq!(
            db2_statement_range_texts(&sql),
            vec![procedure.to_string(), "SELECT 1 FROM SYSIBM.SYSDUMMY1".to_string()]
        );
    }

    #[test]
    fn db2_split_keeps_routine_closed_by_bare_end_without_semicolon() {
        let procedure = "CREATE PROCEDURE P_NO_TRAILING ()\n\tLANGUAGE SQL\nBEGIN\n\tDELETE FROM NRCBREPORT.T_TARGET WHERE DATE_ID = '2026-01-01';\n\tINSERT INTO NRCBREPORT.T_TARGET SELECT * FROM NRCBREPORT.T_SOURCE;\nEND";
        let sql = format!("{procedure}\n\n-- trailing script comment");

        assert_eq!(split_sql_statements_for_database(&sql, DatabaseType::Db2), vec![sql.clone()]);
        assert_eq!(db2_statement_range_texts(&sql), vec![sql.clone()]);
    }

    #[test]
    fn db2_split_ends_routine_at_closing_end_semicolon_and_splits_following() {
        let routine = "CREATE PROCEDURE P_TWO ()\n\tLANGUAGE SQL\nBEGIN\n\tINSERT INTO T_A VALUES (1);\nEND;";
        let sql = format!("{routine}\nSELECT 1 FROM SYSIBM.SYSDUMMY1;\nSELECT 2 FROM SYSIBM.SYSDUMMY1;");

        assert_eq!(
            split_sql_statements_for_database(&sql, DatabaseType::Db2),
            vec![
                routine.to_string(),
                "SELECT 1 FROM SYSIBM.SYSDUMMY1".to_string(),
                "SELECT 2 FROM SYSIBM.SYSDUMMY1".to_string()
            ]
        );
        assert_eq!(
            db2_statement_range_texts(&sql),
            vec![
                routine.to_string(),
                "SELECT 1 FROM SYSIBM.SYSDUMMY1".to_string(),
                "SELECT 2 FROM SYSIBM.SYSDUMMY1".to_string()
            ]
        );
    }

    #[test]
    fn db2_split_still_splits_scalar_function_without_body_block() {
        let sql = "CREATE FUNCTION F_ANSWER() RETURNS INTEGER RETURN 42; SELECT 1 FROM SYSIBM.SYSDUMMY1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Db2),
            vec![
                "CREATE FUNCTION F_ANSWER() RETURNS INTEGER RETURN 42".to_string(),
                "SELECT 1 FROM SYSIBM.SYSDUMMY1".to_string()
            ]
        );
        assert_eq!(
            db2_statement_range_texts(sql),
            vec![
                "CREATE FUNCTION F_ANSWER() RETURNS INTEGER RETURN 42".to_string(),
                "SELECT 1 FROM SYSIBM.SYSDUMMY1".to_string()
            ]
        );
    }

    #[test]
    fn db2_split_leaves_non_routine_statements_and_other_dialects_unaffected() {
        let sql = "ALTER TABLE T ADD COLUMN C INT; SELECT 1 FROM SYSIBM.SYSDUMMY1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Db2),
            vec!["ALTER TABLE T ADD COLUMN C INT".to_string(), "SELECT 1 FROM SYSIBM.SYSDUMMY1".to_string()]
        );

        let procedure = "CREATE PROCEDURE P_BAD ()\n\tLANGUAGE SQL\nBEGIN\n\tINSERT INTO T_A VALUES (1);\nEND;\nSELECT 1 FROM SYSIBM.SYSDUMMY1;";
        assert!(
            split_sql_statements_for_database(procedure, DatabaseType::Postgres).len() > 1,
            "DB2 routine-block handling must stay DB2-only"
        );
    }

    #[test]
    fn db2_split_keeps_large_routine_together_and_resets_for_following_statements() {
        let inner: Vec<String> =
            (0..2000).map(|index| format!("\tSET counter_{} = counter_{} + 1;", index + 1, index + 1)).collect();
        let first_routine = format!(
            "CREATE PROCEDURE P_LARGE ()\n\tLANGUAGE SQL\nBEGIN\n\tDECLARE counter_1 INTEGER DEFAULT 0;\n\tLOOP_OUTER:\n\tLOOP\n\t\tWHILE counter_1 < 10 DO\n\t\t\tCASE\n\t\t\t\tWHEN counter_1 > 5 THEN\n\t\t\t\t\tSET marker_1 = marker_1 + 1;\n\t\t\t\tELSE\n\t\t\t\t\tSET marker_2 = marker_2 + 1;\n\t\t\tEND CASE;\n\t\tEND WHILE;\n\tEND LOOP LOOP_OUTER;\n{}\nEND;",
            inner.join("\n")
        );
        let second_routine =
            "CREATE PROCEDURE P_LARGE_2 ()\n\tLANGUAGE SQL\nBEGIN\n\tSET done_1 = 1;\nEND;".to_string();
        let trailing = [
            "SELECT 1 FROM SYSIBM.SYSDUMMY1;",
            "SELECT 2 FROM SYSIBM.SYSDUMMY1;",
            "UPDATE T SET C = 1;",
            "DELETE FROM T WHERE ID = 2;",
            "INSERT INTO T VALUES (3);",
            "CALL P_OTHER();",
        ];
        let mut parts = vec![first_routine.clone()];
        parts.extend(trailing.iter().map(|statement| statement.to_string()));
        parts.push(second_routine.clone());
        let sql = parts.join("\n");

        let mut expected = vec![first_routine];
        expected.extend(trailing.iter().map(|statement| statement[..statement.len() - 1].to_string()));
        expected.push(second_routine);

        assert_eq!(split_sql_statements_for_database(&sql, DatabaseType::Db2), expected);
        assert_eq!(db2_statement_range_texts(&sql), expected);
    }

    #[test]
    fn oracle_split_keeps_anonymous_block_with_local_routines_together() {
        let cases = [
            "DECLARE\nPROCEDURE local_proc IS\nBEGIN\n  NULL;\nEND;\n\nBEGIN\nlocal_proc;\nEND;",
            "DECLARE\n  v NUMBER;\n  PROCEDURE p1 IS BEGIN NULL; END;\n  FUNCTION f1 RETURN NUMBER IS BEGIN RETURN 1; END f1;\nBEGIN\n  p1;\n  v := f1;\nEND;",
            "DECLARE\n  PROCEDURE fwd(x NUMBER);\n  PROCEDURE fwd(x NUMBER) IS BEGIN NULL; END;\nBEGIN\n  fwd(1);\nEND;",
            "DECLARE\n  PROCEDURE outer_p IS\n    PROCEDURE inner_p IS BEGIN NULL; END;\n  BEGIN\n    inner_p;\n  END;\nBEGIN\n  outer_p;\nEND;",
        ];
        for sql in cases {
            assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Oracle), vec![sql.to_string()], "{sql}");
        }
        let block = cases[0];
        let sql = format!("{block}\nSELECT 1 FROM dual;");
        assert_eq!(
            split_sql_statements_for_database(&sql, DatabaseType::Oracle),
            vec![block.to_string(), "SELECT 1 FROM dual".to_string()]
        );
    }

    // A stored routine declares its local subprograms right after its own IS/AS, with
    // no DECLARE keyword, so their END must not finish the routine.
    #[test]
    fn oracle_split_keeps_stored_routines_with_local_subprograms_together() {
        let cases = [
            "CREATE OR REPLACE EDITIONABLE PROCEDURE \"A\".\"P\" AS\n  PROCEDURE inner_p IS BEGIN NULL; END;\nBEGIN\n  inner_p;\nEND;",
            "CREATE PROCEDURE p(x NUMBER) IS\n  v NUMBER;\n  PROCEDURE inner_p IS\n  BEGIN\n    NULL;\n  END inner_p;\nBEGIN\n  inner_p;\nEND p;",
            "CREATE OR REPLACE FUNCTION f RETURN NUMBER AS\n  FUNCTION g RETURN NUMBER IS BEGIN RETURN 1; END g;\nBEGIN\n  RETURN g;\nEND;",
            "CREATE OR REPLACE PROCEDURE p AS\n  PROCEDURE fwd(x NUMBER);\n  PROCEDURE fwd(x NUMBER) IS BEGIN NULL; END;\nBEGIN\n  fwd(1);\nEND;",
            "CREATE OR REPLACE PROCEDURE p AS\n  CURSOR c IS SELECT 1 FROM dual;\nBEGIN\n  NULL;\nEND;",
        ];
        for routine in cases {
            for database in [DatabaseType::Oracle, DatabaseType::Dameng, DatabaseType::Xugu] {
                assert_eq!(
                    split_sql_statements_for_database(&format!("{routine}\nSELECT 1 FROM dual;"), database),
                    vec![routine.to_string(), "SELECT 1 FROM dual".to_string()],
                    "{database:?}: {routine}"
                );
            }
        }
    }

    #[test]
    fn oracle_split_ends_call_trigger_before_following_ddl() {
        let trigger = "CREATE OR REPLACE TRIGGER \"S\".\"TR\" BEFORE INSERT ON \"S\".\"T\" FOR EACH ROW CALL \"S\".\"P\"(:NEW.ID, 'a;b');";
        for database in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle] {
            for separator in ["\n", "\n/\n"] {
                let sql = format!("{trigger}{separator}ALTER TRIGGER \"S\".\"TR\" DISABLE; COMMENT ON TABLE \"S\".\"T\" IS 'unchanged';");
                assert_eq!(
                    split_sql_statements_for_database(&sql, database),
                    vec![
                        trigger.to_string(),
                        "ALTER TRIGGER \"S\".\"TR\" DISABLE".to_string(),
                        "COMMENT ON TABLE \"S\".\"T\" IS 'unchanged'".to_string()
                    ]
                );
            }
        }
    }

    #[test]
    fn oracle_split_keeps_compound_trigger_together() {
        let trigger = "\
CREATE OR REPLACE EDITIONABLE TRIGGER \"A\".\"T\" FOR INSERT OR UPDATE ON \"A\".\"X\" COMPOUND TRIGGER
  total NUMBER := 0;
  BEFORE EACH ROW IS
  BEGIN
    IF :NEW.ID IS NULL THEN total := total + 1; END IF;
  END BEFORE EACH ROW;
  AFTER STATEMENT IS
  BEGIN
    NULL;
  END AFTER STATEMENT;
END \"T\";";
        assert_eq!(
            split_sql_statements_for_database(
                &format!("{trigger}\nALTER TRIGGER \"A\".\"T\" ENABLE;"),
                DatabaseType::Oracle
            ),
            vec![trigger.to_string(), "ALTER TRIGGER \"A\".\"T\" ENABLE".to_string()]
        );
        // A simple trigger still ends at its own END.
        let simple = "CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN NULL; END;";
        assert_eq!(
            split_sql_statements_for_database(&format!("{simple}\nSELECT 1 FROM dual;"), DatabaseType::Oracle),
            vec![simple.to_string(), "SELECT 1 FROM dual".to_string()]
        );
    }

    #[test]
    fn oracle_split_keeps_compound_trigger_sections_in_one_execution_unit() {
        let trigger = "CREATE OR REPLACE TRIGGER \"S\".\"tr\" FOR INSERT ON \"S\".\"t\" COMPOUND TRIGGER\nBEFORE STATEMENT IS BEGIN NULL; END BEFORE STATEMENT;\nAFTER EACH ROW IS BEGIN :NEW.x := q'[a;b]'; END AFTER EACH ROW;\nEND tr;";
        let state = "ALTER TRIGGER \"S\".\"tr\" DISABLE";
        for database in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle] {
            assert_eq!(split_sql_statements_for_database(trigger, database), vec![trigger.to_string()]);
            assert_eq!(
                split_sql_statements_for_database(
                    &format!("{trigger}\n/\n{state};\nCREATE TABLE t2 (id NUMBER);"),
                    database
                ),
                vec![trigger.to_string(), state.to_string(), "CREATE TABLE t2 (id NUMBER)".to_string()]
            );
            let execution_units = [trigger.to_string(), format!("{state};")];
            let split_units: Vec<_> =
                execution_units.iter().flat_map(|unit| split_sql_statements_for_database(unit, database)).collect();
            assert_eq!(split_units, vec![trigger.to_string(), state.to_string()]);
        }
    }

    #[test]
    fn oracle_like_split_keeps_anonymous_plsql_block_together() {
        let sql = "\
DECLARE
V_EXISTS_FLAG NUMBER;
BEGIN
SELECT COUNT(1)
INTO V_EXISTS_FLAG
FROM SCHEMA_NAME.TABLE_NAME
WHERE UNIQUE_KEY_COLUMN = 'BUSINESS_UNIQUE_VALUE';
IF V_EXISTS_FLAG = 0 THEN
INSERT INTO SCHEMA_NAME.TABLE_NAME (UNIQUE_KEY_COLUMN, COLUMN_NAME_1)
VALUES ('BUSINESS_UNIQUE_VALUE', 'BUSINESS_VALUE_1');
END IF;
END;";

        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Oracle), vec![sql.to_string()]);
        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Dameng), vec![sql.to_string()]);
        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Gaussdb), vec![sql.to_string()]);
        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Xugu), vec![sql.to_string()]);
    }

    #[test]
    fn oracle_like_split_keeps_quoted_identifier_block_together_per_issue_10434() {
        // `BEGIN "SCHEMA"."PROCEDURE"(); END;` is what the DM (Dameng) routine dialog
        // generates. The double-quoted name used to be dropped from the token stream, so the
        // block tokenized exactly like a transaction `BEGIN;` and was cut at its inner
        // semicolon — the server then rejected the fragment with 42000 + vendorCode -2007
        // ("第 2 行, 第 32 列[]附近出现错误: 语法分析出错").
        let sql = "BEGIN\n  \"DLJPLAT\".\"用户表脱敏\"();\nEND;";
        for db_type in [DatabaseType::Dameng, DatabaseType::Oracle, DatabaseType::Xugu, DatabaseType::Gaussdb] {
            assert_eq!(split_sql_statements_for_database(sql, db_type), vec![sql.to_string()], "{db_type:?}");
        }

        // A quoted identifier that spells a block keyword is a name, not a block boundary.
        let keyword_named = "BEGIN\n  INSERT INTO \"END\" VALUES (1);\nEND;";
        assert_eq!(
            split_sql_statements_for_database(keyword_named, DatabaseType::Dameng),
            vec![keyword_named.to_string()]
        );

        // `BEGIN;` stays a transaction statement and still splits at its own terminator.
        assert_eq!(
            split_sql_statements_for_database("BEGIN; INSERT INTO t VALUES (1); COMMIT;", DatabaseType::Dameng),
            vec!["BEGIN", "INSERT INTO t VALUES (1)", "COMMIT"]
        );
    }

    #[test]
    fn oracle_like_split_keeps_with_function_declaration_and_main_query_together_per_issue_11275() {
        // DM8 accepts Oracle's `WITH [FUNCTION ...] <main query>` form and executes it as ONE
        // statement (the reporter's own client returned f = 1). Splitting at the first
        // declaration `;` sent the truncated `WITH FUNCTION ... v_start TIMESTAMP := SYSTIMESTAMP`
        // fragment, and DM rejected it with 42000 / vendorCode -2007
        // ("第 2 行, 第 39 列[]附近出现错误: 语法分析出错").
        let sql = "\
WITH FUNCTION f RETURN NUMBER IS
    v_start TIMESTAMP := SYSTIMESTAMP;
    v_delay_seconds NUMBER := MOD(TO_NUMBER(TO_CHAR(SYSDATE, 'SSSSS')), 10) + 1;
BEGIN
    WHILE (SYSTIMESTAMP - v_start) < (v_delay_seconds * INTERVAL '1' SECOND) LOOP
        NULL;
    END LOOP;
    RETURN 1;
END;
SELECT f FROM dual;";
        for db_type in [DatabaseType::Dameng, DatabaseType::Oracle, DatabaseType::Gaussdb, DatabaseType::Xugu] {
            assert_eq!(split_sql_statements_for_database(sql, db_type), vec![sql.to_string()], "{db_type:?}");
        }

        // The statement after the WITH query still splits at its own terminator.
        let script = format!("{sql}\nSELECT 2 FROM dual;");
        assert_eq!(
            split_sql_statements_for_database(&script, DatabaseType::Dameng),
            vec![sql.to_string(), "SELECT 2 FROM dual".to_string()]
        );

        // Multiple declarations stay in one statement until the main query's terminator.
        let two_declarations = "\
WITH FUNCTION f1 RETURN NUMBER IS
BEGIN
  RETURN 1;
END;
FUNCTION f2 RETURN NUMBER IS
  v NUMBER := 0;
BEGIN
  v := 2;
  RETURN v;
END;
SELECT f1 + f2 FROM dual;";
        assert_eq!(
            split_sql_statements_for_database(two_declarations, DatabaseType::Dameng),
            vec![two_declarations.to_string()]
        );

        // A plain CTE without PL/SQL declarations is ordinary SQL: the trailing `;` stays a
        // delimiter and the statement is emitted without it.
        let cte = "WITH t AS (SELECT 1 FROM dual) SELECT * FROM t;";
        assert_eq!(
            split_sql_statements_for_database(cte, DatabaseType::Dameng),
            vec!["WITH t AS (SELECT 1 FROM dual) SELECT * FROM t".to_string()]
        );
    }

    #[test]
    fn argo_split_keeps_create_procedure_body_together() {
        // ArgoDB (Transwarp) accepts PL/SQL-style procedure definitions whose body contains
        // semicolons. The statement splitter must keep those semicolons inside the body rather
        // than emitting one fragment per statement — otherwise the agent sends only the first
        // `CREATE ... IS BEGIN INSERT INTO ...` fragment and the server responds with
        // 42000 + vendorCode 1101 (see screenshots from the 2026-09-01 session).
        let sql = "\
CREATE OR REPLACE PROCEDURE SP_ETL_LOG
(
  II_DATDATE       IN INT,
  IV_SCHEMA_NAME   IN STRING,
  IV_PROCEDURE_NAME IN STRING,
  II_STEP_ID       IN INT,
  IV_STEP_DESC     IN STRING,
  II_STEP_FLAG     IN INT,
  II_START_TIME    IN TIMESTAMP
)
/****************************************
@AUTHOR:xiangxu
@CREATE-DATE:2015-09-06
@DESCRIPTION:处理执行信息插入日志表(ETL_LOG)
@MODIFICATION HISTORY:
#0.20150906-xiangxu-处理执行信息插入日志表
*****************************************/
IS
BEGIN
  INSERT INTO dws.ETL_LOG
  (
    DATA_DATE,
    SCHEMA_NAME,
    PROCEDURE_NAME,
    STEP_ID,
    STEP_DESC,
    STEP_FLAG,
    START_TIME
  )
  VALUES
  (
    II_DATDATE,
    IV_SCHEMA_NAME,
    IV_PROCEDURE_NAME,
    II_STEP_ID,
    IV_STEP_DESC,
    II_STEP_FLAG,
    II_START_TIME
  );
END;";

        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Argo), vec![sql.to_string()]);
        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Transwarp), vec![sql.to_string()]);
        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Jdbc), vec![sql.to_string()]);
        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Hive), vec![sql.to_string()]);
    }

    #[test]
    fn jdbc_and_hive_keep_procedure_statement_ranges_intact() {
        let sql = "\
CREATE OR REPLACE PROCEDURE pro_cbs_check_his(is_date IN VARCHAR(8))
IS
BEGIN
    DELETE FROM transwarp.tmp_cbs_t00_corp_cust_his
    WHERE data_date = is_date;

    INSERT INTO transwarp.tmp_cbs_t00_corp_cust_his
    SELECT * FROM transwarp.cbs_t00_corp_cust_his
    WHERE data_date = is_date;

    COMMIT;
END;";

        let sql_as = "\
CREATE OR REPLACE PROCEDURE pro_cbs_check_his(is_date IN VARCHAR(8))
AS
BEGIN
    DELETE FROM transwarp.tmp_cbs_t00_corp_cust_his
    WHERE data_date = is_date;

    COMMIT;
END;";

        for db_type in [DatabaseType::Jdbc, DatabaseType::Hive, DatabaseType::Argo, DatabaseType::Transwarp] {
            let statements = split_sql_statements_for_database(sql, db_type);
            assert_eq!(statements, vec![sql.to_string()], "failed for {db_type:?}");
            let statements_as = split_sql_statements_for_database(sql_as, db_type);
            assert_eq!(statements_as, vec![sql_as.to_string()], "failed for {db_type:?}");
        }
    }

    #[test]
    fn jdbc_and_hive_split_hiveql_functions_with_string_body() {
        let sql_basic = "\
CREATE FUNCTION my_udf AS 'com.example.Mask';
SELECT mask_fn(x) FROM t;";

        let sql_if_not_exists = "\
CREATE FUNCTION IF NOT EXISTS my_udf AS 'com.example.Mask';
SELECT mask_fn(x) FROM t;";

        let sql_temporary = "\
CREATE TEMPORARY FUNCTION my_udf AS 'com.example.Mask';
SELECT mask_fn(x) FROM t;";

        for db_type in [DatabaseType::Jdbc, DatabaseType::Hive] {
            assert_eq!(
                split_sql_statements_for_database(sql_basic, db_type),
                vec![
                    "CREATE FUNCTION my_udf AS 'com.example.Mask'".to_string(),
                    "SELECT mask_fn(x) FROM t".to_string(),
                ],
                "failed for {db_type:?}"
            );
            assert_eq!(
                split_sql_statements_for_database(sql_if_not_exists, db_type),
                vec![
                    "CREATE FUNCTION IF NOT EXISTS my_udf AS 'com.example.Mask'".to_string(),
                    "SELECT mask_fn(x) FROM t".to_string(),
                ],
                "failed for {db_type:?}"
            );
            assert_eq!(
                split_sql_statements_for_database(sql_temporary, db_type),
                vec![
                    "CREATE TEMPORARY FUNCTION my_udf AS 'com.example.Mask'".to_string(),
                    "SELECT mask_fn(x) FROM t".to_string(),
                ],
                "failed for {db_type:?}"
            );
        }
    }

    #[test]
    fn argo_split_keeps_procedure_with_dash_line_comments() {
        // Mirrors the SP_ETL_LOG definition in the 2026-09-01 screenshot where each
        // parameter row carries a trailing `--中文` line comment. The PL/SQL tokenizer must
        // still recognise the procedure as a block; otherwise the splitter emits the
        // parameter list, "COMMIT", and "END" as three separate statements (the failure
        // mode shown in the 21:22:59 screenshot).
        let sql = "\
CREATE OR REPLACE PROCEDURE SP_ETL_LOG
(
  II_DATDATE       IN INT, --数据日期
  IV_SCHEMA_NAME   IN STRING, --模式名
  IV_PROCEDURE_NAME IN STRING, --存储过程名称
  II_STEP_ID       IN INT, --任务号
  IV_STEP_DESC     IN STRING, --任务描述
  II_STEP_FLAG     IN INT, --执行状态
  II_START_TIME    IN TIMESTAMP --起始时间
);
END;";

        let statements = split_sql_statements_for_database(sql, DatabaseType::Argo);
        assert_eq!(statements, vec![sql.to_string()], "splitter produced: {statements:#?}");
    }

    #[test]
    fn argo_split_handles_full_user_procedure_with_block_comment_and_at_meta() {
        // Mirrors the EXACT procedure text shown in the 2026-09-01 21:22:59 screenshot:
        // - parameter list with trailing `--中文` comments
        // - block comment `/********...********/` containing `@AUTHOR:` and `#0.20150906-...`
        //   which are NOT standard SQL comment markers (ArgoDB/Hive ignores them, but the
        //   splitter must still treat them as part of the surrounding block comment)
        // - `IS BEGIN INSERT INTO ... ; END;`
        // The result panel showed three split fragments; if this test passes, the splitter
        // is fine and the issue is on the DBX.app side.
        let sql = "CREATE OR REPLACE PROCEDURE SP_ETL_LOG\n\
(\n\
  II_DATDATE       IN INT, --数据日期\n\
  IV_SCHEMA_NAME   IN STRING, --模式名\n\
  IV_PROCEDURE_NAME IN STRING, --存储过程名称\n\
  II_STEP_ID       IN INT, --任务号\n\
  IV_STEP_DESC     IN STRING, --任务描述\n\
  II_STEP_FLAG     IN INT, --执行状态\n\
  II_START_TIME    IN TIMESTAMP --起始时间\n\
)\n\
/****************************************\n\
@AUTHOR:xiangxu\n\
@CREATE-DATE:2015-09-06\n\
@DESCRIPTION:处理执行信息插入日志表(ETL_LOG)\n\
@MODIFICATION HISTORY:\n\
#0.20150906-xiangxu-处理执行信息插入日志表\n\
*****************************************/\n\
IS\n\
BEGIN INSERT INTO dws.ETL_LOG\n\
  (\n\
    DATA_DATE,           --数据日期\n\
    SCHEMA_NAME,           --模式名\n\
    PROCEDURE_NAME,           --存储过程名称\n\
    STEP_ID,           --任务号\n\
    STEP_DESC,           --任务描述\n\
    STEP_FLAG,           --执行状态\n\
    START_TIME            --起始时间\n\
  )\n\
  ;\n\
END;";

        let statements = split_sql_statements_for_database(sql, DatabaseType::Argo);
        assert_eq!(statements.len(), 1, "splitter produced {statements:#?}");
        assert_eq!(statements[0], sql);
    }

    #[test]
    fn argo_split_handles_minimal_user_procedure_no_body_semicolon() {
        // Mirrors the user's 2026-09-02 10:09 procedure: simple CREATE OR REPLACE PROCEDURE
        // body with no semicolon after INSERT INTO ... SELECT, only after the SELECT expression.
        let sql = "CREATE OR REPLACE PROCEDURE SP_TEST_PART_A\n\
 (\n\
   II_DATADATE IN INT\n\
 )\n\
 IS\n\
   I_DATADATE INT;\n\
 BEGIN\n\
   I_DATADATE := II_DATADATE;\n\
   INSERT INTO dws.TEST_PART_PROC\n\
   SELECT 1, 'testA1', I_DATADATE;\n\
 END;";

        let statements = split_sql_statements_for_database(sql, DatabaseType::Argo);
        assert_eq!(statements.len(), 1, "splitter produced {statements:#?}");
        assert_eq!(statements[0], sql);
    }

    #[test]
    fn gaussdb_split_ignores_psql_controls_before_anonymous_block_per_issue_6468() {
        let block = "\
/* 将逻辑放到匿名块中，便于捕获异常 pl/pgsql */
DECLARE
  v_date_str VARCHAR(20) := '20240824';
  v_date_dt DATE := TO_DATE(v_date_str, 'YYYYMMDD');
  v_eff_num NUMERIC := 0;
  v_start_time TIMESTAMP := CURRENT_TIMESTAMP;
  v_step TEXT := '';
  v_job_name VARCHAR := 'F_XY_DG_IBDISCOUNT_DET';
BEGIN
  RAISE NOTICE 'issue 6468';
END;";
        let sql = format!("\\set ON_ERROR_STOP on\n\\set VERBOSITY verbose\n\\timing\n\n{block}\n/");

        assert_eq!(split_sql_statements_for_database(&sql, DatabaseType::Gaussdb), vec![block]);

        let cursor = sql[..sql.find("RAISE NOTICE").unwrap()].encode_utf16().count();
        let executable_block = &block[block.find("DECLARE").unwrap()..];
        assert_eq!(find_statement_at_cursor_for_database(&sql, cursor, DatabaseType::Gaussdb), executable_block);
    }

    #[test]
    fn gaussdb_streaming_split_ignores_chunked_psql_controls() {
        let mut splitter =
            SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Gaussdb));

        assert!(splitter.push_chunk("\\set ON_ERROR_").is_empty());
        assert!(splitter.push_chunk("STOP on\n\\tim").is_empty());
        assert!(splitter.stop_on_error());
        assert_eq!(
            splitter.push_chunk("ing\nDECLARE\n  value NUMBER := 1;\nBEGIN\n  value := value + 1;\nEND;\n/\n"),
            vec!["DECLARE\n  value NUMBER := 1;\nBEGIN\n  value := value + 1;\nEND;"]
        );
        assert!(splitter.finish().is_empty());
    }

    #[test]
    fn gaussdb_streaming_split_tracks_on_error_stop_by_statement_position() {
        let mut splitter =
            SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Gaussdb));

        let mut statements = splitter.push_chunk_with_control("SELECT 0;\nSELECT\n\\set ON_ERROR_");
        statements.extend(splitter.push_chunk_with_control("STOP on\n  1;\nSELECT 2;"));
        statements.extend(splitter.finish_with_control());

        assert_eq!(
            statements,
            vec![
                super::SqlStatementWithControl { sql: "SELECT 0".to_string(), stop_on_error: false },
                super::SqlStatementWithControl { sql: "SELECT\n  1".to_string(), stop_on_error: true },
                super::SqlStatementWithControl { sql: "SELECT 2".to_string(), stop_on_error: true },
            ]
        );
    }

    #[test]
    fn gaussdb_psql_control_does_not_submit_unfinished_query_buffer() {
        let sql = "SELECT\n\\timing\n  1;\nSELECT 2;";
        let statements = split_sql_statements_for_database(sql, DatabaseType::Gaussdb);

        assert_eq!(statements.len(), 2);
        assert_eq!(statements[0].split_whitespace().collect::<Vec<_>>(), vec!["SELECT", "1"]);
        assert_eq!(statements[1], "SELECT 2");

        let mut splitter =
            SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Gaussdb));
        assert!(splitter.push_chunk("SELECT\n\\tim").is_empty());
        assert_eq!(splitter.push_chunk("ing\n  1;"), vec!["SELECT\n  1"]);
    }

    #[test]
    fn gaussdb_split_does_not_ignore_psql_variable_assignment() {
        for control in ["\\set tx_date 20240824", "\\set MY_ON_ERROR_STOP on", "\\set ON_ERROR_STOP_EXTRA on"] {
            let sql = format!("{control}\nDECLARE\n  value TEXT := '$tx_date';\nBEGIN\n  NULL;\nEND;\n/");
            let statements = split_sql_statements_for_database(&sql, DatabaseType::Gaussdb);
            assert!(statements[0].starts_with(control));
        }
    }

    #[test]
    fn gaussdb_ignores_only_safe_psql_controls() {
        assert_eq!(
            super::parse_ignorable_psql_control_command("\\set ON_ERROR_STOP on"),
            Some(super::PsqlControlCommand::OnErrorStop)
        );
        assert_eq!(
            super::parse_ignorable_psql_control_command("\\set VERBOSITY verbose"),
            Some(super::PsqlControlCommand::ClientDisplay)
        );
        assert_eq!(
            super::parse_ignorable_psql_control_command("\\timing"),
            Some(super::PsqlControlCommand::ClientDisplay)
        );
        assert_eq!(super::parse_ignorable_psql_control_command("\\set ON_ERROR_STOP off"), None);
        assert_eq!(super::parse_ignorable_psql_control_command("\\set tx_date 20240824"), None);
        assert_eq!(super::parse_ignorable_psql_control_command("\\set MY_ON_ERROR_STOP on"), None);
        assert_eq!(super::parse_ignorable_psql_control_command("\\set ON_ERROR_STOP_EXTRA on"), None);
        assert_eq!(super::parse_ignorable_psql_control_command("\\set ON_ERROR_STOP sometimes"), None);
    }

    #[test]
    fn gaussdb_execution_plan_preserves_on_error_stop() {
        let plan = super::sql_execution_plan_for_database(
            "\\set ON_ERROR_STOP on\nSELECT 1;\nSELECT 2;",
            DatabaseType::Gaussdb,
        );

        assert!(plan.stop_on_error);
        assert_eq!(plan.statements, vec!["SELECT 1", "SELECT 2"]);
    }

    #[test]
    fn postgres_family_accepts_display_controls_and_preserves_on_error_stop() {
        let sql = "\\set ON_ERROR_STOP on\r\n\\echo '开始; SELECT 99; -- output'\r\n\\timing on\n\\set VERBOSITY verbose\nSELECT 1;\n\\echo done; SELECT 99; /* output */\nSELECT 2;\n\\echo";
        for db_type in [DatabaseType::Postgres, DatabaseType::OpenGauss, DatabaseType::Gaussdb] {
            let plan = super::sql_execution_plan_for_database(sql, db_type);
            assert_eq!(plan.statements, vec!["SELECT 1", "SELECT 2"], "{db_type:?}");
            assert!(plan.stop_on_error);
            // Import parsing must agree regardless of where input chunks end.
            for chunk_size in 1..=sql.len() {
                let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(db_type));
                let chars = sql.chars().collect::<Vec<_>>();
                let mut statements = Vec::new();
                for chunk in chars.chunks(chunk_size) {
                    statements.extend(splitter.push_chunk_with_control(&chunk.iter().collect::<String>()));
                }
                statements.extend(splitter.finish_with_control());
                assert_eq!(statements.iter().map(|s| s.sql.as_str()).collect::<Vec<_>>(), vec!["SELECT 1", "SELECT 2"]);
                assert!(statements.iter().all(|s| s.stop_on_error));
            }
        }
    }

    #[test]
    fn postgres_psql_controls_do_not_execute_unfinished_sql_buffer() {
        let sql = "SELECT\n\\echo progress; -- text\n  1;\nSELECT 2;";
        let plan = super::sql_execution_plan_for_database(sql, DatabaseType::Postgres);
        assert_eq!(plan.statements.len(), 2);
        assert_eq!(plan.statements[0].split_whitespace().collect::<Vec<_>>(), vec!["SELECT", "1"]);
        assert!(!plan.stop_on_error);
        let mut splitter =
            SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Postgres));
        assert!(splitter.push_chunk("SELECT\n\\echo progress; --").is_empty());
        assert_eq!(splitter.push_chunk(" text\n  1;\nSELECT 2;"), vec!["SELECT\n  1", "SELECT 2"]);
        assert!(splitter.finish().is_empty());
    }

    #[test]
    fn postgres_psql_controls_inside_sql_literals_and_comments_are_preserved() {
        for sql in [
            "SELECT 'before\n\\echo literal\nafter';",
            "SELECT \"before\n\\echo literal\nafter\";",
            "SELECT $$before\n\\set ON_ERROR_STOP on\nafter$$;",
            "SELECT $body$before\n\\echo literal\nafter$body$;",
            "/* before\n\\echo comment\nafter */\nSELECT 1;",
            "-- \\echo comment\nSELECT 1;",
            "SELECT 'unfinished\n\\echo literal",
            "SELECT $$unfinished\n\\set ON_ERROR_STOP on",
        ] {
            let plan = super::sql_execution_plan_for_database(sql, DatabaseType::Postgres);
            assert!(!plan.stop_on_error);
            assert_eq!(plan.statements, vec![sql.trim_end_matches(';')]);
            let mut splitter =
                SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Postgres));
            let mut statements = splitter.push_chunk(sql);
            statements.extend(splitter.finish());
            assert_eq!(statements, plan.statements);
        }
    }

    #[test]
    fn postgres_psql_display_text_preserves_editor_cursor_offsets() {
        let sql = "\\echo 🚀 开始\nSELECT 1;\nSELECT 2;";
        let cursor = sql[..sql.find("SELECT 2").unwrap() + "SELECT ".len()].encode_utf16().count();
        assert_eq!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Postgres), "SELECT 2");
    }

    #[test]
    fn postgres_does_not_silently_ignore_variable_or_execution_commands() {
        for command in [
            "\\set target_schema private",
            "\\set ON_ERROR_STOP off",
            "\\set ON_ERROR_STOP on extra",
            "\\echo done \\\\ SELECT 99",
            "\\echo `touch should_not_run`",
            "\\copy users FROM 'users.csv'",
            "\\gexec",
            "\\i script.sql",
            "\\! echo shell",
        ] {
            let sql = format!("{command}\nSELECT 1;");
            let plan = super::sql_execution_plan_for_database(&sql, DatabaseType::Postgres);
            assert!(plan.statements[0].starts_with(command), "{command}");
            assert!(!plan.stop_on_error);
            let mut splitter =
                SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Postgres));
            let mut statements = splitter.push_chunk(&sql);
            statements.extend(splitter.finish());
            assert!(statements[0].starts_with(command), "{command}");
        }
        let sql = "\\echo message\nSELECT 1;";
        assert!(split_sql_statements_for_database(sql, DatabaseType::Mysql)[0].starts_with("\\echo"));
    }

    #[test]
    fn gaussdb_split_separates_dollar_quoted_function_from_following_statements() {
        let sql = "\
DROP FUNCTION IF EXISTS dbx_issue_4572_tmp_md5_uuid;

CREATE OR REPLACE FUNCTION dbx_issue_4572_tmp_md5_uuid (v_str IN TEXT) RETURNS varchar(36) LANGUAGE PLPGSQL IMMUTABLE AS $function$
DECLARE
    str1 TEXT;
BEGIN
    str1 := md5(v_str);
    RETURN CAST(str1 AS varchar(36));
END$function$;

DROP FUNCTION IF EXISTS dbx_issue_4572_tmp_missing;";

        let statements = split_sql_statements_for_database(sql, DatabaseType::Gaussdb);
        assert_eq!(statements.len(), 3);
        assert_eq!(statements[0], "DROP FUNCTION IF EXISTS dbx_issue_4572_tmp_md5_uuid");
        assert!(statements[1].starts_with("CREATE OR REPLACE FUNCTION dbx_issue_4572_tmp_md5_uuid"));
        assert!(statements[1].ends_with("END$function$"));
        assert_eq!(statements[2], "DROP FUNCTION IF EXISTS dbx_issue_4572_tmp_missing");
    }

    #[test]
    fn gaussdb_split_separates_issue_4573_procedure_from_following_statements() {
        let sql = "\
CREATE OR REPLACE PROCEDURE createIndex (
  dbName IN VARCHAR(32),
  tableName IN VARCHAR(64),
  indexInfo IN VARCHAR(64),
  indexColumns IN VARCHAR(128)
) AS
DECLARE STMT TEXT;

DECLARE flag int;

BEGIN
SELECT
  count(*) INTO flag
FROM
  PG_CATALOG.PG_INDEXES
WHERE
  schemaname = dbName
  AND TABLENAME = tableName
  AND INDEXNAME = indexInfo;

IF flag = 0 THEN STMT := 'CREATE INDEX ' || indexInfo || ' ON ' || dbName || '.' || tableName || '(' || indexColumns || ')';

EXECUTE STMT;

END IF;

END;

SELECT 1 AS after_procedure;
SELECT 2 AS final_statement;";

        let statements = split_sql_statements_for_database(sql, DatabaseType::Gaussdb);
        assert_eq!(statements.len(), 3);
        assert!(statements[0].starts_with("CREATE OR REPLACE PROCEDURE createIndex"));
        assert!(statements[0].ends_with("END;"));
        assert_eq!(statements[1], "SELECT 1 AS after_procedure");
        assert_eq!(statements[2], "SELECT 2 AS final_statement");
    }

    const POSTGRES_FAMILY_PROCEDURE_SCRIPT: &str = "\
CREATE OR REPLACE PROCEDURE sync_yxdyurl_and_flag()
AS  DECLARE
BEGIN

    update test_xm_20260913 set a = '23' where a = '1';

    COMMIT;
EXCEPTION
    WHEN OTHERS THEN
        ROLLBACK;
        RAISE;
END;
/
SELECT 1;";

    const POSTGRES_FAMILY_PROCEDURE_BODY: &str = "\
CREATE OR REPLACE PROCEDURE sync_yxdyurl_and_flag()
AS  DECLARE
BEGIN

    update test_xm_20260913 set a = '23' where a = '1';

    COMMIT;
EXCEPTION
    WHEN OTHERS THEN
        ROLLBACK;
        RAISE;
END;";

    /// Issue #8979: a GaussDB/openGauss Oracle-compatibility server reached through the plain
    /// PostgreSQL connection type must not split the PL/SQL body at its inner semicolons, or the
    /// server only receives an incomplete routine and answers with
    /// `subprogram body is not ended correctly at end of input`.
    #[test]
    fn postgres_family_keeps_oracle_style_procedure_body_in_one_statement() {
        for db_type in [DatabaseType::Postgres, DatabaseType::OpenGauss] {
            assert_eq!(
                split_sql_statements_for_database(POSTGRES_FAMILY_PROCEDURE_SCRIPT, db_type),
                vec![POSTGRES_FAMILY_PROCEDURE_BODY.to_string(), "SELECT 1".to_string()],
                "{db_type:?} must keep the procedure body whole and drop the slash terminator"
            );
        }
    }

    #[test]
    fn postgres_family_current_statement_keeps_oracle_style_procedure_body_together() {
        let sql = POSTGRES_FAMILY_PROCEDURE_SCRIPT;
        let body_cursors =
            [sql.find("update test_xm").unwrap(), sql.find("COMMIT").unwrap(), sql.find("RAISE").unwrap()];

        for db_type in [DatabaseType::Postgres, DatabaseType::OpenGauss] {
            for cursor in body_cursors {
                assert_eq!(
                    find_statement_at_cursor_for_database(sql, cursor, db_type),
                    POSTGRES_FAMILY_PROCEDURE_BODY,
                    "{db_type:?} must resolve the cursor inside the body to the whole procedure"
                );
            }
            assert_eq!(find_statement_at_cursor_for_database(sql, sql.len(), db_type), "SELECT 1");
        }
    }

    /// The reported scripts end with a bare `/` on the last line without a trailing newline, so the
    /// terminator has to be recognized at end of input too.
    #[test]
    fn postgres_family_drops_trailing_slash_line_without_trailing_newline() {
        for suffix in ["", "\n"] {
            let sql = format!("{POSTGRES_FAMILY_PROCEDURE_BODY}\n/{suffix}");
            for db_type in [DatabaseType::Postgres, DatabaseType::OpenGauss] {
                assert_eq!(
                    split_sql_statements_for_database(&sql, db_type),
                    vec![POSTGRES_FAMILY_PROCEDURE_BODY.to_string()],
                    "{db_type:?} must drop the trailing slash line (suffix {suffix:?})"
                );
                assert_eq!(
                    find_statement_at_cursor_for_database(&sql, sql.len(), db_type),
                    POSTGRES_FAMILY_PROCEDURE_BODY
                );
            }
        }
    }

    #[test]
    fn postgres_family_keeps_slash_terminated_routine_body_whole() {
        let sql = "\
CREATE OR REPLACE FUNCTION f_pg() RETURNS int AS $$
BEGIN
    RETURN 1;
END;
$$ LANGUAGE plpgsql;
/
SELECT f_pg();";

        for db_type in [DatabaseType::Postgres, DatabaseType::OpenGauss] {
            assert_eq!(
                split_sql_statements_for_database(sql, db_type),
                vec![
                    "CREATE OR REPLACE FUNCTION f_pg() RETURNS int AS $$
BEGIN
    RETURN 1;
END;
$$ LANGUAGE plpgsql",
                    "SELECT f_pg()",
                ],
                "{db_type:?} must treat the standalone slash line as a statement terminator"
            );
        }
    }

    #[test]
    fn nested_comments_do_not_change_the_target_of_the_next_statement() {
        for db in [DatabaseType::DuckDb, DatabaseType::Redshift, DatabaseType::Questdb] {
            let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(db));
            splitter.push_chunk("SELECT 1; /* outer /* inner */\n-- @dbx connection=hidden\n*/");
            assert!(!splitter.has_connection_directive(true), "{db:?}");
            splitter.push_chunk("/* outer /* inner */ ' */ SELECT 2;\n-- @dbx connection=B\nSELECT 3;");
            assert!(splitter.has_connection_directive(true), "{db:?}");
        }
    }

    #[test]
    fn file_directive_boundaries_respect_dialect_quotes_and_mysql_subtraction() {
        use DatabaseType::*;
        for (dialect, sql, directive) in [
            (Mysql, "SELECT 1--1;\n--@DbX connection=B\nSELECT 2;", true),
            (Mysql, "SELECT 1;--@dbx", true),
            (Mysql, "SELECT 1--@dbx_example; SELECT '--@dbx';", false),
            (Jdbc, "SELECT $1$a;\n-- @dbx connection=B\nb$1$;", false),
            (Postgres, "SELECT $1$a;\n-- @dbx connection=B\nb$1$;", true),
            (Mysql, "SELECT 1--1; /* --@dbx */ SELECT 2;", false),
            (Postgres, "SELECT ARRAY[']'];\n-- @dbx connection=B\nSELECT 2;", true),
            (Postgres, "SELECT E'a''b\\'c';\n-- @dbx connection=B\nSELECT 2; -- '\n", true),
            (Postgres, "SELECT E'a''b\\'c\n-- @dbx hidden\n'; SELECT 2;", false),
        ] {
            for size in 1..=sql.len() {
                let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(dialect));
                for chunk in sql.as_bytes().chunks(size) {
                    splitter.push_chunk(std::str::from_utf8(chunk).unwrap());
                }
                assert_eq!(splitter.has_connection_directive(true), directive, "{sql:?} in chunks of {size}");
                assert_eq!(splitter.incomplete_tail_reason(), None, "{sql:?} in chunks of {size}");
            }
        }
    }

    #[test]
    fn bracketed_names_do_not_hide_real_directives_or_create_spurious_ones() {
        use DatabaseType::*;
        for db in [Sqlite, Rqlite, Turso, CloudflareD1, Access, SqlServer] {
            for (sql, directive) in [
                ("SELECT 1 AS [a;\n-- @dbx connection=hidden\n]; SELECT 2;", false),
                ("SELECT 1 AS [O'Brien];\n-- @dbx connection=B\nSELECT 2 AS [O'Brien];", true),
            ] {
                let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(db));
                let mut statements = Vec::new();
                for chunk in sql.as_bytes().chunks(1) {
                    statements.extend(splitter.push_chunk(std::str::from_utf8(chunk).unwrap()));
                }
                assert_eq!(splitter.has_connection_directive(true), directive, "{db:?}: {sql}");
                assert_eq!(splitter.incomplete_tail_reason(), None);
                statements.extend(splitter.finish());
                assert_eq!(statements.len(), 2, "{db:?}: {sql}");
            }
        }
    }

    #[test]
    fn dollar_quote_boundaries_do_not_hide_connection_directives_across_chunks() {
        let options = SqlParsingOptions::for_database_type(DatabaseType::Postgres);
        for (sql, directive) in [
            ("SELECT $a$'x$a$;\n-- @dbx connection=other\nSELECT 1; -- '\n", true),
            ("SELECT 1; /* /* */*/\n-- @dbx connection=other\nSELECT 2;", true),
            ("SELECT 1; /*/**/*/\n-- @dbx connection=other\nSELECT 2;", true),
            ("SELECT $a$foo$a$;\n-- @dbx connection=other\nSELECT 1; -- $a$\n", true),
            ("SELECT $$'a;\n-- @dbx connection=literal\n'$$; SELECT 2;", false),
            ("SELECT $_a1$\n-- @dbx connection=literal\n$_a1$; SELECT $1;", false),
            ("SELECT $1, $2, col$tag$;\n-- @dbx connection=other\nSELECT col$tag$;", true),
            ("SELECT '$a$'; /* outer /* $a$ */\n-- @dbx connection=comment\n*/ SELECT 2;", false),
        ] {
            // Try every first boundary and tags split over several chunks.
            for size in 1..=sql.len() {
                let mut splitter = SqlStatementSplitter::with_options(options);
                let mut statements = Vec::new();
                for chunk in sql.as_bytes().chunks(size) {
                    statements.extend(splitter.push_chunk(std::str::from_utf8(chunk).unwrap()));
                }
                assert_eq!(splitter.has_connection_directive(true), directive, "{sql:?} in chunks of {size}");
                assert_eq!(splitter.incomplete_tail_reason(), None, "{sql:?} in chunks of {size}");
                statements.extend(splitter.finish());
                assert_eq!(statements.len(), 2, "{sql:?} in chunks of {size}: {statements:?}");
            }
        }
    }

    #[test]
    fn postgres_family_current_statement_keeps_dollar_quoted_routine_whole() {
        let sql = "\
CREATE OR REPLACE FUNCTION f_pg() RETURNS int AS $$
BEGIN
    RETURN 1;
END;
$$ LANGUAGE plpgsql;
/
SELECT f_pg();";

        for db_type in [DatabaseType::Postgres, DatabaseType::OpenGauss] {
            let statement = find_statement_at_cursor_for_database(sql, sql.find("RETURN 1").unwrap(), db_type);
            assert!(statement.contains("LANGUAGE plpgsql"), "{db_type:?} resolved {statement:?}");
            assert!(!statement.contains("SELECT f_pg()"), "{db_type:?} resolved {statement:?}");
        }
    }

    #[test]
    fn sqlserver_go_inside_adjacent_block_comments_is_data() {
        for body in ["/*/path\nGO\n*/", "/*/* inner */\nGO\n*/"] {
            let first = format!("SELECT 1; {body} SELECT 2;");
            let sql = format!("{first}\nGO\nSELECT 3;");
            assert_eq!(super::split_sql_batches(&sql), [first, "SELECT 3;".to_string()]);
        }
    }

    #[test]
    fn sqlserver_batch_separator_inside_a_bracketed_name_is_data() {
        for alias in ["[x]];\n-- @dbx connection=hidden\nGO\n]", "[O'Brien]", "[a\nGO\nb]"] {
            let first = format!("SELECT 1 AS {alias};");
            let sql = format!("{first}\nGO\nSELECT 2;");
            assert_eq!(super::split_sql_batches(&sql), [first, "SELECT 2;".to_string()]);
        }
    }

    #[test]
    fn postgres_family_still_splits_ordinary_postgres_statements() {
        let sql = "\
CREATE OR REPLACE FUNCTION f_pg() RETURNS int AS $$
BEGIN
    RETURN 1;
END;
$$ LANGUAGE plpgsql;
CREATE FUNCTION f_sql() RETURNS int AS 'SELECT 1' LANGUAGE sql;
CREATE TRIGGER t_pg AFTER INSERT ON t_pg FOR EACH ROW EXECUTE FUNCTION f_pg();
BEGIN;
SELECT f_pg();
COMMIT;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Postgres),
            vec![
                "CREATE OR REPLACE FUNCTION f_pg() RETURNS int AS $$
BEGIN
    RETURN 1;
END;
$$ LANGUAGE plpgsql",
                "CREATE FUNCTION f_sql() RETURNS int AS 'SELECT 1' LANGUAGE sql",
                "CREATE TRIGGER t_pg AFTER INSERT ON t_pg FOR EACH ROW EXECUTE FUNCTION f_pg()",
                "BEGIN",
                "SELECT f_pg()",
                "COMMIT",
            ]
        );
    }

    #[test]
    fn postgres_family_does_not_enable_full_oracle_plsql_blocks() {
        assert!(!starts_with_oracle_style_routine_body("CREATE PROCEDURE p() LANGUAGE sql AS 'SELECT 1';"));
        assert!(!starts_with_oracle_style_routine_body(
            "CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION f();"
        ));
        assert!(!starts_with_oracle_style_routine_body("DECLARE c CURSOR FOR SELECT 1;"));
        assert!(!starts_with_oracle_style_routine_body(
            "CREATE FUNCTION f_pg() RETURNS int AS $$\nBEGIN\n    RETURN 1;\nEND;\n$$ LANGUAGE plpgsql;"
        ));
        assert!(!starts_with_oracle_style_routine_body(
            "CREATE OR REPLACE FUNCTION f_tag() RETURNS int AS $body$ BEGIN RETURN 1; END; $body$ LANGUAGE plpgsql"
        ));
        assert!(starts_with_oracle_style_routine_body("CREATE OR REPLACE PROCEDURE p()\nAS  DECLARE\nBEGIN"));
        assert!(starts_with_oracle_style_routine_body("CREATE PROCEDURE p() IS BEGIN"));
        assert!(starts_with_oracle_style_routine_body("CREATE OR REPLACE PACKAGE BODY pkg AS"));
    }

    #[test]
    fn oracle_like_split_keeps_issue_2405_anonymous_plsql_block_together() {
        let sql = "\
DECLARE
   PRE_TRD_DATE   INTEGER ;
BEGIN
   SELECT 1 + 2 INTO PRE_TRD_DATE FROM DUAL;
END;";

        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Oracle), vec![sql.to_string()]);
    }

    #[test]
    fn oracle_like_current_statement_keeps_issue_2405_anonymous_plsql_block_together() {
        let sql = "\
DECLARE
   PRE_TRD_DATE   INTEGER ;
BEGIN
   SELECT 1 + 2 INTO PRE_TRD_DATE FROM DUAL;
END;";
        let cursors = [
            sql[..sql.find("PRE_TRD_DATE").unwrap()].encode_utf16().count(),
            sql[..sql.find("SELECT 1 + 2").unwrap()].encode_utf16().count(),
            sql[..sql.find("END;").unwrap()].encode_utf16().count(),
        ];

        for cursor in cursors {
            assert_eq!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Oracle), sql);
        }
    }

    #[test]
    fn oracle_like_split_treats_slash_line_as_plsql_delimiter() {
        let sql = "\
BEGIN
  NULL;
END;
/
SELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Oracle),
            vec!["BEGIN\n  NULL;\nEND;", "SELECT 1"]
        );
    }

    #[test]
    fn console_commands_split_line_by_line_for_oracle_and_yashandb() {
        let sql = "\
SET TIMING ON
SELECT 1;
DESC emp
exec dbms_stats.gather_table_stats('S','T')
show user
PROMPT step 1; load
SPOOL out.txt";

        for database in [DatabaseType::Oracle, DatabaseType::Yashandb] {
            assert_eq!(
                split_sql_statements_for_database(sql, database),
                vec![
                    "SET TIMING ON",
                    "SELECT 1",
                    "DESC emp",
                    "exec dbms_stats.gather_table_stats('S','T')",
                    "show user",
                    "PROMPT step 1; load",
                    "SPOOL out.txt",
                ],
                "{database:?}"
            );
        }
    }

    #[test]
    fn console_commands_accept_trailing_semicolon_and_leading_comment() {
        let sql = "\
-- session setup
DESC emp;";
        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Oracle), vec!["DESC emp;"]);
    }

    #[test]
    fn console_command_at_end_of_input_without_newline_splits() {
        let sql = "SELECT 1;\nDESC emp";
        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Yashandb), vec!["SELECT 1", "DESC emp"]);
    }

    #[test]
    fn set_transaction_stays_server_sql_next_to_console_commands() {
        let sql = "\
SET TRANSACTION READ ONLY;
SET TIMING ON
SELECT 1;";
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Oracle),
            vec!["SET TRANSACTION READ ONLY", "SET TIMING ON", "SELECT 1"]
        );
    }

    #[test]
    fn set_constraints_stays_server_sql_next_to_console_commands() {
        let sql = "SET CONSTRAINTS ALL DEFERRED;\nSET TIMING ON\nSELECT 1;";
        for database in [DatabaseType::Oracle, DatabaseType::Yashandb] {
            assert_eq!(
                split_sql_statements_for_database(sql, database),
                vec!["SET CONSTRAINTS ALL DEFERRED", "SET TIMING ON", "SELECT 1"]
            );
            assert_eq!(find_statement_at_cursor_for_database(sql, 0, database), "SET CONSTRAINTS ALL DEFERRED");
        }
    }

    #[test]
    fn argumentless_console_lines_finish_before_the_next_statement_at_cursor() {
        for database in [DatabaseType::Oracle, DatabaseType::Yashandb] {
            for newline in ["\n", "\r\n"] {
                for command in ["EXIT", "RUN", "DESC", "SET"] {
                    let sql = format!("{command}{newline}SELECT 1 FROM DUAL;{newline}SELECT 2 FROM DUAL;");
                    assert_eq!(
                        split_sql_statements_for_database(&sql, database),
                        vec![command, "SELECT 1 FROM DUAL", "SELECT 2 FROM DUAL"]
                    );
                    assert_eq!(find_statement_at_cursor_for_database(&sql, 0, database), command);
                    for statement in ["SELECT 1 FROM DUAL", "SELECT 2 FROM DUAL"] {
                        assert_eq!(
                            find_statement_at_cursor_for_database(&sql, sql.find(statement).unwrap(), database),
                            statement
                        );
                    }
                }
                let options = SqlParsingOptions::for_database_type(database).with_console_commands();
                let sql = format!("PROMPT{newline}SELECT 1 FROM DUAL;{newline}SELECT 2 FROM DUAL;");
                assert_eq!(
                    split_sql_statements_with_options(&sql, options),
                    vec!["PROMPT", "SELECT 1 FROM DUAL", "SELECT 2 FROM DUAL"]
                );
                assert_eq!(find_statement_at_cursor_with_options(&sql, 0, options), "PROMPT");
            }
        }
    }

    #[test]
    fn console_commands_do_not_break_plsql_blocks_or_slash_delimiters() {
        let sql = "\
BEGIN
  NULL;
END;
/
DESC emp
/
SELECT 1;";
        // The first `/` executes the block, the second follows a completed
        // statement and stays dropped (explicit rerun is `RUN`).
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Oracle),
            vec!["BEGIN\n  NULL;\nEND;", "DESC emp", "SELECT 1"]
        );
    }

    #[test]
    fn console_commands_require_statement_start() {
        let sql = "SELECT 1\nDESC emp";
        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Oracle), vec!["SELECT 1\nDESC emp"]);
    }

    #[test]
    fn console_commands_keep_incremental_oracle_blocks_separate() {
        let sql = "BEGIN\n NULL;\nEND;\n/\nPROMPT BEGIN; 'literal\nDECLARE\n n INT := 1;\nBEGIN\n n := n + 1;\nEND;\n/\nDESC emp\nSELECT 1 FROM DUAL;";
        let expected = vec![
            "BEGIN\n NULL;\nEND;",
            "PROMPT BEGIN; 'literal",
            "DECLARE\n n INT := 1;\nBEGIN\n n := n + 1;\nEND;",
            "DESC emp",
            "SELECT 1 FROM DUAL",
        ];
        for database in [DatabaseType::Oracle, DatabaseType::Yashandb, DatabaseType::Dameng] {
            let options = SqlParsingOptions::for_database_type(database).with_console_commands();
            assert_eq!(split_sql_statements_with_options(sql, options), expected, "{database:?}");
            for statement in &expected {
                assert_eq!(
                    find_statement_at_cursor_with_options(sql, sql.find(statement).unwrap(), options),
                    *statement,
                    "{database:?}: {statement}"
                );
            }
            for size in 1..=sql.len() {
                let mut splitter = SqlStatementSplitter::with_options(options);
                let mut statements = Vec::new();
                for chunk in sql.as_bytes().chunks(size) {
                    statements.extend(splitter.push_chunk(std::str::from_utf8(chunk).unwrap()));
                }
                statements.extend(splitter.finish());
                assert_eq!(statements, expected, "{database:?}, chunk size {size}");
            }
        }
    }

    #[test]
    fn disql_splitter_preserves_server_set_and_statement_boundaries() {
        let sql = "SET SCHEMA\nDBX_TEST;\nSET TIMING ON\nDESC emp\nEXEC p(1); -- note\nRUN\nPROMPT done; literally\nSELECT 1;";
        let expected = vec![
            "SET SCHEMA\nDBX_TEST",
            "SET TIMING ON",
            "DESC emp",
            "EXEC p(1); -- note",
            "RUN",
            "PROMPT done; literally",
            "SELECT 1",
        ];
        let options = SqlParsingOptions::for_database_type(DatabaseType::Dameng).with_console_commands();
        assert_eq!(split_sql_statements_with_options(sql, options), expected);
        for statement in &expected {
            assert_eq!(find_statement_at_cursor_with_options(sql, sql.find(statement).unwrap(), options), *statement);
        }
        for size in 1..=sql.len() {
            let mut splitter = SqlStatementSplitter::with_options(options);
            let mut statements = Vec::new();
            for chunk in sql.as_bytes().chunks(size) {
                statements.extend(splitter.push_chunk(std::str::from_utf8(chunk).unwrap()));
            }
            statements.extend(splitter.finish());
            assert_eq!(statements, expected, "chunk size {size}");
        }
        assert_eq!(find_statement_at_cursor_for_database("SET\nSELECT 1;", 0, DatabaseType::Dameng), "SET\nSELECT 1");
        assert_eq!(
            split_sql_statements_for_database("SET TIME ZONE '+08:00';\nDESC emp", DatabaseType::Dameng),
            vec!["SET TIME ZONE '+08:00'", "DESC emp"]
        );
        assert_eq!(
            split_sql_statements_for_database("SET TIME\nZONE '+08:00';\nDESC emp", DatabaseType::Dameng),
            vec!["SET TIME\nZONE '+08:00'", "DESC emp"]
        );
    }

    #[test]
    fn console_commands_stay_disabled_for_other_oracle_family_databases() {
        let sql = "DESC emp\nSELECT 1;";
        for database in [DatabaseType::Gaussdb, DatabaseType::OceanbaseOracle] {
            assert_eq!(split_sql_statements_for_database(sql, database), vec!["DESC emp\nSELECT 1"], "{database:?}");
        }
    }

    #[test]
    fn psql_console_commands_split_as_their_own_statements() {
        let sql = "\\timing on\n\\d emp\nSELECT 1;\n\\dt+";
        for database in [DatabaseType::Postgres, DatabaseType::OpenGauss, DatabaseType::Gaussdb] {
            assert_eq!(
                split_sql_statements_for_database(sql, database),
                vec!["\\d emp", "SELECT 1", "\\dt+"],
                "{database:?}"
            );
        }
    }

    #[test]
    fn psql_console_command_statement_is_found_at_cursor() {
        let sql = "\\d emp\nSELECT 1;";
        let cursor = sql.find("emp").unwrap();
        assert_eq!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Postgres), "\\d emp");
    }

    #[test]
    fn psql_unsupported_meta_commands_keep_reaching_the_executor() {
        let sql = "\\copy users FROM 'users.csv'";
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Postgres),
            vec!["\\copy users FROM 'users.csv'"]
        );
    }

    #[test]
    fn mysql_and_sqlserver_console_syntax_stays_server_side() {
        // MySQL client syntax that looks like console commands is server-side
        // SQL there; SQL Server batches use GO. Neither is intercepted.
        assert_eq!(
            split_sql_statements_for_database("DESC emp;\nSHOW TABLES;\nUSE other;", DatabaseType::Mysql),
            vec!["DESC emp", "SHOW TABLES", "USE other"]
        );
        // SQL Server batches split on GO through the dedicated batch API that
        // the SQL Server execution path uses.
        assert_eq!(split_sql_batches("SELECT 1\nGO\nSELECT 2"), vec!["SELECT 1", "SELECT 2"]);
    }

    #[test]
    fn console_command_statement_is_found_at_cursor() {
        let sql = "SET TIMING ON\nSELECT 1;\nDESC emp\nSELECT 2;";
        let cursor = sql.find("DESC").unwrap() + 2;
        assert_eq!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Oracle), "DESC emp");
        let prompt_cursor = sql.find("TIMING").unwrap();
        assert_eq!(find_statement_at_cursor_for_database(sql, prompt_cursor, DatabaseType::Yashandb), "SET TIMING ON");
    }

    #[test]
    fn oracle_like_current_statement_keeps_plsql_block_together() {
        let sql = "\
DECLARE
  v_exists_flag NUMBER;
BEGIN
  IF v_exists_flag = 0 THEN
    NULL;
  END IF;
END;
/
SELECT 1;";
        let cursor = sql[..sql.find("NULL").unwrap()].encode_utf16().count();
        let next_cursor = sql[..sql.find("SELECT 1").unwrap()].encode_utf16().count();

        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Oracle),
            "DECLARE\n  v_exists_flag NUMBER;\nBEGIN\n  IF v_exists_flag = 0 THEN\n    NULL;\n  END IF;\nEND;"
        );
        assert_eq!(find_statement_at_cursor_for_database(sql, next_cursor, DatabaseType::Oracle), "SELECT 1");
    }

    #[test]
    fn oracle_like_current_statement_keeps_nested_dml_plsql_block_together() {
        let sql = "\
DECLARE
  v_order_count NUMBER;
BEGIN
  SELECT COUNT(*) INTO v_order_count
  FROM \"DBX_TEST\".\"ORDERS_10K\";

  IF v_order_count = 0 THEN
    INSERT INTO \"DBX_TEST\".\"STORES\"
      (\"ID\", \"STORE_CODE\", \"STORE_NAME\", \"CITY\", \"OPENED_AT\")
    SELECT 10001, 'TEST_STORE_001', '测试门店', '上海', SYSDATE
    FROM DUAL
    WHERE NOT EXISTS (
      SELECT 1 FROM \"DBX_TEST\".\"STORES\" WHERE \"ID\" = 10001
    );

    INSERT INTO \"DBX_TEST\".\"PRODUCTS\"
      (\"ID\", \"SKU\", \"PRODUCT_NAME\", \"CATEGORY\", \"PRICE\")
    SELECT 10001, 'TEST_SKU_001', '测试商品', '测试分类', 99.90
    FROM DUAL
    WHERE NOT EXISTS (
      SELECT 1 FROM \"DBX_TEST\".\"PRODUCTS\" WHERE \"ID\" = 10001
    );

    INSERT INTO \"DBX_TEST\".\"ORDERS_10K\"
      (\"ID\", \"ORDER_NO\", \"STORE_ID\", \"PRODUCT_ID\", \"CUSTOMER_NAME\", \"QUANTITY\", \"AMOUNT\", \"ORDER_STATUS\", \"CREATED_AT\")
    SELECT 10001, 'TEST_ORDER_001', 10001, 10001, '测试客户', 2, 199.80, 'PAID', SYSDATE
    FROM DUAL
    WHERE NOT EXISTS (
      SELECT 1 FROM \"DBX_TEST\".\"ORDERS_10K\" WHERE \"ORDER_NO\" = 'TEST_ORDER_001'
    );

    COMMIT;
  END IF;
END;
/
SELECT 1;";
        let expected = sql.split("\n/").next().unwrap();
        let cursor = sql[..sql.find("ORDERS_10K").unwrap()].encode_utf16().count();
        let next_cursor = sql[..sql.find("SELECT 1;").unwrap()].encode_utf16().count();

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Oracle),
            vec![expected.to_string(), "SELECT 1".to_string()]
        );
        assert_eq!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Oracle), expected);
        assert_eq!(find_statement_at_cursor_for_database(sql, next_cursor, DatabaseType::Oracle), "SELECT 1");
    }

    #[test]
    fn oracle_like_split_keeps_transaction_begin_as_statement() {
        assert_eq!(
            split_sql_statements_for_database("BEGIN; INSERT INTO t VALUES (1); COMMIT;", DatabaseType::Gaussdb),
            vec!["BEGIN", "INSERT INTO t VALUES (1)", "COMMIT"]
        );
    }

    #[test]
    fn oracle_like_split_keeps_create_function_together() {
        let sql = "\
CREATE OR REPLACE FUNCTION number_tochar(nums VARCHAR(20))
RETURN VARCHAR(20)
AS
    res VARCHAR(20);
BEGIN
    RETURN '一';
END;
/
SELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Oracle),
            vec!["CREATE OR REPLACE FUNCTION number_tochar(nums VARCHAR(20))\nRETURN VARCHAR(20)\nAS\n    res VARCHAR(20);\nBEGIN\n    RETURN '一';\nEND;", "SELECT 1"]
        );
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Xugu),
            vec!["CREATE OR REPLACE FUNCTION number_tochar(nums VARCHAR(20))\nRETURN VARCHAR(20)\nAS\n    res VARCHAR(20);\nBEGIN\n    RETURN '一';\nEND;", "SELECT 1"]
        );
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Dameng),
            vec!["CREATE OR REPLACE FUNCTION number_tochar(nums VARCHAR(20))\nRETURN VARCHAR(20)\nAS\n    res VARCHAR(20);\nBEGIN\n    RETURN '一';\nEND;", "SELECT 1"]
        );
    }

    #[test]
    fn oracle_like_split_keeps_create_procedure_together() {
        let sql = "\
CREATE OR REPLACE PROCEDURE update_salary(p_id NUMBER, p_amount NUMBER)
AS
BEGIN
    UPDATE employees SET salary = salary + p_amount WHERE id = p_id;
    COMMIT;
END;
/
SELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Oracle),
            vec![
                "CREATE OR REPLACE PROCEDURE update_salary(p_id NUMBER, p_amount NUMBER)\nAS\nBEGIN\n    UPDATE employees SET salary = salary + p_amount WHERE id = p_id;\n    COMMIT;\nEND;",
                "SELECT 1"
            ]
        );
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Xugu),
            vec![
                "CREATE OR REPLACE PROCEDURE update_salary(p_id NUMBER, p_amount NUMBER)\nAS\nBEGIN\n    UPDATE employees SET salary = salary + p_amount WHERE id = p_id;\n    COMMIT;\nEND;",
                "SELECT 1"
            ]
        );
    }

    #[test]
    fn oracle_like_split_keeps_create_trigger_together() {
        let sql = "\
CREATE TRIGGER trg_audit
BEFORE INSERT ON employees
FOR EACH ROW
BEGIN
    INSERT INTO audit_log VALUES (:NEW.id, 'INSERT');
END;
/
SELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Oracle),
            vec![
                "CREATE TRIGGER trg_audit\nBEFORE INSERT ON employees\nFOR EACH ROW\nBEGIN\n    INSERT INTO audit_log VALUES (:NEW.id, 'INSERT');\nEND;",
                "SELECT 1"
            ]
        );
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Xugu),
            vec![
                "CREATE TRIGGER trg_audit\nBEFORE INSERT ON employees\nFOR EACH ROW\nBEGIN\n    INSERT INTO audit_log VALUES (:NEW.id, 'INSERT');\nEND;",
                "SELECT 1"
            ]
        );
    }

    #[test]
    fn yashandb_split_keeps_create_trigger_with_slash_delimiter_together() {
        let sql = "\
CREATE TRIGGER \"TB_SC_UPDATE_TIME_TRI\"
BEFORE UPDATE ON \"TB_SC\"
FOR EACH ROW
 BEGIN
   IF NOT UPDATING('UPDATE_TIME')  THEN
   \t\t:NEW.\"UPDATE_TIME\" := CURRENT_TIMESTAMP;
   END IF;
END;
/
SELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Yashandb),
            vec![
                "CREATE TRIGGER \"TB_SC_UPDATE_TIME_TRI\"\nBEFORE UPDATE ON \"TB_SC\"\nFOR EACH ROW\n BEGIN\n   IF NOT UPDATING('UPDATE_TIME')  THEN\n   \t\t:NEW.\"UPDATE_TIME\" := CURRENT_TIMESTAMP;\n   END IF;\nEND;",
                "SELECT 1"
            ]
        );
    }

    #[test]
    fn oracle_like_split_keeps_create_package_together() {
        let sql = "\
CREATE OR REPLACE PACKAGE pkg_utils AS
    FUNCTION get_version RETURN VARCHAR2;
    PROCEDURE log_message(msg VARCHAR2);
END pkg_utils;
/
SELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Oracle),
            vec![
                "CREATE OR REPLACE PACKAGE pkg_utils AS\n    FUNCTION get_version RETURN VARCHAR2;\n    PROCEDURE log_message(msg VARCHAR2);\nEND pkg_utils;",
                "SELECT 1"
            ]
        );
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Xugu),
            vec![
                "CREATE OR REPLACE PACKAGE pkg_utils AS\n    FUNCTION get_version RETURN VARCHAR2;\n    PROCEDURE log_message(msg VARCHAR2);\nEND pkg_utils;",
                "SELECT 1"
            ]
        );
    }

    #[test]
    fn opengauss_a_mode_split_keeps_create_package_together() {
        let sql = "CREATE OR REPLACE PACKAGE pkg_utils AS\n    FUNCTION get_version RETURN VARCHAR2;\n    PROCEDURE log_message(msg VARCHAR2);\nEND pkg_utils;\n/\nSELECT 1;";

        assert_eq!(
            super::split_sql_statements_for_database_with_compatibility(sql, DatabaseType::OpenGauss, Some("A")),
            vec![
                "CREATE OR REPLACE PACKAGE pkg_utils AS\n    FUNCTION get_version RETURN VARCHAR2;\n    PROCEDURE log_message(msg VARCHAR2);\nEND pkg_utils;",
                "SELECT 1"
            ]
        );
        assert_ne!(
            super::split_sql_statements_for_database_with_compatibility(sql, DatabaseType::OpenGauss, Some("PG")),
            super::split_sql_statements_for_database_with_compatibility(sql, DatabaseType::OpenGauss, Some("A"))
        );
    }

    #[test]
    fn xugu_split_keeps_create_package_body_together() {
        let sql = "\
CREATE OR REPLACE PACKAGE BODY dbx_pkg AS
    PROCEDURE ping AS
    BEGIN
        NULL;
    END ping;
END dbx_pkg;
/
SELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Xugu),
            vec![
                "CREATE OR REPLACE PACKAGE BODY dbx_pkg AS\n    PROCEDURE ping AS\n    BEGIN\n        NULL;\n    END ping;\nEND dbx_pkg;",
                "SELECT 1"
            ]
        );
    }

    #[test]
    fn xugu_split_keeps_routines_without_or_replace_together() {
        let cases = [
            "CREATE PROCEDURE dbx_proc_without_replace AS BEGIN NULL; END;",
            "CREATE FUNCTION dbx_func_without_replace RETURN INTEGER AS BEGIN RETURN 1; END;",
            "CREATE TRIGGER dbx_trigger_without_replace BEFORE INSERT ON dbx_events FOR EACH ROW BEGIN NULL; END;",
        ];

        for statement in cases {
            assert_eq!(
                split_sql_statements_for_database(&format!("{statement}\nSELECT 1;"), DatabaseType::Xugu),
                vec![statement.to_owned(), "SELECT 1".to_owned()],
                "failed for {statement}"
            );
        }
    }

    #[test]
    fn xugu_split_keeps_force_package_body_together() {
        let sql = "\
CREATE OR REPLACE FORCE PACKAGE BODY dbx_pkg AS
    PROCEDURE ping AS
    BEGIN
        NULL;
    END ping;
END dbx_pkg;
SELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Xugu),
            vec![
                "CREATE OR REPLACE FORCE PACKAGE BODY dbx_pkg AS\n    PROCEDURE ping AS\n    BEGIN\n        NULL;\n    END ping;\nEND dbx_pkg;",
                "SELECT 1"
            ]
        );
        assert_eq!(
            split_sql_statements_for_database(
                "CREATE OR REPLACE NOFORCE PACKAGE BODY dbx_pkg AS\n    PROCEDURE ping AS\n    BEGIN\n        NULL;\n    END ping;\nEND dbx_pkg;\nSELECT 1;",
                DatabaseType::Xugu
            ),
            vec![
                "CREATE OR REPLACE NOFORCE PACKAGE BODY dbx_pkg AS\n    PROCEDURE ping AS\n    BEGIN\n        NULL;\n    END ping;\nEND dbx_pkg;",
                "SELECT 1"
            ]
        );
        assert_eq!(
            split_sql_statements_for_database(
                "CREATE PACKAGE BODY dbx_pkg_without_replace AS\n    PROCEDURE ping AS\n    BEGIN\n        NULL;\n    END ping;\nEND dbx_pkg_without_replace;\nSELECT 1;",
                DatabaseType::Xugu
            ),
            vec![
                "CREATE PACKAGE BODY dbx_pkg_without_replace AS\n    PROCEDURE ping AS\n    BEGIN\n        NULL;\n    END ping;\nEND dbx_pkg_without_replace;",
                "SELECT 1"
            ]
        );
    }

    #[test]
    fn xugu_split_package_spec_without_slash_does_not_consume_following_sql() {
        let sql = "\
CREATE OR REPLACE PACKAGE pkg_utils AS
    FUNCTION get_version RETURN VARCHAR2;
    PROCEDURE log_message(msg VARCHAR2);
END pkg_utils;
SELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Xugu),
            vec![
                "CREATE OR REPLACE PACKAGE pkg_utils AS\n    FUNCTION get_version RETURN VARCHAR2;\n    PROCEDURE log_message(msg VARCHAR2);\nEND pkg_utils;",
                "SELECT 1"
            ]
        );
        assert_eq!(
            split_sql_statements_for_database(
                "CREATE OR REPLACE PACKAGE pkg_utils AS\n    FUNCTION get_version RETURN VARCHAR2;\n    PROCEDURE log_message(msg VARCHAR2);\nEND pkg_utils;\n/\nSELECT 1;",
                DatabaseType::Xugu
            ),
            vec![
                "CREATE OR REPLACE PACKAGE pkg_utils AS\n    FUNCTION get_version RETURN VARCHAR2;\n    PROCEDURE log_message(msg VARCHAR2);\nEND pkg_utils;",
                "SELECT 1"
            ]
        );
        assert_eq!(
            split_sql_statements_for_database(
                "CREATE OR REPLACE FORCE PACKAGE pkg_utils AS\n    PROCEDURE ping;\nEND pkg_utils;\nSELECT 1;",
                DatabaseType::Xugu
            ),
            vec!["CREATE OR REPLACE FORCE PACKAGE pkg_utils AS\n    PROCEDURE ping;\nEND pkg_utils;", "SELECT 1"]
        );
        assert_eq!(
            split_sql_statements_for_database(
                "CREATE PACKAGE pkg_utils_without_replace AS\n    PROCEDURE ping;\nEND pkg_utils_without_replace;\nSELECT 1;",
                DatabaseType::Xugu
            ),
            vec![
                "CREATE PACKAGE pkg_utils_without_replace AS\n    PROCEDURE ping;\nEND pkg_utils_without_replace;",
                "SELECT 1"
            ]
        );
    }

    #[test]
    fn oracle_like_split_declaration_only_package_body_before_following_dml() {
        let package_body = "CREATE OR REPLACE PACKAGE BODY packageName IS\nnull;\nEND packageName;";
        assert_eq!(
            split_sql_statements_for_database(&format!("{package_body}\nSELECT * FROM goods;"), DatabaseType::Oracle),
            vec![package_body, "SELECT * FROM goods"]
        );
        assert_eq!(
            split_sql_statements_for_database(
                &format!("{package_body}\n/\nSELECT * FROM goods;"),
                DatabaseType::Oracle
            ),
            vec![package_body, "SELECT * FROM goods"]
        );
    }

    #[test]
    fn oracle_like_split_large_package_body_in_linear_time() {
        // Every inner `;` used to re-tokenize the whole body so far, so a few hundred KB
        // DM8 package body spent minutes in the splitter before reaching the server (#13450).
        let routines = (0..300)
            .map(|i| {
                format!(
                    "  PROCEDURE p{i}(p_id INT) IS\n    v_name VARCHAR2(100) := 'x;y';\n  BEGIN\n    IF p_id > 0 THEN\n      INSERT INTO orders VALUES (p_id);\n    END IF;\n    FOR r IN (SELECT id FROM orders WHERE id = p_id) LOOP\n      UPDATE orders SET name = v_name WHERE id = r.id;\n    END LOOP;\n  END p{i};\n"
                )
            })
            .collect::<String>();
        let package_body = format!("CREATE OR REPLACE PACKAGE BODY pkg_orders AS\n{routines}END pkg_orders;");
        let sql = format!("{package_body}\nSELECT 1 FROM dual;");

        let started = std::time::Instant::now();
        let statements = split_sql_statements_for_database(&sql, DatabaseType::Dameng);
        let cursor_statement = find_statement_at_cursor_for_database(&sql, 1, DatabaseType::Dameng);
        let elapsed = started.elapsed();

        assert_eq!(statements, vec![package_body.as_str(), "SELECT 1 FROM dual"]);
        assert_eq!(cursor_statement, package_body);
        assert!(elapsed < std::time::Duration::from_secs(2), "splitting took {elapsed:?}");
    }

    #[test]
    fn xugu_split_keeps_create_type_body_together() {
        let sql = "\
CREATE OR REPLACE TYPE BODY obj_t AS
    MEMBER PROCEDURE ping IS
    BEGIN
        NULL;
    END;
END;
SELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Xugu),
            vec![
                "CREATE OR REPLACE TYPE BODY obj_t AS\n    MEMBER PROCEDURE ping IS\n    BEGIN\n        NULL;\n    END;\nEND;",
                "SELECT 1"
            ]
        );
        assert_eq!(
            split_sql_statements_for_database(
                "CREATE TYPE BODY obj_t_without_replace AS\n    MEMBER PROCEDURE ping IS\n    BEGIN\n        NULL;\n    END;\nEND;\nSELECT 1;",
                DatabaseType::Xugu
            ),
            vec![
                "CREATE TYPE BODY obj_t_without_replace AS\n    MEMBER PROCEDURE ping IS\n    BEGIN\n        NULL;\n    END;\nEND;",
                "SELECT 1"
            ]
        );
    }

    #[test]
    fn xugu_split_plain_create_type_object_on_semicolon() {
        // Plain CREATE TYPE ends with ");" and must not wait for a nonexistent outer END.
        let sql = "CREATE OR REPLACE TYPE address_t AS OBJECT (id INT);\nSELECT 1;";
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Xugu),
            vec!["CREATE OR REPLACE TYPE address_t AS OBJECT (id INT)", "SELECT 1"]
        );
        assert_eq!(
            split_sql_statements_for_database(
                "CREATE TYPE address_t_without_replace AS OBJECT (id INT);\nSELECT 1;",
                DatabaseType::Xugu
            ),
            vec!["CREATE TYPE address_t_without_replace AS OBJECT (id INT)", "SELECT 1"]
        );
    }

    #[test]
    fn oracle_like_split_keeps_case_expressions_inside_routines() {
        let function = "CREATE OR REPLACE FUNCTION dbx_case_expr RETURN NUMBER AS\nBEGIN\n  RETURN CASE WHEN 1 = 1 THEN CASE WHEN 2 = 2 THEN 1 ELSE 2 END ELSE 0 END;\nEND;\nSELECT 1;";
        let procedure = "CREATE OR REPLACE PROCEDURE dbx_case_statement AS\nBEGIN\n  CASE WHEN 1 = 1 THEN NULL; ELSE NULL; END CASE;\nEND;\nSELECT 1;";

        for database in [DatabaseType::Xugu, DatabaseType::Oracle] {
            assert_eq!(
                split_sql_statements_for_database(function, database),
                vec![
                    "CREATE OR REPLACE FUNCTION dbx_case_expr RETURN NUMBER AS\nBEGIN\n  RETURN CASE WHEN 1 = 1 THEN CASE WHEN 2 = 2 THEN 1 ELSE 2 END ELSE 0 END;\nEND;",
                    "SELECT 1"
                ]
            );
            assert_eq!(
                split_sql_statements_for_database(procedure, database),
                vec![
                    "CREATE OR REPLACE PROCEDURE dbx_case_statement AS\nBEGIN\n  CASE WHEN 1 = 1 THEN NULL; ELSE NULL; END CASE;\nEND;",
                    "SELECT 1"
                ]
            );
        }
    }

    #[test]
    fn oracle_like_split_keeps_decode_consecutive_case_expressions_inside_procedure() {
        // Punctuation between `end` and the next `case` must not look like PL/SQL `END CASE`,
        // or CREATE PROCEDURE is truncated at the INSERT terminator (OceanBase OBE-00900 near insert).
        let procedure = "\
CREATE OR REPLACE PROCEDURE dm.sp_demo IS
BEGIN
  INSERT INTO t(c)
  SELECT decode(
    company_no,
    'A', (case when x = 1 then 'one' else 'other' end),
    'B', (case when y = 2 then 'two' else 'other' end)
  ) as business_type_name
  FROM src;
  COMMIT;
EXCEPTION
  WHEN OTHERS THEN
    NULL;
END sp_demo;";

        for database in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle] {
            assert_eq!(split_sql_statements_for_database(procedure, database), vec![procedure.to_string()]);
        }
    }

    #[test]
    fn oracle_like_split_ignores_end_tokens_inside_q_quoted_strings() {
        let sql = "\
BEGIN
    v_text := q'[not really END;]';
    NULL;
END;
SELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Oracle),
            vec!["BEGIN\n    v_text := q'[not really END;]';\n    NULL;\nEND;", "SELECT 1"]
        );
    }

    #[test]
    fn oracle_plsql_tokenizer_falls_back_when_sqlparser_rejects_partial_literals() {
        let sql = "\
BEGIN
    NULL;
    v_text := 'partial";
        let tokens = super::oracle_plsql_tokens(sql);

        assert!(tokens.iter().any(|token| token.is_word("BEGIN")));
        assert!(tokens.iter().any(super::OraclePlSqlToken::is_semicolon));
    }

    #[test]
    fn oracle_like_split_does_not_affect_create_table() {
        let sql = "\
CREATE TABLE users (id NUMBER PRIMARY KEY, name VARCHAR2(100));
CREATE OR REPLACE VIEW v_users AS SELECT id, name FROM users;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Oracle),
            vec![
                "CREATE TABLE users (id NUMBER PRIMARY KEY, name VARCHAR2(100))",
                "CREATE OR REPLACE VIEW v_users AS SELECT id, name FROM users"
            ]
        );
    }

    #[test]
    fn oracle_like_split_does_not_treat_backslash_as_quote_escape() {
        let sql = "SELECT TO_CLOB('a\\') || TO_CLOB('n};\\n}') FROM dual;\nSELECT 2 FROM dual;";
        for db_type in [
            DatabaseType::OceanbaseOracle,
            DatabaseType::Oracle,
            DatabaseType::Dameng,
            DatabaseType::Yashandb,
            DatabaseType::Oscar,
        ] {
            assert_eq!(
                split_sql_statements_for_database(sql, db_type),
                vec!["SELECT TO_CLOB('a\\') || TO_CLOB('n};\\n}') FROM dual", "SELECT 2 FROM dual"],
                "{db_type:?}"
            );
        }
    }

    #[test]
    fn finds_statement_at_cursor() {
        let sql = "SELECT 1; SELECT 2";

        assert_eq!(super::find_statement_at_cursor(sql, 3), "SELECT 1");
        assert_eq!(super::find_statement_at_cursor(sql, 12), "SELECT 2");
        assert_eq!(super::find_statement_at_cursor(sql, 18), "SELECT 2");
    }

    #[test]
    fn finds_statement_at_cursor_after_unicode_comment() {
        let sql = "-- 判断字段是否存在\nSELECT 1; SELECT 2";
        let cursor_byte = sql.find("SELECT 2").unwrap();
        let cursor = sql[..cursor_byte].encode_utf16().count();

        assert_eq!(super::find_statement_at_cursor(sql, cursor), "SELECT 2");
    }

    #[test]
    fn finds_statement_at_cursor_after_semicolon_with_blank_line_stays_on_previous_statement() {
        let sql = "SELECT 1;\n\nSELECT 2;";
        let cursor = sql[..sql.find(';').unwrap() + 1].encode_utf16().count();
        assert_eq!(super::find_statement_at_cursor(sql, cursor), "SELECT 1");
    }

    #[test]
    fn finds_statement_at_cursor_after_semicolon_same_line_moves_to_next_statement() {
        let sql = "SELECT 1; SELECT 2;";
        let cursor = sql[..sql.find("SELECT 2").unwrap()].encode_utf16().count();

        assert_eq!(super::find_statement_at_cursor(sql, cursor), "SELECT 2");
    }

    #[test]
    fn finds_statement_at_cursor_after_double_blank_line_without_semicolon() {
        let sql = "SELECT * FROM old_table\n\n\nCREATE VIEW v AS SELECT 1";
        let cursor = sql[..sql.find("CREATE VIEW").unwrap()].encode_utf16().count();

        assert_eq!(super::find_statement_at_cursor(sql, cursor), "CREATE VIEW v AS SELECT 1");
    }

    #[test]
    fn keeps_reported_postgres_upsert_set_together_across_blank_lines() {
        let sql = "INSERT INTO public.data_test\n VALUES ('1')\n ON CONFLICT (test)\n\n\n   SET test = '2';";
        let cursor = sql[..sql.find("SET test").unwrap() + 2].encode_utf16().count();

        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Postgres),
            "INSERT INTO public.data_test\n VALUES ('1')\n ON CONFLICT (test)\n\n\n   SET test = '2'"
        );
    }

    #[test]
    fn keeps_postgres_do_update_set_together_across_blank_lines() {
        let sql =
            "INSERT INTO users (id, name)\nVALUES (1, 'A')\nON CONFLICT (id) DO UPDATE\n\n\nSET name = excluded.name;";
        let cursor = sql[..sql.find("SET name").unwrap() + 2].encode_utf16().count();

        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Postgres),
            "INSERT INTO users (id, name)\nVALUES (1, 'A')\nON CONFLICT (id) DO UPDATE\n\n\nSET name = excluded.name"
        );
    }

    #[test]
    fn keeps_postgres_do_update_set_with_predicate_identifiers_across_blank_lines() {
        let sql = "INSERT INTO users (id, name)\nVALUES (1, 'A')\nON CONFLICT (id) WHERE set IS TRUE DO UPDATE\n\n\nSET name = excluded.name;";
        let cursor = sql[..sql.find("SET name").unwrap() + 2].encode_utf16().count();

        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Postgres),
            "INSERT INTO users (id, name)\nVALUES (1, 'A')\nON CONFLICT (id) WHERE set IS TRUE DO UPDATE\n\n\nSET name = excluded.name"
        );
    }

    #[test]
    fn keeps_set_continuation_when_conflict_predicate_ends_with_do_identifier() {
        // A `DO` line is only a soft statement keyword for HANA script blocks, so in this
        // splitter the conflict predicate's trailing `do` identifier can only strand a
        // `SET`/`UPDATE` line (#17212).
        let set_continuation = "INSERT INTO t (a, b)\nVALUES (1, 2)\nON CONFLICT (id) WHERE x = do\n\n\nSET a = 2;";
        let cursor = set_continuation[..set_continuation.find("SET a").unwrap() + 2].encode_utf16().count();
        assert_eq!(
            find_statement_at_cursor_for_database(set_continuation, cursor, DatabaseType::Postgres),
            set_continuation.trim_end_matches(';')
        );

        // A trailing identifier followed by a real `DO` clause keyword still opens the
        // action clause: `WHERE do` + `DO` + line-start `UPDATE SET ...` stays one statement.
        let do_update_next_line =
            "INSERT INTO t (a, b)\nVALUES (1, 2)\nON CONFLICT (id) WHERE x = do DO\n\n\nUPDATE SET a = excluded.a;";
        let cursor = do_update_next_line[..do_update_next_line.find("UPDATE SET").unwrap() + 2].encode_utf16().count();
        assert_eq!(
            find_statement_at_cursor_for_database(do_update_next_line, cursor, DatabaseType::Postgres),
            do_update_next_line.trim_end_matches(';')
        );
    }

    #[test]
    fn keeps_set_continuation_when_conflict_predicate_has_set_identifier() {
        let reported = "INSERT INTO t (a, b)\nVALUES (1, 2)\nON CONFLICT (id) WHERE x = set\n\n\nSET a = 2;";
        let cursor = reported[..reported.find("SET a").unwrap() + 2].encode_utf16().count();
        assert_eq!(
            find_statement_at_cursor_for_database(reported, cursor, DatabaseType::Postgres),
            reported.trim_end_matches(';')
        );

        let predicate = "INSERT INTO t (a, b)\nVALUES (1, 2)\nON CONFLICT (id) WHERE set IS TRUE\n\n\nSET a = 2;";
        let cursor = predicate[..predicate.find("SET a").unwrap() + 2].encode_utf16().count();
        assert_eq!(
            find_statement_at_cursor_for_database(predicate, cursor, DatabaseType::Postgres),
            predicate.trim_end_matches(';')
        );

        // A `SET` that already opened its assignment still ends the statement.
        let split = "INSERT INTO t (a, b)\nVALUES (1, 2)\nON CONFLICT (id) DO UPDATE SET a = excluded.a\n\n\nSET statement_timeout = 0;";
        let cursor = split[..split.find("SET statement_timeout").unwrap() + 2].encode_utf16().count();
        assert_eq!(
            find_statement_at_cursor_for_database(split, cursor, DatabaseType::Postgres),
            "SET statement_timeout = 0"
        );
    }

    #[test]
    fn statement_split_counts_match_the_shared_frontend_parity_fixture() {
        // `apps/desktop/src/lib/__tests__/sql/sqlStatementRanges.spec.ts` asserts
        // `executableStatementRanges(...).length` for the same fixture, so a change on
        // either side cannot drift apart silently. The cases are PostgreSQL-shaped.
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../tests/fixtures/sql_split_parity.json")).unwrap();
        let options = SqlParsingOptions::for_database_type(DatabaseType::Postgres);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let sql = case["sql"].as_str().unwrap();
            let expected = case["statements"].as_u64().unwrap() as usize;
            let count: usize = split_sql_statement_ranges_with_options(sql, options)
                .iter()
                .map(|statement| split_statement_range_at_blank_lines(sql, statement, options).len())
                .sum();
            assert_eq!(count, expected, "{name}: {sql}");
        }
    }

    #[test]
    fn splits_the_next_set_statement_after_a_numeric_or_dollar_assignment_target() {
        // The keyword token scan stops at digits and `$`, while the frontend word scan
        // accepts `[\w$]*`; `SET col1 = ...` must still open the clause (#17212).
        let numeric = "INSERT INTO t (a, b)\nVALUES (1, 2)\nON CONFLICT (id) SET col1 = excluded.col1\n\n\nSET statement_timeout = 0;";
        let cursor = numeric[..numeric.find("SET statement_timeout").unwrap() + 2].encode_utf16().count();
        assert_eq!(
            find_statement_at_cursor_for_database(numeric, cursor, DatabaseType::Postgres),
            "SET statement_timeout = 0"
        );

        let dollar = "INSERT INTO t (a, b)\nVALUES (1, 2)\nON CONFLICT (id) SET total$ = excluded.total$\n\n\nSET statement_timeout = 0;";
        let cursor = dollar[..dollar.find("SET statement_timeout").unwrap() + 2].encode_utf16().count();
        assert_eq!(
            find_statement_at_cursor_for_database(dollar, cursor, DatabaseType::Postgres),
            "SET statement_timeout = 0"
        );
    }

    #[test]
    fn keeps_mysql_duplicate_key_update_together_across_blank_lines() {
        let sql = "INSERT INTO users (id, name)\nVALUES (1, 'A')\nON DUPLICATE KEY\n\n\nUPDATE name = 'A';";
        let cursor = sql[..sql.find("UPDATE name").unwrap() + 2].encode_utf16().count();

        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Mysql),
            "INSERT INTO users (id, name)\nVALUES (1, 'A')\nON DUPLICATE KEY\n\n\nUPDATE name = 'A'"
        );
    }

    #[test]
    fn still_splits_set_statement_after_postgres_do_nothing_across_blank_lines() {
        let sql = "INSERT INTO users (id) VALUES (1) ON CONFLICT (id) DO NOTHING\n\n\nSET statement_timeout = 0;";
        let cursor = sql[..sql.find("SET statement_timeout").unwrap() + 2].encode_utf16().count();

        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Postgres),
            "SET statement_timeout = 0"
        );
    }

    #[test]
    fn keeps_create_view_statement_together_across_double_blank_line() {
        let sql = "CREATE VIEW v AS\n\n\nSELECT 1";
        let cursor = sql[..sql.find("SELECT 1").unwrap()].encode_utf16().count();

        assert_eq!(super::find_statement_at_cursor(sql, cursor), "CREATE VIEW v AS\n\n\nSELECT 1");
    }

    #[test]
    fn finds_statement_with_dollar_quote() {
        let sql = "SELECT $$a;b$$; SELECT 2";

        assert_eq!(super::find_statement_at_cursor(sql, 3), "SELECT $$a;b$$");
        assert_eq!(super::find_statement_at_cursor(sql, 17), "SELECT 2");
    }

    #[test]
    fn finds_statement_with_custom_delimiter() {
        let sql = "\
DELIMITER //
CREATE PROCEDURE foo()
BEGIN
  SELECT 1;
END //
DELIMITER ;
SELECT 2;";
        let cursor = sql.find("SELECT 1").unwrap();
        let next_cursor = sql.rfind("SELECT 2").unwrap();

        assert_eq!(super::find_statement_at_cursor(sql, cursor), "CREATE PROCEDURE foo()\nBEGIN\n  SELECT 1;\nEND");
        assert_eq!(super::find_statement_at_cursor(sql, next_cursor), "SELECT 2");
    }

    #[test]
    fn sqlserver_current_statement_keeps_procedure_batch_with_inner_semicolons() {
        let sql = "\
CREATE OR ALTER PROCEDURE dbo.usp_demo
AS
BEGIN
  SELECT 1;
  SELECT 2;
END
GO
SELECT 3;";
        let cursor = sql[..sql.find("SELECT 2").unwrap()].encode_utf16().count();
        let next_cursor = sql[..sql.rfind("SELECT 3").unwrap()].encode_utf16().count();

        assert_eq!(
            super::find_statement_at_cursor_for_database(sql, cursor, DatabaseType::SqlServer),
            "CREATE OR ALTER PROCEDURE dbo.usp_demo\nAS\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND"
        );
        assert_eq!(super::find_statement_at_cursor_for_database(sql, next_cursor, DatabaseType::SqlServer), "SELECT 3");
    }

    #[test]
    fn sqlserver_current_statement_keeps_alter_procedure_batch() {
        let sql = "\
ALTER PROC dbo.usp_demo
AS
BEGIN
  UPDATE dbo.users SET name = name;
END";
        let cursor = sql[..sql.find("UPDATE").unwrap()].encode_utf16().count();

        assert_eq!(
            super::find_statement_at_cursor_for_database(sql, cursor, DatabaseType::SqlServer),
            "ALTER PROC dbo.usp_demo\nAS\nBEGIN\n  UPDATE dbo.users SET name = name;\nEND"
        );
    }

    #[test]
    fn sqlserver_current_statement_keeps_if_else_control_flow_batch() {
        let sql = "\
IF EXISTS (SELECT 1 FROM ::fn_listextendedproperty('MS_Description','USER','dbo','TABLE','Categories','COLUMN','CategoryID'))
BEGIN
  EXEC sp_updateextendedproperty @name=N'MS_Description', @value=N'test', @level0type=N'USER', @level0name=N'dbo', @level1type=N'TABLE', @level1name=N'Categories', @level2type=N'COLUMN', @level2name=N'CategoryID'
END
ELSE
BEGIN
  EXEC sp_addextendedproperty @name=N'MS_Description', @value=N'test', @level0type=N'USER', @level0name=N'dbo', @level1type=N'TABLE', @level1name=N'Categories', @level2type=N'COLUMN', @level2name=N'CategoryID'
END";
        let update_cursor = sql[..sql.find("sp_updateextendedproperty").unwrap()].encode_utf16().count();
        let add_cursor = sql[..sql.find("sp_addextendedproperty").unwrap()].encode_utf16().count();

        assert_eq!(super::find_statement_at_cursor_for_database(sql, update_cursor, DatabaseType::SqlServer), sql);
        assert_eq!(super::find_statement_at_cursor_for_database(sql, add_cursor, DatabaseType::SqlServer), sql);
    }

    // #13051: a top-level BEGIN TRY ... END TRY BEGIN CATCH ... END CATCH
    // script is one batch, the same as an IF/ELSE control-flow batch.
    #[test]
    fn sqlserver_current_statement_keeps_top_level_try_catch_batch() {
        let sql = "\
BEGIN TRY
    BEGIN TRANSACTION;
    UPDATE dbo.Documents SET Deleted = 0 WHERE Deleted = 1;
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH";
        let update_cursor = sql[..sql.find("UPDATE dbo.Documents").unwrap()].encode_utf16().count();
        let rollback_cursor = sql[..sql.find("ROLLBACK").unwrap()].encode_utf16().count();

        assert_eq!(super::find_statement_at_cursor_for_database(sql, update_cursor, DatabaseType::SqlServer), sql);
        assert_eq!(super::find_statement_at_cursor_for_database(sql, rollback_cursor, DatabaseType::SqlServer), sql);
    }

    #[test]
    fn sqlserver_current_statement_keeps_top_level_plain_begin_block() {
        let sql = "BEGIN\n  SELECT 1;\n  SELECT 2;\nEND";
        let cursor = sql[..sql.find("SELECT 2").unwrap()].encode_utf16().count();

        assert_eq!(super::find_statement_at_cursor_for_database(sql, cursor, DatabaseType::SqlServer), sql);
    }

    #[test]
    fn sqlserver_current_statement_still_splits_begin_transaction_batches() {
        let sql = "BEGIN TRANSACTION;\nUPDATE dbo.T SET x = 1;\nCOMMIT;";
        let cursor = sql[..sql.find("UPDATE").unwrap()].encode_utf16().count();

        assert_eq!(
            super::find_statement_at_cursor_for_database(sql, cursor, DatabaseType::SqlServer),
            "UPDATE dbo.T SET x = 1"
        );
    }

    #[test]
    fn sqlserver_current_statement_still_splits_bare_semicolon_begin_transaction() {
        // #17411: `BEGIN;` at a statement boundary stays a transaction, the
        // same as the splitter decides, so cursor lookup returns the statement
        // under the cursor rather than the whole batch.
        let sql = "BEGIN;\nSELECT 1;\nCOMMIT;";
        let cursor = sql[..sql.find("SELECT 1").unwrap()].encode_utf16().count();
        assert_eq!(super::find_statement_at_cursor_for_database(sql, cursor, DatabaseType::SqlServer), "SELECT 1");

        let sql = "BEGIN\n;SELECT 1;\nEND";
        let cursor = sql[..sql.find("SELECT 1").unwrap()].encode_utf16().count();
        assert_eq!(super::find_statement_at_cursor_for_database(sql, cursor, DatabaseType::SqlServer), "SELECT 1");
    }

    #[test]
    fn sqlserver_current_statement_keeps_a_module_body_whose_begin_is_followed_by_semicolons() {
        let sql = "CREATE PROCEDURE p AS\nbegin\n\t;exec('select 1')\n;end;";
        let cursor = sql[..sql.find("exec").unwrap()].encode_utf16().count();
        assert_eq!(super::find_statement_at_cursor_for_database(sql, cursor, DatabaseType::SqlServer), sql);
    }

    // #13051: the reported script begins with `SET XACT_ABORT ON;`, so the batch
    // does not start with the block. The statement at the cursor is still found
    // by the enclosing top-level BEGIN TRY ... END CATCH block instead of being
    // `;`-split into a lone `BEGIN TRANSACTION`.
    #[test]
    fn sqlserver_current_statement_keeps_try_catch_after_leading_statement() {
        let sql = "\
SET XACT_ABORT ON;

BEGIN TRY
    BEGIN TRANSACTION;

    UPDATE [dbo].[Documents]
    SET [Deleted] = 0
    WHERE [Deleted] = 1;

    DECLARE @Updated int = @@ROWCOUNT;

    IF EXISTS (SELECT 1 FROM [dbo].[Documents] WHERE [Deleted] = 1)
        THROW 50001, N'Rows with Deleted = 1 still exist.', 1;

    COMMIT TRANSACTION;

    SELECT N'OK' AS Result, @Updated AS RowsUpdated;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;";
        let block = sql[sql.find("BEGIN TRY").unwrap()..].trim_end_matches(';');
        let transaction_cursor = sql[..sql.find("BEGIN TRANSACTION").unwrap()].encode_utf16().count();
        let update_cursor = sql[..sql.find("UPDATE [dbo].[Documents]").unwrap()].encode_utf16().count();
        let catch_cursor = sql[..sql.find("BEGIN CATCH").unwrap()].encode_utf16().count();
        let rollback_cursor = sql[..sql.find("ROLLBACK").unwrap()].encode_utf16().count();

        assert_eq!(
            super::find_statement_at_cursor_for_database(sql, transaction_cursor, DatabaseType::SqlServer),
            block
        );
        assert_eq!(super::find_statement_at_cursor_for_database(sql, update_cursor, DatabaseType::SqlServer), block);
        assert_eq!(super::find_statement_at_cursor_for_database(sql, catch_cursor, DatabaseType::SqlServer), block);
        assert_eq!(super::find_statement_at_cursor_for_database(sql, rollback_cursor, DatabaseType::SqlServer), block);
    }

    // The block boundary must not be capped by a token budget: a block whose
    // END is far past the first words still keeps every statement inside it.
    #[test]
    fn sqlserver_current_statement_keeps_long_top_level_block() {
        let body = (0..200).map(|index| format!("    SELECT {index};")).collect::<Vec<_>>().join("\n");
        let sql = format!("SET XACT_ABORT ON;\nBEGIN\n{body}\nEND");
        let cursor = sql[..sql.find("SELECT 199").unwrap()].encode_utf16().count();
        let block = &sql[sql.find("BEGIN").unwrap()..];

        assert_eq!(super::find_statement_at_cursor_for_database(&sql, cursor, DatabaseType::SqlServer), block);

        let plain = format!("BEGIN\n{body}\nEND");
        let cursor = plain[..plain.find("SELECT 199").unwrap()].encode_utf16().count();

        assert_eq!(super::find_statement_at_cursor_for_database(&plain, cursor, DatabaseType::SqlServer), plain);
    }

    #[test]
    fn mysql_hash_comments_split_statements_per_issue_428() {
        let sql = "SELECT 1; # mysql comment\n\nSELECT 2 # trailing comment";
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Mysql),
            vec!["SELECT 1", "# mysql comment\n\nSELECT 2 # trailing comment"]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_keeps_declare_variable_batch_whole() {
        let sql = "SET NOCOUNT ON;\nDECLARE @SerialNumber nvarchar(128)=N'HT#1';\nSELECT id FROM a WHERE sn=@SerialNumber;\nSELECT id FROM b WHERE sn=@SerialNumber;";
        let statements = split_sql_statements_for_database(sql, DatabaseType::SqlServer);
        assert_eq!(statements.len(), 2, "{statements:?}");
        assert_eq!(statements[0], "SET NOCOUNT ON");
        assert!(statements[1].starts_with("DECLARE @SerialNumber"), "{statements:?}");
        assert!(statements[1].contains("SELECT id FROM a WHERE sn=@SerialNumber"), "{statements:?}");
        assert!(statements[1].contains("SELECT id FROM b WHERE sn=@SerialNumber"), "{statements:?}");

        let cursor = sql[..sql.find("SELECT id FROM b").unwrap()].encode_utf16().count();
        let statement = find_statement_at_cursor_for_database(sql, cursor, DatabaseType::SqlServer);
        assert!(statement.contains("DECLARE @SerialNumber"), "{statement}");
        assert!(statement.contains("SELECT id FROM b WHERE sn=@SerialNumber"), "{statement}");
        let set_cursor = sql[..sql.find("SET NOCOUNT").unwrap()].encode_utf16().count();
        assert_eq!(find_statement_at_cursor_for_database(sql, set_cursor, DatabaseType::SqlServer), "SET NOCOUNT ON");

        let blank_line_sql = "DECLARE @x INT = 1;\n\n\nSELECT @x;";
        assert_eq!(split_sql_statements_for_database(blank_line_sql, DatabaseType::SqlServer), vec![blank_line_sql]);
        let blank_cursor = blank_line_sql[..blank_line_sql.find("SELECT @x").unwrap()].encode_utf16().count();
        let blank_statement =
            find_statement_at_cursor_for_database(blank_line_sql, blank_cursor, DatabaseType::SqlServer);
        assert!(blank_statement.contains("DECLARE @x INT = 1"), "{blank_statement}");
        assert!(blank_statement.contains("SELECT @x"), "{blank_statement}");

        let go_sql = "DECLARE @x INT = 1;\nSELECT @x;\nGO\nDELETE FROM t;";
        let go_statements = split_sql_statements_for_database(go_sql, DatabaseType::SqlServer);
        assert_eq!(go_statements.len(), 2, "{go_statements:?}");
        assert!(go_statements[0].contains("DECLARE @x INT = 1"), "{go_statements:?}");
        assert!(go_statements[0].contains("SELECT @x"), "{go_statements:?}");
        assert!(go_statements[1].contains("DELETE FROM t"), "{go_statements:?}");
        assert!(
            !go_statements.iter().any(|statement| statement
                .split_whitespace()
                .next()
                .is_some_and(|first| first.eq_ignore_ascii_case("go"))),
            "{go_statements:?}"
        );

        let trailing_go_sql = "SELECT 1\nGO";
        assert_eq!(split_sql_statements_for_database(trailing_go_sql, DatabaseType::SqlServer), vec!["SELECT 1"]);

        let unicode_block_sql = "SET NOCOUNT ON\n-- 中文注释\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND";
        let unicode_cursor = unicode_block_sql[..unicode_block_sql.find("SELECT 1").unwrap()].encode_utf16().count();
        let unicode_statement =
            find_statement_at_cursor_for_database(unicode_block_sql, unicode_cursor, DatabaseType::SqlServer);
        assert!(unicode_statement.contains("BEGIN"), "{unicode_statement}");
        assert!(unicode_statement.contains("SELECT 2"), "{unicode_statement}");

        let eof_sql = "SELECT 1;\nGO\nSELECT 2;\n";
        let eof_cursor = eof_sql.encode_utf16().count();
        assert_eq!(find_statement_at_cursor_for_database(eof_sql, eof_cursor, DatabaseType::SqlServer), "SELECT 2;");
    }

    #[test]
    fn sqlserver_statement_splitter_does_not_treat_prefixed_identifiers_as_declare() {
        let sql = "SELECT 1 /* outer /* inner */ DECLARE @x int */; SELECT 2;";
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["SELECT 1 /* outer /* inner */ DECLARE @x int */", "SELECT 2"]
        );

        let sql = "SELECT @declare FROM t; SELECT #declare FROM t2;";
        let statements = split_sql_statements_for_database(sql, DatabaseType::SqlServer);
        assert_eq!(statements, vec!["SELECT @declare FROM t", "SELECT #declare FROM t2"]);

        let sql = "SELECT @declare FROM t; SELECT 2;";
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["SELECT @declare FROM t", "SELECT 2"]
        );
    }

    #[test]
    fn sqlserver_streamed_declare_scope_respects_bracket_identifiers_and_chunked_go() {
        let first = "DECLARE @x int = 1;\nSELECT @x AS [a\nGO\nb];";
        let sql = format!("{first}\nGO\nSELECT 2;");
        let options = SqlParsingOptions::for_database_type(DatabaseType::SqlServer);
        let ranges = split_sql_statement_ranges_with_options(&sql, options);
        assert_eq!(ranges.iter().map(|range| range.text.as_str()).collect::<Vec<_>>(), [first, "SELECT 2"]);

        let mut splitter = SqlStatementSplitter::with_options(options);
        assert!(splitter.push_chunk(&format!("{first}\nG")).is_empty());
        let mut streamed = splitter.push_chunk("O\nSELECT 2;");
        streamed.extend(splitter.finish());
        assert_eq!(streamed, [first, "SELECT 2"]);
    }

    #[test]
    fn sqlserver_cursor_keeps_declarations_before_plain_blocks() {
        let sql = "SET NOCOUNT ON;\nDECLARE @x int=1;\nBEGIN SELECT @x; END;\nGO\nSELECT 2;";
        let cursor = sql[..sql.find("SELECT @x").unwrap()].encode_utf16().count();
        let statement = find_statement_at_cursor_for_database(sql, cursor, DatabaseType::SqlServer);
        assert_eq!(statement, "DECLARE @x int=1;\nBEGIN SELECT @x; END;");
    }

    #[test]
    fn sqlserver_statement_splitter_keeps_block_declared_variable_batch_whole() {
        for sql in [
            "IF @f = 1 BEGIN DECLARE @x INT = 1; END; SELECT @x;",
            "BEGIN TRY DECLARE @x INT = 1; SELECT @x; END TRY BEGIN CATCH SELECT 0; END CATCH; SELECT @x;",
        ] {
            let statements = split_sql_statements_for_database(sql, DatabaseType::SqlServer);
            assert_eq!(statements, vec![sql], "{sql}");
        }
    }

    // #13514: a JDBC SQL Server connection splits with the SQL Server profile
    // (the mapped `statement_split_database_type`), so the reported script keeps
    // its TRY/CATCH batch whole while the leading `SET` stays its own statement.
    #[test]
    fn sqlserver_statement_splitter_keeps_try_catch_batch_after_leading_statement() {
        let sql = "\
SET XACT_ABORT ON;

BEGIN TRY
    BEGIN TRANSACTION;

    UPDATE [dbo].[Documents]
    SET [Deleted] = 0
    WHERE [Deleted] = 1;

    DECLARE @Updated int = @@ROWCOUNT;

    IF EXISTS (SELECT 1 FROM [dbo].[Documents] WHERE [Deleted] = 1)
        THROW 50001, N'Rows with Deleted = 1 still exist.', 1;

    COMMIT TRANSACTION;

    SELECT N'OK' AS Result, @Updated AS RowsUpdated;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;";
        let block = &sql[sql.find("BEGIN TRY").unwrap()..];

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["SET XACT_ABORT ON".to_string(), block.to_string()]
        );
    }

    // The same script through the generic JDBC profile (no SQL Server signals)
    // keeps its historical split shape: the Oracle-style routine-body handling
    // glues the block opener to the first inner statement, and the rest splits
    // per statement. The `statement_split_database_type` mapping is what opts a
    // connection into the SQL Server rules instead.
    #[test]
    fn jdbc_statement_splitter_still_splits_try_catch_batches() {
        let sql = "BEGIN TRY\n    BEGIN TRANSACTION;\n    UPDATE dbo.T SET x = 1;\nEND TRY\nBEGIN CATCH\n    THROW;\nEND CATCH;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Jdbc),
            vec![
                "BEGIN TRY\n    BEGIN TRANSACTION",
                "UPDATE dbo.T SET x = 1",
                "END TRY\nBEGIN CATCH\n    THROW",
                "END CATCH",
            ]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_keeps_if_block_batch_whole() {
        let sql = "IF NOT EXISTS (SELECT 1 FROM sys.databases WHERE name = N'demo')\nBEGIN\n    CREATE DATABASE demo;\nEND;\nSELECT 1;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec![
                "IF NOT EXISTS (SELECT 1 FROM sys.databases WHERE name = N'demo')\nBEGIN\n    CREATE DATABASE demo;\nEND;",
                "SELECT 1",
            ]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_still_splits_begin_transaction_batches() {
        let sql = "BEGIN TRANSACTION;\nUPDATE dbo.T SET x = 1;\nCOMMIT TRANSACTION;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["BEGIN TRANSACTION", "UPDATE dbo.T SET x = 1", "COMMIT TRANSACTION"]
        );
    }

    // The four specs below mirror `sqlStatementRanges.spec.ts` so the backend
    // splitter and the editor range scanner agree on where a control-flow
    // batch ends when its final `END` has no semicolon of its own.
    #[test]
    fn sqlserver_statement_splitter_ends_single_line_if_batch_before_next_statement() {
        let sql = "IF @x = 1 BEGIN SELECT 1; END\nSELECT 999;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["IF @x = 1 BEGIN SELECT 1; END", "SELECT 999"]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_ends_try_batch_without_catch_at_end_try() {
        let sql = "BEGIN TRY\n    SELECT 1;\nEND TRY\nSELECT 999;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["BEGIN TRY\n    SELECT 1;\nEND TRY", "SELECT 999"]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_ends_if_else_batch_before_next_statement() {
        let batch = "\
IF NOT EXISTS (SELECT 1 FROM dbo.T WHERE n = N'x')
BEGIN
    SELECT 1;
END
ELSE
BEGIN
    SELECT 2;
END";

        assert_eq!(
            split_sql_statements_for_database(&format!("{batch}\nSELECT 999;"), DatabaseType::SqlServer),
            vec![batch.to_string(), "SELECT 999".to_string()]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_ends_if_else_batch_at_else_branch_end_without_semicolon() {
        let batch = "\
IF @x = 1
BEGIN
    SELECT 1;
END
ELSE
BEGIN
    SELECT 2
END";

        assert_eq!(
            split_sql_statements_for_database(&format!("{batch}\nSELECT 999;"), DatabaseType::SqlServer),
            vec![batch.to_string(), "SELECT 999".to_string()]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_keeps_case_end_inside_if_batch() {
        // `CASE ... END` must not close the surrounding `BEGIN` block, so the
        // batch still ends at its own `END`, before the next statement.
        let sql = "IF @x = 1 BEGIN SELECT CASE WHEN 1 = 1 THEN 'a' ELSE 'b' END AS v; END\nSELECT 999;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["IF @x = 1 BEGIN SELECT CASE WHEN 1 = 1 THEN 'a' ELSE 'b' END AS v; END", "SELECT 999",]
        );
    }

    // #15087: a native SQL Server connection splits scripts with the plain
    // statement splitter (only agent pools split on `GO`), so a module batch has
    // to survive its inner semicolons or the server rejects the fragments.
    #[test]
    fn sqlserver_statement_splitter_keeps_procedure_batch_with_inner_semicolons() {
        let sql = "CREATE PROCEDURE dbo.p @a INT\nAS\nBEGIN\n    SET NOCOUNT ON;\n    IF @a > 0\n    BEGIN\n        SELECT 1;\n    END\n    ELSE\n    BEGIN\n        SELECT 0;\n    END\nEND;";

        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::SqlServer), vec![sql.to_string()]);
    }

    #[test]
    fn sqlserver_statement_splitter_ends_procedure_batch_before_next_statement() {
        let procedure = "CREATE PROCEDURE dbo.p\nAS\nBEGIN\n    SELECT 1;\nEND";
        let sql = format!("{procedure};\nSELECT 999;");

        assert_eq!(
            split_sql_statements_for_database(&sql, DatabaseType::SqlServer),
            vec![format!("{procedure};"), "SELECT 999".to_string()]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_keeps_function_and_trigger_batches() {
        let function = "CREATE FUNCTION dbo.f(@a INT)\nRETURNS INT\nAS\nBEGIN\n    DECLARE @r INT;\n    SET @r = @a + 1;\n    RETURN @r;\nEND;";
        let trigger = "CREATE TRIGGER dbo.trg ON dbo.t AFTER INSERT\nAS\nBEGIN\n    SET NOCOUNT ON;\n    UPDATE dbo.t SET x = 1;\nEND;";

        for body in [function, trigger] {
            assert_eq!(
                split_sql_statements_for_database(body, DatabaseType::SqlServer),
                vec![body.to_string()],
                "{body}"
            );
        }
    }

    #[test]
    fn sqlserver_statement_splitter_does_not_swallow_statements_after_a_view() {
        let sql = "CREATE VIEW dbo.v AS SELECT 1 AS x;\nSELECT 999;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["CREATE VIEW dbo.v AS SELECT 1 AS x", "SELECT 999"]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_ends_a_batch_without_its_own_semicolon() {
        // T-SQL semicolons are optional after the closing `END`: the batch still
        // ends there instead of swallowing the statement that follows (#15087).
        let sql = "CREATE PROCEDURE p\nAS\nBEGIN\n    SELECT 1;\nEND\nSELECT 999;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["CREATE PROCEDURE p\nAS\nBEGIN\n    SELECT 1;\nEND", "SELECT 999"]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_keeps_back_to_back_procedures_separate() {
        let sql = "CREATE PROCEDURE a AS BEGIN SELECT 1; END\nCREATE PROCEDURE b AS BEGIN SELECT 2; END;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["CREATE PROCEDURE a AS BEGIN SELECT 1; END", "CREATE PROCEDURE b AS BEGIN SELECT 2; END;"]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_ignores_semicolons_in_strings_and_comments() {
        let sql =
            "CREATE OR ALTER PROCEDURE [dbo].[p]\nAS\nBEGIN\n    PRINT 'a;b;c';\n    /* a; b; */\n    SELECT 1;\nEND;";

        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::SqlServer), vec![sql.to_string()]);
    }

    #[test]
    fn sqlserver_statement_splitter_keeps_try_catch_and_loop_batches_whole() {
        let try_catch = "CREATE PROCEDURE p\nAS\nBEGIN\n    BEGIN TRY\n        SELECT 1;\n    END TRY\n    BEGIN CATCH\n        SELECT 2;\n    END CATCH\nEND;";
        let looping = "CREATE PROCEDURE q\nAS\nBEGIN\n    WHILE 1 = 1\n    BEGIN\n        SELECT 1;\n    END\nEND;";

        for body in [try_catch, looping] {
            assert_eq!(
                split_sql_statements_for_database(body, DatabaseType::SqlServer),
                vec![body.to_string()],
                "{body}"
            );
        }
    }

    #[test]
    fn sqlserver_statement_splitter_keeps_the_historical_split_without_a_begin_body() {
        // Documented tradeoff: a module without a BEGIN body has no block
        // nesting, so it keeps the per-statement split rather than swallowing
        // whatever follows it.
        let sql = "CREATE PROCEDURE p\nAS\n  SELECT 1;\nSELECT 2;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["CREATE PROCEDURE p\nAS\n  SELECT 1", "SELECT 2"]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_keeps_a_module_body_whose_begin_is_followed_by_semicolons() {
        // #17411: T-SQL accepts empty statements right after the module body's
        // BEGIN (`AS begin ; exec(...) ; end;`). The first `;` must not end the
        // batch: the body's BEGIN is still the block opener.
        let sql = "CREATE PROCEDURE v5.APrcGetGridDataNav_Demo(\"@nManID\" int, \"@sUserID\" varchar)\nAS \nbegin\t\n\t;exec('select 1')\n;end;";

        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::SqlServer), vec![sql.to_string()]);
        assert_eq!(
            super::sql_execution_plan_for_database_with_compatibility(sql, DatabaseType::Kingbase, Some("sqlserver"))
                .statements,
            vec![sql.to_string()]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_keeps_a_module_batch_ending_before_a_following_statement() {
        let sql = "CREATE PROCEDURE p AS\nbegin\n\t;exec('select 1')\n;end;\nSELECT 999;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["CREATE PROCEDURE p AS\nbegin\n\t;exec('select 1')\n;end;", "SELECT 999"]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_keeps_begin_after_semicolon_as_block_inside_if_batch() {
        let sql = "IF @x = 1 BEGIN;\nSELECT 1;\nEND\nSELECT 999;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["IF @x = 1 BEGIN;\nSELECT 1;\nEND", "SELECT 999"]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_still_splits_a_transaction_begin_with_a_semicolon() {
        // `BEGIN;` at the start of a batch is a transaction, not a block: the
        // TypeScript `opensSqlServerTopLevelBlock` reads its next word token
        // strictly and sees none. Keep the two splitters in agreement.
        for sql in ["BEGIN;", "BEGIN;\nSELECT 1;", "BEGIN;\nSELECT 1;\nCOMMIT;"] {
            let expected = sql
                .trim_end_matches(';')
                .split(";\n")
                .map(|part| part.trim().trim_end_matches(';').to_string())
                .collect::<Vec<_>>();
            assert_eq!(split_sql_statements_for_database(sql, DatabaseType::SqlServer), expected, "{sql}");
        }
    }

    #[test]
    fn sqlserver_statement_splitter_splits_a_same_line_statement_after_a_batch() {
        let sql = "CREATE PROCEDURE p AS BEGIN SELECT 1; END; SELECT 999;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["CREATE PROCEDURE p AS BEGIN SELECT 1; END;", "SELECT 999"]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_ignores_end_conversation_in_batches() {
        let sql = "IF @x = 1 BEGIN SELECT 1; END\nEND CONVERSATION @handle;\nSELECT 999;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::SqlServer),
            vec!["IF @x = 1 BEGIN SELECT 1; END", "END CONVERSATION @handle", "SELECT 999",]
        );
    }

    #[test]
    fn sqlserver_statement_splitter_keeps_nested_try_catch_batch_whole() {
        let batch = "\
WHILE @i < 10
BEGIN
    BEGIN TRY
        SELECT 1;
    END TRY
    BEGIN CATCH
        SET @i = @i + 1;
    END CATCH
END";
        let sql = format!("{batch}\nSELECT 999;");

        assert_eq!(
            split_sql_statements_for_database(&sql, DatabaseType::SqlServer),
            vec![batch.to_string(), "SELECT 999".to_string()]
        );
    }

    #[test]
    fn mysql_delimiter_command_keeps_procedure_body_together_per_issue_1978() {
        let sql = "\
-- ----------------------------
-- Procedure structure for fix_collation
-- ----------------------------
DROP PROCEDURE IF EXISTS `fix_collation`;
delimiter ;;
CREATE PROCEDURE `fix_collation`()
BEGIN
DECLARE done INT DEFAULT FALSE;
DECLARE tbl_name VARCHAR(255);
DECLARE cur CURSOR FOR
SELECT TABLE_NAME FROM information_schema.TABLES
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_COLLATION = 'utf8mb4_0900_ai_ci';
DECLARE CONTINUE HANDLER FOR NOT FOUND SET done = TRUE;

    OPEN cur;
    read_loop: LOOP
        FETCH cur INTO tbl_name;
        IF done THEN LEAVE read_loop; END IF;
        SET @sql = CONCAT('ALTER TABLE `', tbl_name, '` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
        PREPARE stmt FROM @sql;
        EXECUTE stmt;
        DEALLOCATE PREPARE stmt;
    END LOOP;
    CLOSE cur;
END
;;
delimiter ;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Mysql),
            vec![
                "-- ----------------------------\n-- Procedure structure for fix_collation\n-- ----------------------------\nDROP PROCEDURE IF EXISTS `fix_collation`",
                "CREATE PROCEDURE `fix_collation`()\nBEGIN\nDECLARE done INT DEFAULT FALSE;\nDECLARE tbl_name VARCHAR(255);\nDECLARE cur CURSOR FOR\nSELECT TABLE_NAME FROM information_schema.TABLES\nWHERE TABLE_SCHEMA = DATABASE() AND TABLE_COLLATION = 'utf8mb4_0900_ai_ci';\nDECLARE CONTINUE HANDLER FOR NOT FOUND SET done = TRUE;\n\n    OPEN cur;\n    read_loop: LOOP\n        FETCH cur INTO tbl_name;\n        IF done THEN LEAVE read_loop; END IF;\n        SET @sql = CONCAT('ALTER TABLE `', tbl_name, '` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');\n        PREPARE stmt FROM @sql;\n        EXECUTE stmt;\n        DEALLOCATE PREPARE stmt;\n    END LOOP;\n    CLOSE cur;\nEND",
            ]
        );
    }

    #[test]
    fn incomplete_tail_reason_flags_unterminated_constructs() {
        let options = SqlParsingOptions::for_database_type(DatabaseType::Mysql);
        let mut complete = SqlStatementSplitter::with_options(options);
        complete.push_chunk("INSERT INTO t VALUES (1, 'ok');\n-- trailing comment");
        assert_eq!(complete.incomplete_tail_reason(), None);

        let mut string = SqlStatementSplitter::with_options(options);
        string.push_chunk("INSERT INTO t VALUES (1, 'ok');\nINSERT INTO t VALUES (2, 'cut");
        assert_eq!(string.incomplete_tail_reason(), Some("unterminated string literal"));
        assert!(string.pending_tail_len() > 0);

        let mut comment = SqlStatementSplitter::with_options(options);
        comment.push_chunk("INSERT INTO t VALUES (1);\n/* never closed");
        assert_eq!(comment.incomplete_tail_reason(), Some("unclosed block comment"));

        let mut identifier = SqlStatementSplitter::with_options(options);
        identifier.push_chunk("SELECT `unfinished");
        assert_eq!(identifier.incomplete_tail_reason(), Some("unterminated quoted identifier"));
    }

    #[test]
    fn mysql_current_statement_ignores_delimiter_command_semicolon_per_issue_1978() {
        let sql = "\
delimiter ;;
CREATE PROCEDURE `fix_collation`()
BEGIN
    SET @sql = CONCAT('ALTER TABLE `', 't', '` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    PREPARE stmt FROM @sql;
    EXECUTE stmt;
END
;;
delimiter ;";
        let cursor = sql[..sql.find("PREPARE").unwrap()].encode_utf16().count();

        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Mysql),
            "CREATE PROCEDURE `fix_collation`()\nBEGIN\n    SET @sql = CONCAT('ALTER TABLE `', 't', '` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');\n    PREPARE stmt FROM @sql;\n    EXECUTE stmt;\nEND"
        );
    }

    #[test]
    fn mysql_repeated_delimiter_command_does_not_emit_directive_or_panic() {
        let sql = r#"DELIMITER ;;
drop procedure if exists p_ludp_data_table_scripts;;
delimiter ;;
create procedure p_ludp_data_table_scripts()
begin
    -- 定义变量,存储表及字段存在状态
   declare filedExist INT DEFAULT 0;
   declare currentDatabaseName VARCHAR(200) DEFAULT '';
   declare tableCount INT DEFAULT 0;

end ;;
call p_ludp_data_table_scripts();"#;

        let expected = vec![
            "drop procedure if exists p_ludp_data_table_scripts",
            "create procedure p_ludp_data_table_scripts()\nbegin\n    -- 定义变量,存储表及字段存在状态\n   declare filedExist INT DEFAULT 0;\n   declare currentDatabaseName VARCHAR(200) DEFAULT '';\n   declare tableCount INT DEFAULT 0;\n\nend",
            "call p_ludp_data_table_scripts();",
        ];
        assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Mysql), expected);

        let ranges =
            split_sql_statement_ranges_with_options(sql, SqlParsingOptions::for_database_type(DatabaseType::Mysql));
        assert_eq!(ranges.iter().map(|range| range.text.as_str()).collect::<Vec<_>>(), expected);

        let cursor = sql[..sql.find("declare currentDatabaseName").unwrap()].encode_utf16().count();
        assert_eq!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Mysql), expected[1]);

        let mut splitter =
            SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Mysql));
        let mut streamed = Vec::new();
        for ch in sql.chars() {
            streamed.extend(splitter.push_chunk(&ch.to_string()));
        }
        streamed.extend(splitter.finish());
        assert_eq!(streamed, expected);
    }

    #[test]
    fn mysql_delimiter_command_skips_empty_custom_delimiter_statement_per_issue_1988() {
        let sql = "\
select COUNT(1) FROM your_table;
delimiter ;;
select COUNT(1) FROM your_table;

;;
delimiter ;";

        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Mysql),
            vec!["select COUNT(1) FROM your_table", "select COUNT(1) FROM your_table;"]
        );
    }

    #[test]
    fn mysql_delimiter_command_ranges_skip_empty_custom_delimiter_statement_per_issue_1988() {
        let sql = "\
select COUNT(1) FROM your_table;
delimiter ;;
select COUNT(1) FROM your_table;

;;
delimiter ;";

        let ranges =
            split_sql_statement_ranges_with_options(sql, SqlParsingOptions::for_database_type(DatabaseType::Mysql));

        assert_eq!(
            ranges.iter().map(|range| range.text.as_str()).collect::<Vec<_>>(),
            vec!["select COUNT(1) FROM your_table", "select COUNT(1) FROM your_table;"]
        );
    }

    #[test]
    fn delimiter_reset_after_unterminated_statement_does_not_panic_in_statement_ranges() {
        let sql = "SELECT 1\nDELIMITER ;\nSELECT 2;";
        let ranges =
            split_sql_statement_ranges_with_options(sql, SqlParsingOptions::for_database_type(DatabaseType::Mysql));
        assert_eq!(
            ranges.iter().map(|range| range.text.as_str()).collect::<Vec<_>>(),
            vec!["SELECT 1\nDELIMITER", "SELECT 2"]
        );

        // With default options (where `#` is not treated as a line comment), `DELIMITER $$`
        // after `#` comments does not activate a custom delimiter, so the `;` on `DELIMITER ;`
        // advances `start` past `line_start` before the trailing `\n` is processed.
        let hash_comment_script = "\
# comment
DELIMITER $$

CREATE PROCEDURE test_proc()
BEGIN
    SELECT 1;
END$$

DELIMITER ;
CALL test_proc();
DROP PROCEDURE IF EXISTS test_proc;";
        let cursor = hash_comment_script[..hash_comment_script.find("CALL test_proc").unwrap()].encode_utf16().count();
        assert_eq!(super::find_statement_at_cursor(hash_comment_script, cursor), "CALL test_proc()");
    }

    #[test]
    fn mysql_current_statement_keeps_inline_hash_comment_per_issue_428() {
        let sql = "SELECT 1; # mysql comment\n\nSELECT 2 # trailing comment";
        let cursor = sql[..sql.find("SELECT 2").unwrap()].encode_utf16().count();
        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Mysql),
            "SELECT 2 # trailing comment"
        );
    }

    #[test]
    fn mysql_current_statement_preserves_only_exact_tdsql_proxy_directive() {
        let sql = "SELECT 1;\n/*proxy*/ \n\tSHOW PROXY STATUS;\nSELECT 2;";
        let cursor = sql[..sql.find("STATUS").unwrap()].encode_utf16().count();

        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Mysql),
            "/*proxy*/ \n\tSHOW PROXY STATUS"
        );
        assert_eq!(
            split_sql_statements_for_database(sql, DatabaseType::Mysql),
            vec!["SELECT 1", "/*proxy*/ \n\tSHOW PROXY STATUS", "SELECT 2"]
        );
        for inline in [
            "/*proxy*/SHOW PROXY STATUS",
            "/* ordinary */\n/*proxy*/SHOW PROXY STATUS",
            "/*+ route */\n/*proxy*/SHOW PROXY STATUS",
        ] {
            let cursor = inline[..inline.find("STATUS").unwrap()].encode_utf16().count();
            assert_eq!(
                find_statement_at_cursor_for_database(inline, cursor, DatabaseType::Mysql),
                "/*proxy*/SHOW PROXY STATUS"
            );
        }
        assert!(split_sql_statements_for_database("/*proxy*/", DatabaseType::Mysql).is_empty());
    }

    #[test]
    fn mysql_current_statement_preserves_same_line_tdsql_directives_without_an_allowlist() {
        for directive in ["/*sets:allsets */", "/*master*/", "/*slave:set_1781591902_7*/", "/*future-route:anywhere*/"]
        {
            let sql = format!("{directive} SELECT count(*) FROM tenant_table");
            let cursor = sql[..sql.find("tenant_table").unwrap()].encode_utf16().count();

            assert_eq!(find_statement_at_cursor_for_database(&sql, cursor, DatabaseType::Mysql), sql);
            assert_eq!(split_sql_statements_for_database(&sql, DatabaseType::Mysql), vec![sql]);
        }
    }

    #[test]
    fn mysql_current_statement_strips_generic_tdsql_style_directive_on_a_separate_line() {
        let sql = "/*sets:allsets */\nSELECT count(*) FROM tenant_table";
        let cursor = sql[..sql.find("tenant_table").unwrap()].encode_utf16().count();

        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Mysql),
            "SELECT count(*) FROM tenant_table"
        );
    }

    #[test]
    fn other_databases_strip_same_line_tdsql_style_directives() {
        let sql = "/*sets:allsets */ SELECT count(*) FROM tenant_table";
        let cursor = sql[..sql.find("tenant_table").unwrap()].encode_utf16().count();

        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Postgres),
            "SELECT count(*) FROM tenant_table"
        );
    }

    #[test]
    fn db2_current_statement_skips_complete_nested_comments() {
        let sql = "/* outer /* inner */ trailing */ SELECT IBMREQD FROM SYSIBM.SYSDUMMY1;";
        let cursor = sql.encode_utf16().count();
        assert_eq!(
            find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Db2),
            "SELECT IBMREQD FROM SYSIBM.SYSDUMMY1"
        );
        let script = "/* outer /* SELECT 99; */ DELETE FROM hidden; */ VALUES 1; VALUES 2;";
        assert_eq!(
            split_sql_statements_for_database(script, DatabaseType::Db2),
            vec!["/* outer /* SELECT 99; */ DELETE FROM hidden; */ VALUES 1", "VALUES 2"]
        );
    }
    #[test]
    fn mysql_current_statement_strips_other_leading_block_comments() {
        for comment in ["/* ordinary */", "/*unknown*/", "/* proxy */", "/*PROXY*/"] {
            let sql = format!("{comment}\nSHOW PROXY STATUS");
            let cursor = sql[..sql.find("STATUS").unwrap()].encode_utf16().count();

            assert_eq!(find_statement_at_cursor_for_database(&sql, cursor, DatabaseType::Mysql), "SHOW PROXY STATUS");
        }

        for separated in ["/*proxy*/\n/* audit */\nSHOW PROXY STATUS", "/*proxy*/\n-- audit\nSHOW PROXY STATUS"] {
            let cursor = separated[..separated.find("STATUS").unwrap()].encode_utf16().count();
            assert_eq!(
                find_statement_at_cursor_for_database(separated, cursor, DatabaseType::Mysql),
                "SHOW PROXY STATUS"
            );
        }

        let postgres = "/*proxy*/\nSHOW PROXY STATUS";
        let cursor = postgres[..postgres.find("STATUS").unwrap()].encode_utf16().count();
        assert_eq!(
            find_statement_at_cursor_for_database(postgres, cursor, DatabaseType::Postgres),
            "SHOW PROXY STATUS"
        );

        let followed_by_hint = "/*proxy*/\n/*+ route */\nSHOW PROXY STATUS";
        let cursor = followed_by_hint[..followed_by_hint.find("STATUS").unwrap()].encode_utf16().count();
        assert_eq!(
            find_statement_at_cursor_for_database(followed_by_hint, cursor, DatabaseType::Mysql),
            "SHOW PROXY STATUS"
        );
    }

    #[test]
    fn mysql_single_statement_with_inline_comment_stays_executable_per_issue_428() {
        let sql = "SELECT 1 # mysql comment";
        let cursor = sql.encode_utf16().count();
        assert_eq!(find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Mysql), "SELECT 1 # mysql comment");
    }

    #[test]
    fn oracle_mode_prompt_directives_are_ignored_before_plsql_and_dml_per_issue_16665() {
        let plsql = "\
declare
  v_rowcount number(5);
begin
  select count(1) into v_rowcount from rdata_query_function where id = 1;
  if v_rowcount = 0 then
    insert into rdata_query_function values (1, 'ok');
  end if;
end;";
        let script = format!(
            "prompt 表rdata_query_function数据变更...\n{plsql}\n/\n  PROMPT 🚀 Don't fail; /* unclosed comment & \\set ON_ERROR_STOP on\nSELECT 1 FROM dual;\nPROMPT"
        );

        for db_type in
            [DatabaseType::Oracle, DatabaseType::OceanbaseOracle, DatabaseType::Gaussdb, DatabaseType::Dameng]
        {
            let plan = super::sql_execution_plan_for_database(&script, db_type);
            assert_eq!(plan.statements, vec![plsql, "SELECT 1 FROM dual"], "{db_type:?}");
            assert!(!plan.stop_on_error, "{db_type:?}");

            let ranges =
                statement_ranges_for_database(&script, db_type).into_iter().map(|range| range.text).collect::<Vec<_>>();
            assert_eq!(ranges, vec![plsql, "SELECT 1 FROM dual"], "{db_type:?}");

            let plsql_cursor = script[..script.find("v_rowcount from").unwrap()].encode_utf16().count();
            assert_eq!(find_statement_at_cursor_for_database(&script, plsql_cursor, db_type), plsql, "{db_type:?}");

            let select_cursor = script[..script.find("FROM dual").unwrap()].encode_utf16().count();
            assert_eq!(
                find_statement_at_cursor_for_database(&script, select_cursor, db_type),
                "SELECT 1 FROM dual",
                "{db_type:?}"
            );
        }

        for (db_type, mode) in [
            (DatabaseType::OpenGauss, Some("A")),
            (DatabaseType::OpenGauss, None),
            (DatabaseType::Kingbase, Some("oracle")),
            (DatabaseType::Kingbase, None),
        ] {
            let plan = super::sql_execution_plan_for_database_with_compatibility(&script, db_type, mode);
            assert_eq!(plan.statements, vec![plsql, "SELECT 1 FROM dual"], "{db_type:?} mode={mode:?}");
            assert!(!plan.stop_on_error, "{db_type:?} mode={mode:?}");
        }

        let jdbc_oracle = SqlParsingOptions::for_database_type_and_syntax_dialect(DatabaseType::Jdbc, Some("oracle"));
        assert_eq!(super::split_sql_statements_with_options(&script, jdbc_oracle), vec![plsql, "SELECT 1 FROM dual"]);
        let select_cursor = script[..script.find("FROM dual").unwrap()].encode_utf16().count();
        assert_eq!(
            find_statement_at_cursor_for_database_with_syntax_dialect(
                &script,
                select_cursor,
                DatabaseType::Jdbc,
                Some("oracle"),
            ),
            "SELECT 1 FROM dual"
        );
    }

    #[test]
    fn oracle_mode_streaming_prompt_matches_across_every_chunk_boundary() {
        let sql = "PROMPT 开始\r\n  prompt Don't break; /* comment\r\nPURGE RECYCLEBIN;\r\nDECLARE\n  v NUMBER := 1;\nBEGIN\n  NULL;\nEND;\n/\nPROMPT   \nSELECT 1 FROM dual;\nPROMPT 结束 'unclosed";
        let chars = sql.chars().collect::<Vec<_>>();

        for db_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle, DatabaseType::Gaussdb] {
            for chunk_size in 1..=chars.len() {
                let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(db_type));
                let mut statements = Vec::new();
                for chunk in chars.chunks(chunk_size) {
                    statements.extend(splitter.push_chunk(&chunk.iter().collect::<String>()));
                }
                assert_eq!(
                    splitter.incomplete_tail_reason(),
                    None,
                    "{db_type:?} chunk_size={chunk_size} must not treat apostrophe inside trailing PROMPT as unterminated literal"
                );
                statements.extend(splitter.finish());
                assert_eq!(
                    statements,
                    vec!["PURGE RECYCLEBIN", "DECLARE\n  v NUMBER := 1;\nBEGIN\n  NULL;\nEND;", "SELECT 1 FROM dual",],
                    "{db_type:?} chunk_size={chunk_size}"
                );
            }
        }

        // A real truncated SQL statement starting with `P` must still report its
        // unterminated string literal before `finish()`.
        let mut truncated =
            SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Oracle));
        truncated.push_chunk("PURGE TABLE 'unterminated");
        assert_eq!(truncated.incomplete_tail_reason(), Some("unterminated string literal"));
    }

    #[test]
    fn oracle_mode_prompt_preserves_sql_identifiers_plsql_variables_literals_comments_and_non_line_starts() {
        let preserved_single_statements = [
            "SELECT\n  id,\n  prompt\nFROM templates;",
            "CREATE TABLE templates (\n  id NUMBER,\n  prompt VARCHAR2(200)\n);",
            "INSERT INTO templates (\n  id,\n  prompt\n) VALUES (1, 'hello');",
            "UPDATE templates\nSET\n  prompt = 'updated'\nWHERE id = 1;",
            "SELECT 'line1\nprompt literal\nline3' FROM dual;",
            "SELECT \"line1\nprompt ident\" FROM dual;",
            "SELECT q'[line1\nprompt q-quote\nline3]' FROM dual;",
            "/*\nprompt inside block comment\n*/\nSELECT 1 FROM dual;",
            "-- prompt inside line comment\nSELECT 1 FROM dual;",
            "/* note */ PROMPT same_line\nSELECT 1 FROM dual;",
            "prompt_table;",
            "prompt;",
            "prompt中文;",
        ];
        for sql in preserved_single_statements {
            let expected = sql.trim_end_matches(';');
            assert_eq!(split_sql_statements_for_database(sql, DatabaseType::Oracle), vec![expected], "sql={sql:?}");
            let range_texts = statement_ranges_for_database(sql, DatabaseType::Oracle)
                .into_iter()
                .map(|range| range.text)
                .collect::<Vec<_>>();
            if sql.starts_with("/*\n") || sql.starts_with("-- ") {
                assert_eq!(range_texts, vec!["SELECT 1 FROM dual"], "sql={sql:?}");
            } else if let Some(rest) = expected.strip_prefix("/* note */ ") {
                assert_eq!(range_texts, vec![rest], "sql={sql:?}");
            } else {
                assert_eq!(range_texts, vec![expected], "sql={sql:?}");
            }
        }

        let plsql_with_prompt_var = "DECLARE\n  prompt VARCHAR2(100);\nBEGIN\n  prompt := 'hello';\nEND;";
        assert_eq!(
            split_sql_statements_for_database(&format!("{plsql_with_prompt_var}\n/"), DatabaseType::Oracle),
            vec![plsql_with_prompt_var]
        );
        assert_eq!(
            statement_ranges_for_database(&format!("{plsql_with_prompt_var}\n/"), DatabaseType::Oracle)
                .into_iter()
                .map(|range| range.text)
                .collect::<Vec<_>>(),
            vec![plsql_with_prompt_var]
        );

        let same_line_after_semi = "SELECT 1 FROM dual; PROMPT same_line";
        assert_eq!(
            split_sql_statements_for_database(same_line_after_semi, DatabaseType::Oracle),
            vec!["SELECT 1 FROM dual", "PROMPT same_line"]
        );
        assert_eq!(
            statement_ranges_for_database(same_line_after_semi, DatabaseType::Oracle)
                .into_iter()
                .map(|range| range.text)
                .collect::<Vec<_>>(),
            vec!["SELECT 1 FROM dual", "PROMPT same_line"]
        );
    }

    #[test]
    fn non_oracle_dialects_do_not_strip_prompt_directives() {
        let sql = "PROMPT hello\nSELECT 1;";
        for db_type in [
            DatabaseType::Mysql,
            DatabaseType::Postgres,
            DatabaseType::SqlServer,
            DatabaseType::Sqlite,
            DatabaseType::ClickHouse,
            DatabaseType::Db2,
        ] {
            let statements = split_sql_statements_for_database(sql, db_type);
            assert!(statements[0].starts_with("PROMPT hello"), "{db_type:?}: {statements:?}");
        }

        for (db_type, mode) in [
            (DatabaseType::OpenGauss, Some("B")),
            (DatabaseType::OpenGauss, Some("PG")),
            (DatabaseType::Kingbase, Some("mysql")),
            (DatabaseType::Kingbase, Some("pg")),
            (DatabaseType::Kingbase, Some("sqlserver")),
        ] {
            let statements = super::split_sql_statements_for_database_with_compatibility(sql, db_type, mode);
            assert!(statements[0].starts_with("PROMPT hello"), "{db_type:?} mode={mode:?}: {statements:?}");
        }
    }

    #[test]
    fn gaussdb_mixed_psql_and_oracle_prompt_directives_work_together() {
        let sql =
            "\\set ON_ERROR_STOP on\nPROMPT Don't worry; /* text\n\\echo step 1\nSELECT 1 FROM dual;\nPROMPT done";
        let plan = super::sql_execution_plan_for_database(sql, DatabaseType::Gaussdb);
        assert_eq!(plan.statements, vec!["SELECT 1 FROM dual"]);
        assert!(plan.stop_on_error);

        let chars = sql.chars().collect::<Vec<_>>();
        for chunk_size in 1..=chars.len() {
            let mut splitter =
                SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Gaussdb));
            let mut statements = Vec::new();
            for chunk in chars.chunks(chunk_size) {
                statements.extend(splitter.push_chunk_with_control(&chunk.iter().collect::<String>()));
            }
            statements.extend(splitter.finish_with_control());
            assert_eq!(
                statements,
                vec![super::SqlStatementWithControl { sql: "SELECT 1 FROM dual".to_string(), stop_on_error: true }],
                "chunk_size={chunk_size}"
            );
        }
    }
}

#[cfg(test)]
mod editor_encoding_tests {
    use super::*;
    #[test]
    fn utf16_bytes_and_round_trip() {
        for (encoding, expected) in [
            ("utf16le", vec![0xff, 0xfe, 0x41, 0, 0x2d, 0x4e, 0x3d, 0xd8, 0, 0xde]),
            ("utf16be", vec![0xfe, 0xff, 0, 0x41, 0x4e, 0x2d, 0xd8, 0x3d, 0xde, 0]),
        ] {
            let bytes = encode_sql_file_text("A中😀", encoding).unwrap();
            assert_eq!(bytes, expected);
            assert_eq!(decode_sql_file_bytes_with_encoding(&bytes, encoding).unwrap(), "A中😀");
        }
    }
}
