use crate::models::connection::DatabaseType;
use percent_encoding::percent_decode_str;

use super::capabilities::{is_schema_aware, is_simple_informix_identifier};

pub const SQLSERVER_LINKED_SCHEMA_PREFIX: &str = "__dbx_sqlserver_linked__:";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqlServerLinkedSchemaRef {
    pub server: String,
    pub catalog: String,
    pub schema: String,
}

pub fn parse_sqlserver_linked_schema_ref(schema: &str) -> Option<SqlServerLinkedSchemaRef> {
    let payload = schema.strip_prefix(SQLSERVER_LINKED_SCHEMA_PREFIX)?;
    let mut parts = payload.split('|');
    let server = decode_linked_schema_part(parts.next()?)?;
    let catalog = decode_linked_schema_part(parts.next()?)?;
    let schema = decode_linked_schema_part(parts.next()?)?;
    if parts.next().is_some() || server.trim().is_empty() || catalog.trim().is_empty() || schema.trim().is_empty() {
        return None;
    }
    Some(SqlServerLinkedSchemaRef { server, catalog, schema })
}

pub fn sqlserver_linked_table_name(linked: &SqlServerLinkedSchemaRef, table_name: &str) -> String {
    [linked.server.as_str(), linked.catalog.as_str(), linked.schema.as_str(), table_name]
        .into_iter()
        .map(|part| quote_table_identifier(Some(DatabaseType::SqlServer), part))
        .collect::<Vec<_>>()
        .join(".")
}

fn decode_linked_schema_part(value: &str) -> Option<String> {
    percent_decode_str(value).decode_utf8().ok().map(|value| value.into_owned())
}

pub fn qualified_table_name(database_type: Option<DatabaseType>, schema: Option<&str>, table_name: &str) -> String {
    if database_type == Some(DatabaseType::Iotdb) {
        let table_name = quote_table_identifier(database_type, table_name);
        let schema = schema.map(str::trim).filter(|schema| !schema.is_empty());
        if let Some(schema) = schema {
            if table_name == schema || table_name.starts_with(&format!("{schema}.")) {
                return table_name;
            }
            return format!("{}.{}", quote_table_identifier(database_type, schema), table_name);
        }
        return table_name;
    }
    let supports_qualifier = (database_type.is_some_and(is_schema_aware)
        && database_type != Some(DatabaseType::Gbase8s))
        || matches!(
            database_type,
            Some(DatabaseType::Mysql | DatabaseType::Goldendb | DatabaseType::StarRocks | DatabaseType::Doris)
        );
    if supports_qualifier
        && database_type != Some(DatabaseType::Jdbc)
        && schema.is_some_and(|schema| !schema.trim().is_empty())
    {
        if database_type == Some(DatabaseType::SqlServer) {
            if let Some(linked) = schema.and_then(parse_sqlserver_linked_schema_ref) {
                return sqlserver_linked_table_name(&linked, table_name);
            }
        }
        return format!(
            "{}.{}",
            quote_table_identifier(database_type, schema.unwrap()),
            quote_table_identifier(database_type, table_name)
        );
    }
    quote_table_identifier(database_type, table_name)
}

pub fn is_tdengine_jdbc(database_type: Option<DatabaseType>, driver_profile: Option<&str>) -> bool {
    database_type == Some(DatabaseType::Jdbc)
        && driver_profile.is_some_and(|profile| profile.trim().eq_ignore_ascii_case("tdengine"))
}

/// TDengine WebSocket statements may ignore the JDBC catalog. Prefer the database
/// selected in the sidebar, with schema as a fallback for metadata-only callers.
pub fn tdengine_table_database<'a>(database: Option<&'a str>, schema: Option<&'a str>) -> Option<&'a str> {
    [database, schema].into_iter().flatten().map(str::trim).find(|name| !name.is_empty())
}

/// Like `qualified_table_name`, but also supports 3-part names for SQL Server
/// (`<database>.<schema>.<table>`), Databricks Unity Catalog
/// (`<catalog>.<schema>.<table>`), and Doris/StarRocks external catalogs
/// (`<catalog>.<database>.<table>`). SQL parsing stores the first segment of a
/// 3-part source in `catalog`; for SQL Server that segment is its database.
/// The desktop metadata tree stores a Databricks JDBC catalog in `database`,
/// so Databricks accepts that as a fallback when `catalog` is absent.
/// Doris/StarRocks use `schema` as the middle segment when present, otherwise
/// `database`, and ignore their built-in `internal` catalog.
pub fn qualified_table_name_with_catalog(
    database_type: Option<DatabaseType>,
    catalog: Option<&str>,
    schema: Option<&str>,
    database: Option<&str>,
    table_name: &str,
) -> String {
    if database_type == Some(DatabaseType::Tdengine) {
        return qualified_table_name(database_type, tdengine_table_database(database, schema), table_name);
    }
    let catalog = catalog.map(str::trim).filter(|catalog| !catalog.is_empty());
    if database_type == Some(DatabaseType::Databricks) {
        let catalog = catalog.or_else(|| database.map(str::trim).filter(|database| !database.is_empty()));
        let schema = schema.map(str::trim).filter(|schema| !schema.is_empty());
        if let (Some(catalog), Some(schema)) = (catalog, schema) {
            return format!(
                "{}.{}.{}",
                quote_table_identifier(database_type, catalog),
                quote_table_identifier(database_type, schema),
                quote_table_identifier(database_type, table_name)
            );
        }
        return qualified_table_name(database_type, schema, table_name);
    }
    match (catalog, database_type) {
        (Some(database), Some(DatabaseType::SqlServer)) => {
            let table = qualified_table_name(database_type, schema, table_name);
            format!("{}.{}", quote_table_identifier(database_type, database), table)
        }
        (Some(catalog), Some(DatabaseType::Doris | DatabaseType::StarRocks)) if catalog != "internal" => {
            let middle = schema
                .map(str::trim)
                .filter(|schema| !schema.is_empty())
                .or_else(|| database.map(str::trim).filter(|database| !database.is_empty()));
            let table = match middle {
                Some(middle) => format!(
                    "{}.{}",
                    quote_table_identifier(database_type, middle),
                    quote_table_identifier(database_type, table_name)
                ),
                None => quote_table_identifier(database_type, table_name),
            };
            format!("{}.{}", quote_table_identifier(database_type, catalog), table)
        }
        _ => qualified_table_name(database_type, schema, table_name),
    }
}

/// Engines whose native identifier delimiter is the backtick (the MySQL/Hive
/// family plus Neo4j/Nebula). For these engines a double quote is a string
/// literal, so ANSI double-quoted identifiers cannot be replayed; callers that
/// must stay ANSI-portable (the "Standard SQL" export dialect) only deviate to
/// native quoting for this family. Keeping the list here lets
/// [`quote_table_identifier`] and its consumers share a single source of truth.
pub fn uses_backtick_identifier_quoting(database_type: Option<DatabaseType>) -> bool {
    matches!(
        database_type,
        Some(
            DatabaseType::Mysql
            | DatabaseType::ClickHouse
            | DatabaseType::Doris
            | DatabaseType::Goldendb
            | DatabaseType::StarRocks
            | DatabaseType::ManticoreSearch
            | DatabaseType::Hive
            | DatabaseType::Kyuubi
            | DatabaseType::Impala
            | DatabaseType::Argo
            | DatabaseType::Transwarp
            | DatabaseType::Spark
            | DatabaseType::Databricks
            | DatabaseType::Databend
            | DatabaseType::Tdengine
            | DatabaseType::Access
            | DatabaseType::Bigquery
            // GoogleSQL (Spanner's default dialect) quotes identifiers with backticks;
            // double quotes are string literals there, so `SELECT * FROM "users"` is a
            // syntax error. PostgreSQL-dialect Spanner databases override this through
            // the identifier quote reported by the agent on connect.
            | DatabaseType::Spanner
            | DatabaseType::Questdb
            | DatabaseType::Neo4j
            | DatabaseType::Nebula,
        )
    )
}

pub fn quote_table_identifier(database_type: Option<DatabaseType>, name: &str) -> String {
    // A name that already is a delimited identifier must not be wrapped again:
    // `"neptune"` became `"""neptune"""` and PostgreSQL rejected the statement with
    // a syntax error (#14194).
    if matches!(database_type, Some(DatabaseType::Gaussdb | DatabaseType::OpenGauss | DatabaseType::Postgres))
        && is_explicitly_quoted_identifier(name)
    {
        return name.to_string();
    }
    match database_type {
        Some(DatabaseType::Iotdb) => name.to_string(),
        // SOQL has no delimited identifiers: `SELECT * FROM "Account"` fails with
        // MALFORMED_QUERY, and double quotes are string literals there. Object and
        // field API names are always sent bare.
        Some(DatabaseType::Salesforce) => name.to_string(),
        // JDBC connections use the driver-reported identifier quote string
        // (DatabaseMetaData.getIdentifierQuoteString()) inside the JDBC agent,
        // so the Rust layer passes identifiers through unquoted.
        Some(DatabaseType::Jdbc) => name.to_string(),
        // Nebula belongs to the backtick family but escapes backslashes as well as
        // backticks, so it is matched before the shared backtick arm below.
        Some(DatabaseType::Nebula) => format!("`{}`", name.replace('\\', "\\\\").replace('`', "\\`")),
        // MySQL/Hive family and Neo4j quote identifiers with backticks. The set is
        // defined once in `uses_backtick_identifier_quoting` so the "Standard SQL"
        // export dialect and this quoting never drift apart.
        Some(db_type) if uses_backtick_identifier_quoting(Some(db_type)) => {
            format!("`{}`", name.replace('`', "``"))
        }
        Some(DatabaseType::Informix | DatabaseType::Gbase8s) if is_simple_informix_identifier(name) => name.to_string(),
        // SUNDB folds unquoted identifiers to uppercase (its JDBC driver reports
        // storesUpperCaseIdentifiers=true / supportsMixedCaseIdentifiers=false), so
        // `select * from rs_salest_budget` resolves to RS_SALEST_BUDGET. Quoting the
        // name preserves its case instead, and the generated UPDATE then finds no such
        // table (#11986). Emit simple non-reserved names unquoted, as Informix does; a
        // name that needs quoting keeps the generic double-quote form. The reserved-word
        // gate is shared with the structure editor's `quote_ident` so both Sundb arms
        // never drift apart (#18160).
        Some(DatabaseType::Sundb) if is_simple_informix_identifier(name) && !is_sundb_reserved_identifier(name) => {
            name.to_string()
        }
        // 瀚高（IvorySQL）在 Oracle 兼容模式下会把双引号标识符折叠成大写：
        // `"rmw"."orders"` 会去找 RMW.ORDERS，对库里的小写对象必然报"关系不存在"。
        // 而不加引号的名字按小写解析，能正确命中。因此小写安全名字一律不加引号，
        // 含大写/特殊字符的名字仍保留引号形式。
        Some(DatabaseType::Highgo) if is_simple_lower_identifier(name) && !is_postgres_reserved_identifier(name) => {
            name.to_string()
        }
        Some(DatabaseType::SqlServer) => format!("[{}]", name.replace(']', "]]")),
        _ => format!("\"{}\"", name.replace('"', "\"\"")),
    }
}

/// Quote an IRIS identifier only when its spelling requires a delimited name.
///
/// Caché/IRIS installations may disable delimited identifiers. The IRIS JDBC
/// preparser turns quoted names into `:%qpar(...)` parameters in that mode,
/// which is not valid in table references. Ordinary metadata names are
/// case-insensitive and can be sent unquoted; names containing separators or
/// other punctuation still need the identifier quote character.
pub fn quote_iris_identifier(name: &str, identifier_quote: Option<&str>) -> String {
    let mut chars = name.chars();
    let ordinary = chars.next().is_some_and(|first| first == '_' || first == '%' || first.is_alphabetic())
        && chars.all(|ch| ch == '_' || ch.is_alphanumeric());
    if ordinary {
        return name.to_string();
    }
    let quote = identifier_quote.map(str::trim).filter(|quote| !quote.is_empty()).unwrap_or("\"");
    format!("{quote}{}{quote}", name.replace(quote, &format!("{quote}{quote}")))
}

pub fn quote_gaussdb_jdbc_identifier(name: &str, identifier_quote: &str) -> String {
    if is_explicitly_quoted_identifier(name) {
        return name.to_string();
    }
    let quote = identifier_quote.trim();
    if quote.is_empty() {
        return name.to_string();
    }
    let requires_quote = !is_simple_lower_identifier(name)
        || is_postgres_reserved_identifier(name)
        || (quote == "`" && is_mysql_only_reserved_identifier(name));
    if !requires_quote {
        return name.to_string();
    }
    format!("{quote}{}{quote}", name.replace(quote, &format!("{quote}{quote}")))
}

fn is_explicitly_quoted_identifier(name: &str) -> bool {
    name.len() >= 2
        && ((name.starts_with('"') && name.ends_with('"'))
            || (name.starts_with('`') && name.ends_with('`'))
            || (name.starts_with('[') && name.ends_with(']')))
}

/// SUNDB keeps its reserved-word list server-side (the driver's `getSQLKeywords()` reads
/// `DICTIONARY_SCHEMA.IMPLEMENTATION_INFO@LOCAL`), so it cannot be enumerated offline. This
/// subset follows the Oracle reserved words SUNDB's DDL surface is patterned on (`DUAL`,
/// `COMMENT ON`, `SET SCHEMA`, sequence DDL) and covers the words generated statements can
/// actually emit as bare identifiers. Quoting a non-reserved name is always safe (a quoted
/// name exact-matches its stored spelling), so the list errs toward inclusion; baring a
/// missed word only risks the pre-#18156 quoted form, which was the previous behavior.
/// Notably *excluded* are names the editor legitimately meets that sqlparser would flag:
/// `STATUS` (#18156's own column), `YEAR` (#12002), `NAME`, `TYPE`, `DATA`, `COUNT`. The
/// classic Oracle list also reserves `LEVEL` (`FOR UPDATE` / `LEVEL` in hierarchical
/// queries), so it stays in the subset — quoting it costs nothing and baring it risks a
/// syntax error.
const SUNDB_RESERVED_IDENTIFIERS: &[&str] = &[
    "ACCESS",
    "ADD",
    "ALL",
    "ALTER",
    "AND",
    "ANY",
    "AS",
    "ASC",
    "AUDIT",
    "BETWEEN",
    "BY",
    "CHAR",
    "CHECK",
    "CLUSTER",
    "COLUMN",
    "COMMENT",
    "COMPRESS",
    "CONNECT",
    "CREATE",
    "CURRENT",
    "DATE",
    "DECIMAL",
    "DEFAULT",
    "DELETE",
    "DESC",
    "DISTINCT",
    "DROP",
    "ELSE",
    "EXCLUSIVE",
    "EXISTS",
    "FILE",
    "FLOAT",
    "FOR",
    "FROM",
    "GRANT",
    "GROUP",
    "HAVING",
    "IDENTIFIED",
    "IMMEDIATE",
    "IN",
    "INCREMENT",
    "INDEX",
    "INITIAL",
    "INSERT",
    "INTEGER",
    "INTERSECT",
    "INTO",
    "IS",
    "LEVEL",
    "LIKE",
    "LOCK",
    "LONG",
    "MAXEXTENTS",
    "MINUS",
    "MLSLABEL",
    "MODE",
    "MODIFY",
    "NOAUDIT",
    "NOCOMPRESS",
    "NOT",
    "NOWAIT",
    "NULL",
    "NUMBER",
    "OF",
    "OFFLINE",
    "ON",
    "ONLINE",
    "OPTION",
    "OR",
    "ORDER",
    "PCTFREE",
    "PRIOR",
    "PUBLIC",
    "RAW",
    "RENAME",
    "RESOURCE",
    "REVOKE",
    "ROW",
    "ROWID",
    "ROWNUM",
    "ROWS",
    "SELECT",
    "SESSION",
    "SET",
    "SHARE",
    "SIZE",
    "SMALLINT",
    "START",
    "SUCCESSFUL",
    "SYNONYM",
    "SYSDATE",
    "TABLE",
    "THEN",
    "TO",
    "TRIGGER",
    "UID",
    "UNION",
    "UNIQUE",
    "UPDATE",
    "USER",
    "VALIDATE",
    "VALUES",
    "VARCHAR",
    "VARCHAR2",
    "VIEW",
    "WHENEVER",
    "WHERE",
    "WITH",
];

/// Whether `name` spells a SUNDB reserved word in the conservative subset above. Shared by
/// the data layer's `quote_table_identifier` and the structure editor's `quote_ident`
/// (dbx-sql-schema) so the two Sundb arms cannot drift apart (#18160).
pub fn is_sundb_reserved_identifier(name: &str) -> bool {
    SUNDB_RESERVED_IDENTIFIERS.iter().any(|keyword| keyword.eq_ignore_ascii_case(name))
}

pub fn is_simple_lower_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first == '_' || first.is_ascii_lowercase())
        && chars.all(|ch| ch == '_' || ch == '$' || ch.is_ascii_lowercase() || ch.is_ascii_digit())
}

pub fn is_postgres_reserved_identifier(name: &str) -> bool {
    matches!(
        name,
        "all"
            | "analyse"
            | "analyze"
            | "and"
            | "any"
            | "array"
            | "as"
            | "asc"
            | "asymmetric"
            | "authorization"
            | "binary"
            | "both"
            | "case"
            | "cast"
            | "check"
            | "collate"
            | "collation"
            | "column"
            | "concurrently"
            | "constraint"
            | "create"
            | "cross"
            | "current_catalog"
            | "current_date"
            | "current_role"
            | "current_schema"
            | "current_time"
            | "current_timestamp"
            | "current_user"
            | "default"
            | "deferrable"
            | "desc"
            | "distinct"
            | "do"
            | "else"
            | "end"
            | "except"
            | "false"
            | "fetch"
            | "for"
            | "foreign"
            | "freeze"
            | "from"
            | "full"
            | "grant"
            | "group"
            | "having"
            | "ilike"
            | "in"
            | "initially"
            | "inner"
            | "intersect"
            | "into"
            | "is"
            | "isnull"
            | "join"
            | "lateral"
            | "leading"
            | "left"
            | "like"
            | "limit"
            | "localtime"
            | "localtimestamp"
            | "natural"
            | "not"
            | "notnull"
            | "null"
            | "offset"
            | "on"
            | "only"
            | "or"
            | "order"
            | "outer"
            | "overlaps"
            | "placing"
            | "primary"
            | "references"
            | "returning"
            | "right"
            | "select"
            | "session_user"
            | "similar"
            | "some"
            | "symmetric"
            | "system_user"
            | "table"
            | "tablesample"
            | "then"
            | "to"
            | "trailing"
            | "true"
            | "union"
            | "unique"
            | "user"
            | "using"
            | "variadic"
            | "verbose"
            | "when"
            | "where"
            | "window"
            | "with"
    )
}

fn is_mysql_only_reserved_identifier(name: &str) -> bool {
    matches!(
        name,
        "accessible"
            | "auto_increment"
            | "change"
            | "database"
            | "databases"
            | "delayed"
            | "describe"
            | "div"
            | "dual"
            | "enclosed"
            | "escaped"
            | "explain"
            | "force"
            | "fulltext"
            | "high_priority"
            | "ignore"
            | "index"
            | "infile"
            | "key"
            | "keys"
            | "kill"
            | "linear"
            | "lines"
            | "load"
            | "lock"
            | "low_priority"
            | "master_ssl_verify_server_cert"
            | "maxvalue"
            | "mediumint"
            | "mod"
            | "no_write_to_binlog"
            | "optimize"
            | "optionally"
            | "outfile"
            | "partition"
            | "purge"
            | "range"
            | "read_write"
            | "regexp"
            | "release"
            | "rename"
            | "replace"
            | "require"
            | "rlike"
            | "schema"
            | "schemas"
            | "separator"
            | "show"
            | "spatial"
            | "sql_big_result"
            | "sql_calc_found_rows"
            | "sql_small_result"
            | "ssl"
            | "starting"
            | "straight_join"
            | "terminated"
            | "tinyint"
            | "unlock"
            | "unsigned"
            | "use"
            | "utc_date"
            | "utc_time"
            | "utc_timestamp"
            | "values"
            | "varbinary"
            | "varchar"
            | "write"
            | "xor"
            | "zerofill"
    )
}

pub fn normalize_where_input(where_input: Option<&str>) -> String {
    let trimmed = where_input.unwrap_or("").trim().trim_end_matches(';').trim();
    let mut chars = trimmed.chars();
    let prefix = chars.by_ref().take(5).collect::<String>();
    let predicate = if prefix.eq_ignore_ascii_case("where") { chars.as_str().trim() } else { trimmed };
    strip_enclosing_parentheses(predicate).to_string()
}

/// A predicate arrives either typed by the user or read back out of a statement an
/// earlier build produced. Built statements already carry the builder's own
/// `WHERE ( ... )` wrapper, so feeding that text back in used to nest a second layer
/// (`WHERE (( ... ))`) — visible in the data grid footer and in copied SQL (#16555).
/// Parentheses that enclose the whole predicate mean nothing to the engine, so every
/// redundant layer is dropped here. The predicate comes back bare: callers that want
/// the `WHERE ( ... )` wrapper add it themselves, and a caller that combines the
/// predicate with other conditions must group it first, since `AND` binds tighter
/// than `OR`.
fn strip_enclosing_parentheses(predicate: &str) -> &str {
    let mut current = predicate;
    while let Some(inner) = enclosing_parentheses_inner(current) {
        current = inner;
    }
    current
}

/// Returns the text inside a single parenthesis group that spans `text` entirely.
/// Quoted literals, quoted identifiers, and comments are skipped so that their
/// parentheses never affect the balance; anything else (an unbalanced group, a
/// group followed by more predicate, an empty group) is left untouched.
fn enclosing_parentheses_inner(text: &str) -> Option<&str> {
    let bytes = text.as_bytes();
    if bytes.first() != Some(&b'(') || bytes.last() != Some(&b')') {
        return None;
    }
    let mut depth = 0usize;
    let mut index = 0usize;
    while index < bytes.len() {
        match bytes[index] {
            quote @ (b'\'' | b'"' | b'`') => index = skip_quoted(bytes, index, quote),
            b'[' => index = skip_bracketed_identifier(bytes, index),
            b'-' if bytes.get(index + 1) == Some(&b'-') => {
                index = bytes[index..]
                    .iter()
                    .position(|byte| *byte == b'\n')
                    .map_or(bytes.len(), |offset| index + offset + 1);
            }
            b'/' if bytes.get(index + 1) == Some(&b'*') => {
                index = bytes[index + 2..]
                    .windows(2)
                    .position(|pair| pair == b"*/")
                    .map_or(bytes.len(), |offset| index + offset + 4);
            }
            b'(' => {
                depth += 1;
                index += 1;
            }
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return (index + 1 == bytes.len())
                        .then(|| text[1..bytes.len() - 1].trim())
                        .filter(|inner| !inner.is_empty());
                }
                index += 1;
            }
            _ => index += 1,
        }
    }
    None
}

/// `''`, `""`, and ` `` ` escape a quote inside its own literal; MySQL's backslash
/// escaping is deliberately ignored because under PostgreSQL semantics a literal
/// that merely ends in `\` would otherwise swallow its real closing quote.
fn skip_quoted(bytes: &[u8], start: usize, quote: u8) -> usize {
    let mut index = start + 1;
    while index < bytes.len() {
        if bytes[index] == quote {
            if bytes.get(index + 1) == Some(&quote) {
                index += 2;
                continue;
            }
            return index + 1;
        }
        index += 1;
    }
    bytes.len()
}

/// SQL Server brackets are identifier quotes, not grouping parentheses.
fn skip_bracketed_identifier(bytes: &[u8], start: usize) -> usize {
    let mut index = start + 1;
    while index < bytes.len() {
        if bytes[index] == b']' {
            if bytes.get(index + 1) == Some(&b']') {
                index += 2;
                continue;
            }
            return index + 1;
        }
        index += 1;
    }
    bytes.len()
}

pub fn quote_transfer_identifier(name: &str, database_type: &DatabaseType) -> String {
    match database_type {
        DatabaseType::Mysql
        | DatabaseType::ClickHouse
        | DatabaseType::Doris
        | DatabaseType::StarRocks
        | DatabaseType::Hive
        | DatabaseType::Kyuubi
        | DatabaseType::Impala
        | DatabaseType::Argo
        | DatabaseType::Transwarp
        | DatabaseType::Spark
        // TDengine treats double quotes as string literals; its identifiers take
        // backticks, so export/transfer SQL must not fall into the ANSI arm (#14540).
        | DatabaseType::Tdengine
        | DatabaseType::Questdb => format!("`{}`", name.replace('`', "``")),
        DatabaseType::SqlServer => format!("[{}]", name.replace(']', "]]")),
        _ => format!("\"{}\"", name.replace('\"', "\"\"")),
    }
}

pub fn transfer_column_identifier(name: &str, database_type: &DatabaseType, quote_target_column_names: bool) -> String {
    if quote_target_column_names
        || !matches!(database_type, DatabaseType::Gaussdb | DatabaseType::OpenGauss)
        || !is_simple_unquoted_identifier(name)
        || is_postgres_reserved_identifier(&name.to_ascii_lowercase())
    {
        quote_transfer_identifier(name, database_type)
    } else {
        name.to_string()
    }
}

fn is_simple_unquoted_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first == '_' || first.is_ascii_alphabetic())
        && chars.all(|ch| ch == '_' || ch == '$' || ch.is_ascii_alphanumeric())
}

/// Whether a PostgreSQL identifier may be written without delimiters and still
/// address the object the catalog reported. PostgreSQL folds every unquoted name
/// to lowercase, so only an all-lowercase simple name is equivalent: a catalog
/// name such as `Amount` must keep its quotes, otherwise `Amount` folds to
/// `amount` and addresses a different column when both exist (#17794).
/// Reserved words and names the grammar cannot carry bare keep their quotes.
pub fn is_optional_postgres_identifier(name: &str) -> bool {
    is_simple_lower_identifier(name) && !is_postgres_reserved_identifier(name)
}

/// SAP HANA 2.0 / Cloud `RESERVED_KEYWORDS` plus core SQL reserved words that
/// must remain double-quoted in INSERT table/column references.
pub fn is_saphana_reserved_identifier(name: &str) -> bool {
    matches!(
        name,
        "ALL"
            | "ALTER"
            | "AND"
            | "ANY"
            | "ARRAY"
            | "AS"
            | "ASC"
            | "AUTHORIZATION"
            | "BEFORE"
            | "BEGIN"
            | "BETWEEN"
            | "BOTH"
            | "BY"
            | "CASE"
            | "CAST"
            | "CHAR"
            | "CHECK"
            | "COLUMN"
            | "CONDITION"
            | "CONNECT"
            | "CONSTRAINT"
            | "CREATE"
            | "CROSS"
            | "CUBE"
            | "CURRENT"
            | "CURRENT_CONNECTION"
            | "CURRENT_DATE"
            | "CURRENT_OBJECT_SCHEMA"
            | "CURRENT_SCHEMA"
            | "CURRENT_TIME"
            | "CURRENT_TIMESTAMP"
            | "CURRENT_TIMEZONE"
            | "CURRENT_TRANSACTION_ISOLATION_LEVEL"
            | "CURRENT_USER"
            | "CURRENT_UTCDATE"
            | "CURRENT_UTCTIME"
            | "CURRENT_UTCTIMESTAMP"
            | "CURRVAL"
            | "CURSOR"
            | "DATE"
            | "DECLARE"
            | "DEFAULT"
            | "DELETE"
            | "DESC"
            | "DISTINCT"
            | "DO"
            | "DROP"
            | "ELSE"
            | "ELSEIF"
            | "END"
            | "ESCAPE"
            | "EXCEPT"
            | "EXCEPTION"
            | "EXEC"
            | "EXECUTE"
            | "EXISTS"
            | "EXPLAIN"
            | "FALSE"
            | "FETCH"
            | "FOR"
            | "FOREIGN"
            | "FROM"
            | "FULL"
            | "GRANT"
            | "GROUP"
            | "GROUPING"
            | "HAVING"
            | "IF"
            | "IN"
            | "INDEX"
            | "INNER"
            | "INOUT"
            | "INSERT"
            | "INTERSECT"
            | "INTO"
            | "IS"
            | "JOIN"
            | "KEY"
            | "LATERAL"
            | "LEADING"
            | "LEFT"
            | "LIKE"
            | "LIMIT"
            | "LOCAL"
            | "LOOP"
            | "MERGE"
            | "MINUS"
            | "NATURAL"
            | "NCHAR"
            | "NEXTVAL"
            | "NOT"
            | "NULL"
            | "OF"
            | "OFFSET"
            | "ON"
            | "ONLY"
            | "OR"
            | "ORDER"
            | "OUT"
            | "OUTER"
            | "OVER"
            | "PARTITION"
            | "PRIMARY"
            | "PRIOR"
            | "PROCEDURE"
            | "PUBLIC"
            | "RANGE"
            | "RECURSIVE"
            | "REFERENCES"
            | "REPLACE"
            | "RETURN"
            | "RETURNS"
            | "REVERSE"
            | "REVOKE"
            | "RIGHT"
            | "ROLLUP"
            | "ROW"
            | "ROWID"
            | "ROWS"
            | "SCHEMA"
            | "SELECT"
            | "SESSION_USER"
            | "SET"
            | "SOME"
            | "SQL"
            | "START"
            | "SYSUUID"
            | "TABLE"
            | "TABLESAMPLE"
            | "THEN"
            | "TIME"
            | "TIMESTAMP"
            | "TO"
            | "TOP"
            | "TRAILING"
            | "TRIGGER"
            | "TRUE"
            | "UNION"
            | "UNIQUE"
            | "UNKNOWN"
            | "UNNEST"
            | "UPDATE"
            | "UPSERT"
            | "USER"
            | "USING"
            | "UTCTIMESTAMP"
            | "VALUES"
            | "VIEW"
            | "WHEN"
            | "WHERE"
            | "WHILE"
            | "WINDOW"
            | "WITH"
            | "WITHIN"
    )
}

/// Returns `true` when `name` is a safe unquoted SAP HANA simple identifier.
///
/// SAP HANA folds unquoted simple identifiers to uppercase, so only uppercase
/// non-reserved ASCII names matching `^[A-Z_][A-Z0-9_$#]*$` can safely omit
/// double quotes without changing identifier identity or breaking parsing.
pub fn is_safe_unquoted_saphana_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_uppercase() || first == '_')
        && chars.all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || matches!(ch, '_' | '$' | '#'))
        && !is_saphana_reserved_identifier(name)
}

/// Quotes a SAP HANA INSERT identifier only when double quotes are required to
/// preserve exact case, special characters, or reserved keywords.
pub fn quote_saphana_insert_identifier(name: &str) -> String {
    if is_safe_unquoted_saphana_identifier(name) {
        name.to_string()
    } else {
        format!("\"{}\"", name.replace('"', "\"\""))
    }
}

/// Formats a SAP HANA INSERT table reference (`SCHEMA.TABLE` or `TABLE`),
/// omitting double quotes on segments that are safe unquoted identifiers.
pub fn qualified_saphana_insert_table_name(schema: Option<&str>, table_name: &str) -> String {
    let table = quote_saphana_insert_identifier(table_name);
    schema
        .filter(|schema| !schema.trim().is_empty())
        .map(|schema| format!("{}.{table}", quote_saphana_insert_identifier(schema)))
        .unwrap_or(table)
}

/// Unquotes safe uppercase SAP HANA identifier segments inside an already
/// formatted dotted table reference (e.g. `"APP"."USERS"` -> `APP.USERS`,
/// `"APP"."MixedCase"` -> `APP."MixedCase"`), preserving unsafe segments and
/// malformed references verbatim.
pub fn unquote_optional_saphana_qualified_name(reference: &str) -> String {
    let bytes = reference.as_bytes();
    let mut parts = Vec::new();
    let mut index = 0usize;
    while index < bytes.len() {
        let start = index;
        if bytes[index] == b'"' {
            index += 1;
            let mut unescaped = String::new();
            let mut closed = false;
            while index < bytes.len() {
                if bytes[index] == b'"' {
                    if bytes.get(index + 1) == Some(&b'"') {
                        unescaped.push('"');
                        index += 2;
                        continue;
                    }
                    index += 1;
                    closed = true;
                    break;
                }
                let Some(ch) = reference[index..].chars().next() else {
                    return reference.to_string();
                };
                unescaped.push(ch);
                index += ch.len_utf8();
            }
            if !closed || (index < bytes.len() && bytes[index] != b'.') {
                return reference.to_string();
            }
            if is_safe_unquoted_saphana_identifier(&unescaped) {
                parts.push(unescaped);
            } else {
                parts.push(reference[start..index].to_string());
            }
        } else {
            while index < bytes.len() && bytes[index] != b'.' {
                if bytes[index] == b'"' {
                    return reference.to_string();
                }
                let Some(ch) = reference[index..].chars().next() else {
                    return reference.to_string();
                };
                index += ch.len_utf8();
            }
            if index == start {
                return reference.to_string();
            }
            parts.push(reference[start..index].to_string());
        }
        if index < bytes.len() {
            index += 1;
            if index == bytes.len() {
                return reference.to_string();
            }
        }
    }
    if parts.is_empty() {
        reference.to_string()
    } else {
        parts.join(".")
    }
}

/// Qualified table name for transfer SQL.
///
/// * Without catalog: produces `schema.table` (or just `table` for MySQL family).
/// * With catalog AND the database type supports external catalogs (Doris/StarRocks):
///   produces `catalog.schema.table` — the 3-part form those engines require to
///   address objects in an external (non-internal) catalog.
pub fn qualified_transfer_table(
    table_name: &str,
    schema: &str,
    database_type: &DatabaseType,
    catalog: Option<&str>,
) -> String {
    let table = quote_transfer_identifier(table_name, database_type);
    if let Some(catalog) = catalog {
        format!(
            "{}.{}.{}",
            quote_transfer_identifier(catalog, database_type),
            quote_transfer_identifier(schema, database_type),
            table
        )
    } else if schema.is_empty()
        || matches!(database_type, DatabaseType::Mysql | DatabaseType::MongoDb | DatabaseType::Questdb)
    {
        table
    } else {
        format!("{}.{}", quote_transfer_identifier(schema, database_type), table)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_an_already_quoted_postgres_identifier_intact() {
        // #14194: wrapping `"neptune"` again produced `"""neptune"""`, which
        // PostgreSQL rejected with a syntax error.
        assert_eq!(quote_table_identifier(Some(DatabaseType::Postgres), "\"neptune\""), "\"neptune\"");
        assert_eq!(quote_table_identifier(Some(DatabaseType::Postgres), "neptune"), "\"neptune\"");
        assert_eq!(
            qualified_table_name(Some(DatabaseType::Postgres), Some("\"neptune\""), "\"cron_job\""),
            "\"neptune\".\"cron_job\""
        );
    }

    #[test]
    fn still_escapes_a_quote_inside_a_plain_postgres_name() {
        assert_eq!(quote_table_identifier(Some(DatabaseType::Postgres), "we\"ird"), "\"we\"\"ird\"");
    }

    #[test]
    fn leaves_simple_lowercase_highgo_identifiers_unquoted() {
        // 瀚高 Oracle 兼容模式把双引号标识符折叠成大写，小写对象必须不加引号才能命中。
        assert_eq!(quote_table_identifier(Some(DatabaseType::Highgo), "v7_5_enodeb"), "v7_5_enodeb");
        assert_eq!(qualified_table_name(Some(DatabaseType::Highgo), Some("rmw"), "v7_5_enodeb"), "rmw.v7_5_enodeb");
        // 大写或关键字名字仍保留引号，避免改变其它引擎的行为。
        assert_eq!(quote_table_identifier(Some(DatabaseType::Highgo), "MixedCase"), "\"MixedCase\"");
        assert_eq!(quote_table_identifier(Some(DatabaseType::Highgo), "order"), "\"order\"");
    }

    #[test]
    fn optional_postgres_identifier_requires_the_folded_spelling() {
        // #17794: PostgreSQL folds every unquoted identifier to lowercase, so only a
        // name that already is the folded spelling may lose its quotes. `Amount`
        // would otherwise address the separate `amount` column.
        for safe in ["col_name", "amount", "_id", "col$1"] {
            assert!(is_optional_postgres_identifier(safe), "expected bare-safe: {safe}");
        }
        for quoted in ["Amount", "AMOUNT", "COL_NAME", "order", "my col", "col-name", "中文"] {
            assert!(!is_optional_postgres_identifier(quoted), "expected quoted: {quoted}");
        }
    }

    #[test]
    fn saphana_insert_identifier_omits_safe_uppercase_quotes_and_preserves_unsafe_names() {
        for safe in ["MANDT", "USERS", "APP", "ORDER_ID", "_SYS_BIC", "COL_1", "AMT$1", "TAG#1"] {
            assert!(is_safe_unquoted_saphana_identifier(safe), "expected safe: {safe}");
            assert_eq!(quote_saphana_insert_identifier(safe), safe);
        }
        for (raw, expected) in [
            ("users", "\"users\""),
            ("MixedCase", "\"MixedCase\""),
            ("ORDER", "\"ORDER\""),
            ("SELECT", "\"SELECT\""),
            ("GROUP", "\"GROUP\""),
            ("CURRENT_USER", "\"CURRENT_USER\""),
            ("TABLESAMPLE", "\"TABLESAMPLE\""),
            ("SYSUUID", "\"SYSUUID\""),
            ("/BIC/FZTEST", "\"/BIC/FZTEST\""),
            ("EVENT LOG", "\"EVENT LOG\""),
            ("A\"B", "\"A\"\"B\""),
            ("A-B", "\"A-B\""),
            ("A.B", "\"A.B\""),
            ("123ABC", "\"123ABC\""),
            ("#TEMP", "\"#TEMP\""),
            ("$ROWID$", "\"$ROWID$\""),
            ("中文列", "\"中文列\""),
            ("", "\"\""),
        ] {
            assert!(!is_safe_unquoted_saphana_identifier(raw), "expected quoted: {raw}");
            assert_eq!(quote_saphana_insert_identifier(raw), expected);
        }
    }

    #[test]
    fn saphana_qualified_insert_table_name_and_unquote_preserve_unsafe_segments() {
        assert_eq!(qualified_saphana_insert_table_name(Some("APP"), "USERS"), "APP.USERS");
        assert_eq!(qualified_saphana_insert_table_name(Some("APP"), "MixedCase"), "APP.\"MixedCase\"");
        assert_eq!(qualified_saphana_insert_table_name(Some("MixedSchema"), "USERS"), "\"MixedSchema\".USERS");
        assert_eq!(qualified_saphana_insert_table_name(Some("APP"), "ORDER"), "APP.\"ORDER\"");
        assert_eq!(qualified_saphana_insert_table_name(Some("APP"), "/BIC/FZTEST"), "APP.\"/BIC/FZTEST\"");
        assert_eq!(qualified_saphana_insert_table_name(Some(" APP"), "USERS"), r#"" APP".USERS"#);
        assert_eq!(qualified_saphana_insert_table_name(None, "USERS"), "USERS");
        assert_eq!(qualified_saphana_insert_table_name(Some("   "), "USERS"), "USERS");

        assert_eq!(unquote_optional_saphana_qualified_name("\"APP\".\"USERS\""), "APP.USERS");
        assert_eq!(unquote_optional_saphana_qualified_name("\"APP\".\"users\""), "APP.\"users\"");
        assert_eq!(unquote_optional_saphana_qualified_name("\"APP\".\"MixedCase\""), "APP.\"MixedCase\"");
        assert_eq!(unquote_optional_saphana_qualified_name("\"APP\".\"ORDER\""), "APP.\"ORDER\"");
        assert_eq!(unquote_optional_saphana_qualified_name("\"APP\".\"/BIC/FZTEST\""), "APP.\"/BIC/FZTEST\"");
        assert_eq!(unquote_optional_saphana_qualified_name("\"APP\".\"A.B\""), "APP.\"A.B\"");
        assert_eq!(unquote_optional_saphana_qualified_name("\"APP\".\"A\"\"B\""), "APP.\"A\"\"B\"");
        assert_eq!(unquote_optional_saphana_qualified_name("\"中文\".\"USERS\""), "\"中文\".USERS");
        assert_eq!(unquote_optional_saphana_qualified_name("APP.USERS"), "APP.USERS");
        assert_eq!(unquote_optional_saphana_qualified_name("\"UNCLOSED"), "\"UNCLOSED");
        assert_eq!(unquote_optional_saphana_qualified_name("\"APP\"x.\"USERS\""), "\"APP\"x.\"USERS\"");
        assert_eq!(unquote_optional_saphana_qualified_name("\"APP\"."), "\"APP\".");
    }
}
