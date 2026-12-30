use super::column_format::mysql_temporal_precision;
use super::dialect::StructureDialect;
use super::types::EditableStructureColumn;
use crate::models::connection::DatabaseType;
use dbx_sql_dialect::sql_dialect::is_sundb_reserved_identifier;

/// Dialects whose qualified names use `schema.table` when a non-empty schema is present.
fn is_schema_qualifying_dialect(dialect: StructureDialect) -> bool {
    matches!(
        dialect,
        StructureDialect::Postgres
            | StructureDialect::Sundb
            | StructureDialect::Oracle
            | StructureDialect::Dameng
            | StructureDialect::Oscar
            | StructureDialect::SqlServer
            | StructureDialect::Db2
            | StructureDialect::SapHana
            | StructureDialect::H2
            | StructureDialect::Informix
            | StructureDialect::Sqlite
            | StructureDialect::Spark
    )
}

pub(super) fn qualified_table(dialect: StructureDialect, schema: Option<&str>, table_name: &str) -> String {
    qualified_table_with(dialect, schema, table_name, None)
}

pub(super) fn qualified_table_with(
    dialect: StructureDialect,
    schema: Option<&str>,
    table_name: &str,
    identifier_quote: Option<&str>,
) -> String {
    if is_schema_qualifying_dialect(dialect) && schema.is_some_and(|schema| !schema.trim().is_empty()) {
        return format!(
            "{}.{}",
            quote_ident_with(dialect, schema.unwrap(), identifier_quote),
            quote_ident_with(dialect, table_name, identifier_quote)
        );
    }
    quote_ident_with(dialect, table_name, identifier_quote)
}

/// Qualify a table being created while preserving the schema as an existing object.
///
/// Oracle's ordinary identifiers are case-insensitive and are folded to uppercase.  The
/// regular `qualified_table`/`quote_ident` pair must remain exact because it is also used
/// for tables already loaded from metadata, including quoted mixed-case names.
pub(super) fn qualified_new_table(
    database_type: Option<DatabaseType>,
    dialect: StructureDialect,
    schema: Option<&str>,
    table_name: &str,
) -> String {
    qualified_new_table_with(database_type, dialect, schema, table_name, None)
}

pub(super) fn qualified_new_table_with(
    database_type: Option<DatabaseType>,
    dialect: StructureDialect,
    schema: Option<&str>,
    table_name: &str,
    identifier_quote: Option<&str>,
) -> String {
    if is_schema_qualifying_dialect(dialect) && schema.is_some_and(|schema| !schema.trim().is_empty()) {
        return format!(
            "{}.{}",
            quote_ident_with(dialect, schema.unwrap(), identifier_quote),
            quote_new_ident_with(database_type, dialect, table_name, identifier_quote)
        );
    }
    quote_new_ident_with(database_type, dialect, table_name, identifier_quote)
}

pub(super) fn quote_ident(dialect: StructureDialect, name: &str) -> String {
    match dialect {
        StructureDialect::Mysql
        | StructureDialect::Doris
        | StructureDialect::GaussdbM
        | StructureDialect::ManticoreSearch
        | StructureDialect::Spark
        | StructureDialect::Questdb => {
            format!("`{}`", name.replace('`', "``"))
        }
        StructureDialect::SqlServer => format!("[{}]", name.replace(']', "]]")),
        StructureDialect::Informix if is_simple_informix_identifier(name) => name.to_string(),
        // SUNDB folds unquoted identifiers to uppercase (storesUpperCaseIdentifiers=true /
        // supportsMixedCaseIdentifiers=false), so quoting a simple lowercase name preserves
        // its spelling and the statement finds no such object (#18156). Mirror the Informix
        // arm and the data-layer `quote_table_identifier` Sundb branch (#12002): simple
        // non-reserved names go out bare, names needing a delimiter keep the quoted form.
        // Reserved words stay quoted — baring one is a syntax error, while a quoted
        // reserved word still exact-matches the stored name.
        StructureDialect::Sundb if is_simple_informix_identifier(name) && !is_sundb_reserved_identifier(name) => {
            name.to_string()
        }
        _ => quote_ansi_ident(name),
    }
}

pub(super) fn quote_ident_with(dialect: StructureDialect, name: &str, identifier_quote: Option<&str>) -> String {
    if dialect == StructureDialect::Postgres && identifier_quote.map(str::trim) == Some("`") {
        return format!("`{}`", name.replace('`', "``"));
    }
    quote_ident(dialect, name)
}

pub(super) fn quote_ansi_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn is_simple_informix_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '$')
}

#[cfg(test)]
mod quoting_tests {
    use super::*;

    #[test]
    fn sundb_simple_identifiers_stay_bare_in_structure_editor_sql() {
        // SUNDB folds unquoted identifiers to uppercase (storesUpperCaseIdentifiers=true /
        // supportsMixedCaseIdentifiers=false), so a quoted `"t_demo"` keeps its lowercase
        // spelling and the generated COMMENT ON COLUMN finds no such table (#18156). Mirror
        // the Informix arm and the data-layer `quote_table_identifier` Sundb branch (#12002).
        assert_eq!(quote_ident(StructureDialect::Sundb, "t_demo"), "t_demo");
        assert_eq!(quote_ident(StructureDialect::Sundb, "STATUS"), "STATUS");
        assert_eq!(quote_ident(StructureDialect::Sundb, "_seq$1"), "_seq$1");
        // Names that genuinely need a delimiter keep the quoted, escaped form.
        assert_eq!(quote_ident(StructureDialect::Sundb, "user name"), "\"user name\"");
        assert_eq!(quote_ident(StructureDialect::Sundb, "user\"name"), "\"user\"\"name\"");
        assert_eq!(quote_ident(StructureDialect::Sundb, "Order\"Code"), "\"Order\"\"Code\"");
        assert_eq!(quote_ident(StructureDialect::Sundb, ""), "\"\"");
        // Reserved words stay quoted: baring one is a syntax error, while a quoted reserved
        // word still exact-matches the stored name. `STATUS`/`YEAR` stay bare — they are not
        // in the reserved subset, matching #18156's own report and #12002's assertion.
        assert_eq!(quote_ident(StructureDialect::Sundb, "ORDER"), "\"ORDER\"");
        assert_eq!(quote_ident(StructureDialect::Sundb, "comment"), "\"comment\"");
        assert_eq!(quote_ident(StructureDialect::Sundb, "User"), "\"User\"");
        // The Informix arm keeps its original behavior (no keyword gate, as before).
        assert_eq!(quote_ident(StructureDialect::Informix, "t_demo"), "t_demo");
        assert_eq!(quote_ident(StructureDialect::Informix, "ORDER"), "ORDER");
        assert_eq!(quote_ident(StructureDialect::Informix, "user\"name"), "\"user\"\"name\"");
        // Other ANSI-quote dialects are unchanged.
        assert_eq!(quote_ident(StructureDialect::Postgres, "t_demo"), "\"t_demo\"");
    }
}

/// Format an identifier that will be created by a CREATE/ADD statement.
///
/// This is deliberately separate from `quote_ident`: metadata-backed DDL must preserve the
/// exact spelling of an existing quoted Oracle object, while a newly entered ordinary name
/// should use Oracle's normal case-insensitive identifier semantics.
pub(super) fn quote_new_ident(database_type: Option<DatabaseType>, dialect: StructureDialect, name: &str) -> String {
    quote_new_ident_with(database_type, dialect, name, None)
}

pub(super) fn quote_new_ident_with(
    database_type: Option<DatabaseType>,
    dialect: StructureDialect,
    name: &str,
    identifier_quote: Option<&str>,
) -> String {
    if database_type == Some(DatabaseType::Oracle) && dialect == StructureDialect::Oracle {
        oracle_new_object_reference(name)
    } else {
        quote_ident_with(dialect, name, identifier_quote)
    }
}

/// The stored name corresponding to the same creation rule as `quote_new_ident`.
pub(super) fn created_identifier_name(
    database_type: Option<DatabaseType>,
    dialect: StructureDialect,
    name: &str,
) -> String {
    if database_type == Some(DatabaseType::Oracle)
        && dialect == StructureDialect::Oracle
        && is_simple_oracle_identifier(name)
        && !is_oracle_reserved_identifier(name)
    {
        name.to_ascii_uppercase()
    } else {
        name.to_owned()
    }
}

/// Reference spelling that resolves to an object created through [`quote_new_ident`]'s Oracle path.
///
/// Plain Oracle identifiers are created unquoted and are therefore stored uppercase-folded; a
/// later reference with the same unquoted spelling folds to the same object.  Names that had to
/// stay quoted at creation (special characters, reserved words) keep exact quoting here too, so
/// generated references always line up with the created object.
pub fn oracle_new_object_reference(name: &str) -> String {
    if is_simple_oracle_identifier(name) && !is_oracle_reserved_identifier(name) {
        name.to_string()
    } else {
        quote_ident(StructureDialect::Oracle, name)
    }
}

fn is_simple_oracle_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic() && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '$' || ch == '#')
}

// sqlparser maintains the shared SQL keyword vocabulary used by this crate. It intentionally
// includes more than Oracle's reserved words, so the conservative check is supplemented only
// with Oracle-specific legacy words missing from that maintained list instead of copying a
// separate several-hundred-entry keyword table here.
const ORACLE_RESERVED_WORDS_MISSING_FROM_SQLPARSER: &[&str] =
    &["MAXEXTENTS", "NOAUDIT", "ROWID", "ROWNUM", "SUCCESSFUL", "UID"];

fn is_oracle_reserved_identifier(name: &str) -> bool {
    sqlparser::keywords::ALL_KEYWORDS.iter().any(|keyword| keyword.eq_ignore_ascii_case(name))
        || ORACLE_RESERVED_WORDS_MISSING_FROM_SQLPARSER.iter().any(|keyword| keyword.eq_ignore_ascii_case(name))
}

pub(super) fn spark_string(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "\\'"))
}

pub(super) fn quote_string(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn is_sql_string_literal(value: &str) -> bool {
    let trimmed = value.trim();
    let Some(inner) = trimmed.strip_prefix('\'').and_then(|value| value.strip_suffix('\'')) else {
        return false;
    };

    let mut chars = inner.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\'' && chars.next_if_eq(&'\'').is_none() {
            return false;
        }
    }
    true
}

pub fn sqlserver_unicode_string_literal(value: &str) -> Option<String> {
    let mut candidate = value.trim();
    let mut parenthesis_depth = 0usize;

    loop {
        if let Some(literal) = candidate.strip_prefix('N').or_else(|| candidate.strip_prefix('n')) {
            if is_sql_string_literal(literal) {
                return Some(format!("{}N{}{}", "(".repeat(parenthesis_depth), literal, ")".repeat(parenthesis_depth)));
            }
        }
        if is_sql_string_literal(candidate) {
            return Some(format!("{}N{}{}", "(".repeat(parenthesis_depth), candidate, ")".repeat(parenthesis_depth)));
        }

        let inner = candidate.strip_prefix('(')?.strip_suffix(')')?;
        parenthesis_depth += 1;
        candidate = inner.trim();
    }
}

fn postgres_string_default_literal(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    let inner = trimmed.strip_prefix('\'')?;
    let mut literal_end = 1;
    let mut chars = inner.char_indices().peekable();
    while let Some((index, ch)) = chars.next() {
        if ch == '\'' {
            if chars.next_if(|(_, next)| *next == '\'').is_some() {
                continue;
            }
            literal_end += index + ch.len_utf8();
            break;
        }
    }
    if literal_end == 1 {
        return None;
    }

    let literal = &trimmed[..literal_end];
    if !is_sql_string_literal(literal) {
        return None;
    }
    let cast_type = trimmed[literal_end..].trim().strip_prefix("::")?.trim();
    if is_postgres_textual_cast_type(cast_type) {
        Some(literal)
    } else {
        None
    }
}

fn is_postgres_textual_cast_type(value: &str) -> bool {
    let normalized =
        value.trim().trim_matches('"').split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_lowercase();
    let base_type = normalized.split('(').next().unwrap_or(&normalized).trim();
    matches!(
        base_type,
        "char"
            | "character"
            | "varchar"
            | "character varying"
            | "text"
            | "bpchar"
            | "name"
            | "json"
            | "jsonb"
            | "xml"
            | "bytea"
            | "uuid"
    )
}

pub fn clean(value: &str) -> String {
    value.trim().to_string()
}

pub(super) fn is_protected_manticore_id_column(dialect: StructureDialect, column_name: &str) -> bool {
    dialect == StructureDialect::ManticoreSearch && column_name.trim().eq_ignore_ascii_case("id")
}

pub(super) fn is_temporal_type_for_default(dialect: StructureDialect, base_type: &str) -> bool {
    let normalized = base_type.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_lowercase();
    match dialect {
        StructureDialect::Db2 => matches!(
            normalized.as_str(),
            "date" | "time" | "timestamp" | "timestamp with time zone" | "timestamp without time zone"
        ),
        StructureDialect::Mysql | StructureDialect::Doris => {
            matches!(normalized.as_str(), "date" | "datetime" | "timestamp" | "time" | "year")
        }
        StructureDialect::Postgres | StructureDialect::Sundb => {
            matches!(
                normalized.as_str(),
                "date"
                    | "time"
                    | "time without time zone"
                    | "time with time zone"
                    | "timestamp"
                    | "timestamp without time zone"
                    | "timestamp with time zone"
                    | "interval"
                    | "timetz"
                    | "timestamptz"
            ) || normalized.starts_with("interval ")
        }
        StructureDialect::SqlServer => matches!(
            normalized.as_str(),
            "date" | "time" | "datetime" | "datetime2" | "smalldatetime" | "datetimeoffset"
        ),
        StructureDialect::Oracle | StructureDialect::Dameng | StructureDialect::Oscar => matches!(
            normalized.as_str(),
            "date"
                | "timestamp"
                | "timestamp with time zone"
                | "timestamp with local time zone"
                | "interval year to month"
                | "interval day to second"
        ),
        StructureDialect::H2 => {
            matches!(
                normalized.as_str(),
                "date"
                    | "time"
                    | "time without time zone"
                    | "time with time zone"
                    | "timestamp"
                    | "timestamp without time zone"
                    | "timestamp with time zone"
            ) || normalized.starts_with("interval ")
        }
        StructureDialect::ClickHouse => {
            matches!(normalized.as_str(), "date" | "date32" | "datetime" | "datetime64")
        }
        StructureDialect::Sqlite => {
            matches!(normalized.as_str(), "date" | "datetime" | "timestamp" | "time")
        }
        StructureDialect::Informix => matches!(normalized.as_str(), "date" | "datetime"),
        _ => false,
    }
}

pub(super) fn is_temporal_expression(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.contains('(') || trimmed.contains(')') {
        return true;
    }
    trimmed.chars().all(|c| c.is_ascii_alphabetic() || c == '_')
}

/// Splits a MySQL temporal default that the structure editor's preset field
/// stores as one string, e.g. `CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`,
/// into its default and on-update expressions. Rendering the whole value as a
/// string literal produced
/// `DEFAULT 'CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'`, which MySQL
/// rejects with `ERROR 1067 (42000): Invalid default value` (#14166).
fn split_mysql_temporal_on_update(value: &str) -> Option<(&str, &str)> {
    let trimmed = value.trim();
    let lower = trimmed.to_ascii_lowercase();
    let keyword = "on update";
    let index = lower.find(keyword)?;
    let before = &trimmed[..index];
    let after_index = index + keyword.len();
    let after = &trimmed[after_index..];
    // The keyword must stand alone: a default text such as `'on update'` or
    // `foo_on_update_bar` is not a clause.
    if !before.chars().last().is_some_and(char::is_whitespace) || !after.chars().next().is_some_and(char::is_whitespace)
    {
        return None;
    }
    let default_expr = before.trim();
    let on_update_expr = after.trim();
    if default_expr.is_empty() || on_update_expr.is_empty() {
        return None;
    }
    // MySQL only accepts CURRENT_TIMESTAMP[(precision)] after ON UPDATE. The
    // default side may also be a string literal, e.g.
    // `'2020-01-01 00:00:00' ON UPDATE CURRENT_TIMESTAMP`.
    if !is_mysql_current_timestamp_expression(on_update_expr) {
        return None;
    }
    let safe_default = is_sql_string_literal(default_expr) || is_safe_mysql_temporal_expression(default_expr);
    if !safe_default {
        return None;
    }
    Some((default_expr, on_update_expr))
}

fn is_mysql_current_timestamp_expression(expr: &str) -> bool {
    let lower = expr.trim().to_ascii_lowercase();
    if lower == "current_timestamp" {
        return true;
    }
    let Some(rest) = lower.strip_prefix("current_timestamp(") else {
        return false;
    };
    let Some(precision) = rest.strip_suffix(')') else {
        return false;
    };
    precision.parse::<u8>().is_ok_and(|value| value <= 6)
}

/// Bare temporal expressions are passed through unquoted. Reject quotes,
/// comments and statement separators so a default text cannot escape the
/// column clause.
fn is_safe_mysql_temporal_expression(expr: &str) -> bool {
    is_temporal_expression(expr)
        && !expr.contains('\'')
        && !expr.contains('"')
        && !expr.contains(';')
        && !expr.contains("--")
        && !expr.contains("/*")
}

/// Whether a MySQL temporal default value already contains an `ON UPDATE`
/// clause, so the caller must not append the separate `extra`-driven clause and
/// emit `ON UPDATE` twice.
pub(super) fn mysql_temporal_default_carries_on_update(value: &str) -> bool {
    split_mysql_temporal_on_update(value).is_some()
}

pub(super) fn is_string_type_for_default(dialect: StructureDialect, base_type: &str) -> bool {
    let normalized = base_type.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_lowercase();
    match dialect {
        StructureDialect::Db2 => matches!(
            normalized.as_str(),
            "char"
                | "character"
                | "varchar"
                | "character varying"
                | "clob"
                | "graphic"
                | "vargraphic"
                | "dbclob"
                | "nchar"
                | "nvarchar"
        ),
        StructureDialect::Mysql | StructureDialect::Doris => matches!(
            normalized.as_str(),
            "char"
                | "varchar"
                | "tinytext"
                | "text"
                | "mediumtext"
                | "longtext"
                | "binary"
                | "varbinary"
                | "tinyblob"
                | "blob"
                | "mediumblob"
                | "longblob"
                | "enum"
                | "set"
                | "json"
                | "nvarchar"
                | "nchar"
                | "long"
        ),
        StructureDialect::Postgres => matches!(
            normalized.as_str(),
            "char"
                | "character"
                | "varchar"
                | "character varying"
                | "text"
                | "bpchar"
                | "name"
                | "json"
                | "jsonb"
                | "xml"
                | "bytea"
                | "uuid"
        ),
        StructureDialect::SqlServer => matches!(
            normalized.as_str(),
            "char" | "varchar" | "nchar" | "nvarchar" | "text" | "ntext" | "xml" | "uniqueidentifier" | "sysname"
        ),
        StructureDialect::Oracle | StructureDialect::Dameng | StructureDialect::Oscar => matches!(
            normalized.as_str(),
            "char" | "nchar" | "varchar2" | "nvarchar2" | "clob" | "nclob" | "long" | "raw" | "long raw" | "bfile"
        ),
        StructureDialect::H2 | StructureDialect::Sundb => matches!(
            normalized.as_str(),
            "char"
                | "character"
                | "varchar"
                | "character varying"
                | "text"
                | "clob"
                | "binary"
                | "varbinary"
                | "blob"
                | "uuid"
                | "json"
        ),
        StructureDialect::ClickHouse => matches!(normalized.as_str(), "string" | "fixedstring" | "uuid" | "json"),
        StructureDialect::Sqlite => {
            matches!(normalized.as_str(), "text" | "varchar" | "char" | "character" | "clob" | "nvarchar" | "nchar")
        }
        StructureDialect::Informix => matches!(
            normalized.as_str(),
            "char"
                | "character"
                | "varchar"
                | "character varying"
                | "nvarchar"
                | "nchar"
                | "text"
                | "clob"
                | "lvarchar"
                | "byte"
                | "blob"
        ),
        _ => false,
    }
}

fn db2_lob_default(base_type: &str, value: &str) -> Option<String> {
    let lob = match base_type.to_ascii_uppercase().as_str() {
        "BLOB" | "BINARY LARGE OBJECT" => "BLOB",
        "CLOB" => "CLOB",
        "DBCLOB" => "DBCLOB",
        _ => return None,
    };
    let literal = |text: &str| {
        is_sql_string_literal(text)
            || text
                .strip_prefix(['X', 'x'])
                .and_then(|s| s.strip_prefix('\''))
                .and_then(|s| s.strip_suffix('\''))
                .is_some_and(|hex| hex.len() % 2 == 0 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
    };
    if let Some((function, arg)) = value.strip_suffix(')').and_then(|s| s.split_once('(')) {
        let function = function.trim().to_ascii_uppercase();
        let function = function.strip_prefix("SYSIBM.").unwrap_or(&function);
        let arg = arg.trim();
        if arg.is_empty() && function.strip_prefix("EMPTY_") == Some(lob) {
            return Some(value.to_string());
        }
        if lob == "BLOB"
            && function == "BLOB"
            && (literal(arg)
                || matches!(
                    arg.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_uppercase().as_str(),
                    "CURRENT USER"
                        | "CURRENT_USER"
                        | "SESSION_USER"
                        | "SYSTEM_USER"
                        | "USER"
                        | "CURRENT SCHEMA"
                        | "CURRENT_SCHEMA"
                ))
        {
            return Some(value.to_string());
        }
    }
    // Db2 requires a BLOB cast around the default constant, including quoted strings.
    if lob != "BLOB" {
        return None;
    }
    Some(if literal(value) { format!("BLOB({value})") } else { format!("BLOB({})", quote_string(value)) })
}

pub(super) fn format_default_for_sql(dialect: StructureDialect, data_type: &str, default_value: &str) -> String {
    if default_value.is_empty() {
        return String::new();
    }
    let base_type = data_type.split('(').next().unwrap_or(data_type).trim();
    if dialect == StructureDialect::Db2 {
        if let Some(default) = db2_lob_default(base_type, default_value) {
            return default;
        }
        if is_sql_string_literal(default_value) {
            return default_value.to_string();
        }
        if is_temporal_type_for_default(dialect, base_type) {
            let register = default_value.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_uppercase();
            if matches!(
                register.as_str(),
                "CURRENT DATE"
                    | "CURRENT TIME"
                    | "CURRENT TIMESTAMP"
                    | "CURRENT_DATE"
                    | "CURRENT_TIME"
                    | "CURRENT_TIMESTAMP"
            ) {
                return default_value.to_string();
            }
            return quote_string(default_value);
        }
        if is_string_type_for_default(dialect, base_type) {
            return quote_string(default_value);
        }
    }
    if is_temporal_type_for_default(dialect, base_type) {
        if dialect == StructureDialect::Mysql {
            if let Some((default_expr, on_update_expr)) = split_mysql_temporal_on_update(default_value) {
                return format!(
                    "{} ON UPDATE {}",
                    mysql_temporal_default_with_column_precision(dialect, data_type, default_expr),
                    mysql_temporal_default_with_column_precision(dialect, data_type, on_update_expr)
                );
            }
        }
        if is_temporal_expression(default_value) {
            return mysql_temporal_default_with_column_precision(dialect, data_type, default_value);
        }
        return quote_string(default_value);
    }
    if is_string_type_for_default(dialect, base_type) {
        if dialect == StructureDialect::SqlServer
            && matches!(base_type.to_ascii_lowercase().as_str(), "nchar" | "nvarchar" | "ntext" | "sysname")
        {
            if let Some(literal) = sqlserver_unicode_string_literal(default_value) {
                return literal;
            }
            if default_value.contains('(') || default_value.contains(')') {
                return default_value.to_string();
            }
            return format!("N{}", quote_string(default_value));
        }
        // Only skip quoting for function-call expressions like `gen_random_uuid()`.
        // Simple identifiers like `CURRENT_TIMESTAMP` are not valid defaults for string columns.
        if is_sql_string_literal(default_value)
            || (dialect == StructureDialect::Postgres && postgres_string_default_literal(default_value).is_some())
            || default_value.contains('(')
            || default_value.contains(')')
        {
            return default_value.to_string();
        }
        return quote_string(default_value);
    }
    default_value.to_string()
}

/// MySQL requires a `CURRENT_TIMESTAMP` default on a fractional-precision
/// temporal column to spell out the column's precision (`datetime(3)` needs
/// `DEFAULT CURRENT_TIMESTAMP(3)`), otherwise the statement fails with
/// `ERROR 1067 (42000): Invalid default value`. Complete a bare
/// `CURRENT_TIMESTAMP` with the precision parsed from the data type; a value
/// that already carries parentheses is passed through unchanged.
fn mysql_temporal_default_with_column_precision(
    dialect: StructureDialect,
    data_type: &str,
    default_value: &str,
) -> String {
    let trimmed = default_value.trim();
    if dialect != StructureDialect::Mysql || !trimmed.eq_ignore_ascii_case("current_timestamp") {
        return default_value.to_string();
    }
    match mysql_temporal_precision(data_type) {
        Some(fsp) => format!("{trimmed}({fsp})"),
        None => default_value.to_string(),
    }
}

pub fn normalize_default(value: Option<&String>) -> String {
    let trimmed = value.map(|value| value.trim()).unwrap_or("");
    if trimmed.eq_ignore_ascii_case("null") {
        String::new()
    } else if let Some(literal) = postgres_string_default_literal(trimmed) {
        literal.to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn original_default(column: &EditableStructureColumn) -> String {
    normalize_default(column.original.as_ref().and_then(|original| original.column_default.as_ref()))
}

pub fn original_comment(column: &EditableStructureColumn) -> String {
    clean(column.original.as_ref().and_then(|original| original.comment.as_deref()).unwrap_or(""))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlserver_unicode_defaults_use_unicode_literals_without_double_quoting() {
        assert_eq!(format_default_for_sql(StructureDialect::SqlServer, "nvarchar(50)", "中文"), "N'中文'");
        assert_eq!(format_default_for_sql(StructureDialect::SqlServer, "nchar(5)", "'中文'"), "N'中文'");
        assert_eq!(format_default_for_sql(StructureDialect::SqlServer, "sysname", "n'guest'"), "N'guest'");
        assert_eq!(format_default_for_sql(StructureDialect::SqlServer, "nvarchar(50)", "('中文')"), "(N'中文')");
        assert_eq!(format_default_for_sql(StructureDialect::SqlServer, "nvarchar(50)", "((N'中文'))"), "((N'中文'))");
        assert_eq!(
            format_default_for_sql(StructureDialect::SqlServer, "nvarchar(max)", "CONCAT(N'a', N'b')"),
            "CONCAT(N'a', N'b')"
        );
        assert_eq!(format_default_for_sql(StructureDialect::SqlServer, "varchar(50)", "中文"), "'中文'");
    }
}
