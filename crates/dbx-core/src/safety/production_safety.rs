use crate::models::connection::{ConnectionConfig, DatabaseType};
use regex::Regex;
use sqlparser::ast::{Expr, Function, Query, Select, SetExpr, Statement, TableFactor, Visit, Visitor};
use sqlparser::dialect::{Dialect, MySqlDialect, PostgreSqlDialect};
use sqlparser::parser::Parser;
use sqlparser::tokenizer::{Token, Tokenizer};
use std::collections::{HashMap, HashSet};
use std::ops::ControlFlow;
use std::sync::LazyLock;

/// Upper bound on the tokens the PostgreSQL scope proof will hand to the parser.
///
/// The bound exists because the parser and the AST visitor recurse, and this runs on
/// MCP worker stacks. It is deliberately below the measured crash point for an
/// unoptimised 2 MiB stack (roughly 28.5k tokens on a long additive expression,
/// #14586), and pathological nesting is refused separately by
/// `MAX_SCOPE_QUERY_NESTING_DEPTH` before anything is parsed.
const MAX_SCOPE_QUERY_TOKENS: usize = 16_384;

/// Deepest bracket nesting the scope proof attempts. Bracket depth is what a
/// recursive-descent parser turns into stack frames, so bounding it keeps a
/// long-but-flat query provable while still refusing adversarial input whose token
/// count alone stays under the cap.
const MAX_SCOPE_QUERY_NESTING_DEPTH: usize = 128;

/// Function-call syntax supported by PostgreSQL scope recognition. This policy
/// is independent of the manual-transaction read proof.
const POSTGRES_SCOPE_QUERY_FUNCTIONS: &[&str] = &[
    "abs",
    "age",
    "array_agg",
    "array_length",
    "ascii",
    "avg",
    "btrim",
    "cardinality",
    "ceil",
    "ceiling",
    "char_length",
    "character_length",
    "chr",
    "coalesce",
    "concat",
    "concat_ws",
    "count",
    "current_catalog",
    "current_date",
    "current_schema",
    "current_setting",
    "current_time",
    "current_timestamp",
    "current_user",
    "date_part",
    "date_trunc",
    "decode",
    "div",
    "encode",
    "every",
    "exp",
    "floor",
    "format",
    "gen_random_uuid",
    "greatest",
    "left",
    "length",
    "localtime",
    "localtimestamp",
    "log",
    "lower",
    "lpad",
    "ltrim",
    "max",
    "md5",
    "min",
    "mod",
    "now",
    "nullif",
    "position",
    "power",
    "repeat",
    "replace",
    "reverse",
    "right",
    "round",
    "rpad",
    "rtrim",
    "sha224",
    "sha256",
    "sha384",
    "sha512",
    "sign",
    "split_part",
    "sqrt",
    "starts_with",
    "strpos",
    "string_agg",
    "substr",
    "substring",
    "sum",
    "to_char",
    "to_date",
    "to_hex",
    "to_number",
    "to_timestamp",
    "trunc",
    "unnest",
    "upper",
    "version",
];

const IDENTIFIER_PATTERN: &str = r"[A-Za-z0-9_@$#-]*[A-Za-z_@$#][A-Za-z0-9_@$#-]*";
// Match full multipart object names including omitted intermediate/leading
// qualifier positions (e.g. T-SQL `server.db..obj`, `server..dbo.obj`,
// `server...obj`, `db..obj`, `..obj`) and over-long chains (`a.b.c.d.e`) so
// positional parsing preserves every slot and fails closed on invalid or remote
// forms instead of matching a local-looking fragment.
const TARGET_NAME_PATTERN: &str = r"(?:[A-Za-z0-9_@$#-]*[A-Za-z_@$#][A-Za-z0-9_@$#-]*(?:(?:\s*\.)+\s*(?:\*|[A-Za-z0-9_@$#-]*[A-Za-z_@$#][A-Za-z0-9_@$#-]*))*|\.(?:\s*\.)*\s*(?:\*|[A-Za-z0-9_@$#-]*[A-Za-z_@$#][A-Za-z0-9_@$#-]*)(?:(?:\s*\.)+\s*(?:\*|[A-Za-z0-9_@$#-]*[A-Za-z_@$#][A-Za-z0-9_@$#-]*))*)";
const QUALIFIED_NAME_PATTERN: &str = r"(?:[A-Za-z0-9_@$#-]*[A-Za-z_@$#][A-Za-z0-9_@$#-]*(?:(?:\s*\.)+\s*(?:\*|[A-Za-z0-9_@$#-]*[A-Za-z_@$#][A-Za-z0-9_@$#-]*))+|\.(?:\s*\.)*\s*(?:\*|[A-Za-z0-9_@$#-]*[A-Za-z_@$#][A-Za-z0-9_@$#-]*)(?:(?:\s*\.)+\s*(?:\*|[A-Za-z0-9_@$#-]*[A-Za-z_@$#][A-Za-z0-9_@$#-]*))*)";

static UPDATE_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)\bUPDATE\s+(?:(?:LOW_PRIORITY|IGNORE|ONLY|OR\s+(?:ROLLBACK|ABORT|REPLACE|FAIL|IGNORE))\s+|TOP\s*(?:\(\s*[^()]*\s*\)|[0-9]+)(?:\s+PERCENT)?\s+)*({TARGET_NAME_PATTERN})"
    ))
    .expect("valid UPDATE target regex")
});
static DELETE_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)\bDELETE\s+(?:(?:LOW_PRIORITY|QUICK|IGNORE|ONLY)\s+|TOP\s*(?:\(\s*[^()]*\s*\)|[0-9]+)(?:\s+PERCENT)?\s+)*(?:FROM\s+(?:ONLY\s+)?)?({TARGET_NAME_PATTERN})"
    ))
    .expect("valid DELETE target regex")
});
static INSERT_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)\b(?:INSERT|REPLACE)\s+(?:(?:LOW_PRIORITY|HIGH_PRIORITY|DELAYED|IGNORE|OR\s+(?:ROLLBACK|ABORT|REPLACE|FAIL|IGNORE))\s+|TOP\s*(?:\(\s*[^()]*\s*\)|[0-9]+)(?:\s+PERCENT)?\s+)*(?:INTO\s+)?({TARGET_NAME_PATTERN})"
    ))
    .expect("valid INSERT target regex")
});
static MERGE_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)\bMERGE\s+(?:TOP\s*(?:\(\s*[^()]*\s*\)|[0-9]+)(?:\s+PERCENT)?\s+)?(?:INTO\s+)?({TARGET_NAME_PATTERN})"
    ))
    .expect("valid MERGE target regex")
});
static CLAUSE_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?is)\b(?:FROM|JOIN|INTO|REFERENCES)\s+(?:ONLY\s+)?({TARGET_NAME_PATTERN})"))
        .expect("valid clause target regex")
});
static USING_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?is)\bUSING\s+(?:ONLY\s+)?({TARGET_NAME_PATTERN})")).expect("valid USING target regex")
});
static MERGE_OR_DELETE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)\b(?:MERGE|DELETE)\b").expect("valid MERGE/DELETE regex"));
static LEADING_TARGET_TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?is)^\s*({TARGET_NAME_PATTERN})")).expect("valid leading target token regex")
});
static LEADING_IDENTIFIER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"(?is)^\s*({IDENTIFIER_PATTERN})")).expect("valid leading identifier regex"));
static LEADING_UPDATE_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)^\s*UPDATE\s+(?:(?:LOW_PRIORITY|IGNORE|ONLY|OR\s+(?:ROLLBACK|ABORT|REPLACE|FAIL|IGNORE))\s+|TOP\s*(?:\(\s*[^()]*\s*\)|[0-9]+)(?:\s+PERCENT)?\s+)*")
        .expect("valid leading UPDATE header regex")
});
static LEADING_DELETE_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)^\s*DELETE\s+(?:(?:LOW_PRIORITY|QUICK|IGNORE|ONLY)\s+|TOP\s*(?:\(\s*[^()]*\s*\)|[0-9]+)(?:\s+PERCENT)?\s+)*")
        .expect("valid leading DELETE header regex")
});
static LEADING_INSERT_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)^\s*(?:INSERT|REPLACE)\s+(?:(?:LOW_PRIORITY|HIGH_PRIORITY|DELAYED|IGNORE|OR\s+(?:ROLLBACK|ABORT|REPLACE|FAIL|IGNORE))\s+|TOP\s*(?:\(\s*[^()]*\s*\)|[0-9]+)(?:\s+PERCENT)?\s+)*")
        .expect("valid leading INSERT header regex")
});
static LEADING_MERGE_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)^\s*MERGE\s+(?:TOP\s*(?:\(\s*[^()]*\s*\)|[0-9]+)(?:\s+PERCENT)?\s+)?")
        .expect("valid leading MERGE header regex")
});
static UPDATE_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)\bUPDATE\s+(?:(?:LOW_PRIORITY|IGNORE|ONLY|OR\s+(?:ROLLBACK|ABORT|REPLACE|FAIL|IGNORE))\s+|TOP\s*(?:\(\s*[^()]*\s*\)|[0-9]+)(?:\s+PERCENT)?\s+)*")
        .expect("valid UPDATE header regex")
});
static DELETE_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)\bDELETE\s+(?:(?:LOW_PRIORITY|QUICK|IGNORE|ONLY)\s+|TOP\s*(?:\(\s*[^()]*\s*\)|[0-9]+)(?:\s+PERCENT)?\s+)*")
        .expect("valid DELETE header regex")
});
static SET_KEYWORD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)\bSET\b").expect("valid SET regex"));
static FROM_KEYWORD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)\bFROM\b").expect("valid FROM regex"));
static WHERE_KEYWORD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)\bWHERE\b").expect("valid WHERE regex"));
static SQLSERVER_REMOTE_ROWSET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)\b(OPENQUERY|OPENDATASOURCE|OPENROWSET)\s*\(").expect("valid remote rowset regex")
});
static APPLY_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?is)\b(?:CROSS|OUTER)\s+APPLY\s+({TARGET_NAME_PATTERN})")).expect("valid APPLY target regex")
});
static APPLY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)\b(?:CROSS|OUTER)\s+APPLY\b").expect("valid APPLY regex"));
static FROM_CLAUSE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)\bFROM\s+(.+?)(?:\b(?:WHERE|USING|GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|OFFSET|FETCH|FOR|UNION|EXCEPT|INTERSECT|JOIN)\b|$)")
        .expect("valid FROM clause regex")
});
static LEADING_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?is)^\s*({TARGET_NAME_PATTERN})(?:\s+(?:AS\s+)?{IDENTIFIER_PATTERN})?\s*$"))
        .expect("valid leading target regex")
});
static DDL_OBJECT_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)\b(?:CREATE|ALTER|DROP)\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW|INDEX|SEQUENCE|FUNCTION|PROCEDURE|ROUTINE|TRIGGER|EVENT|TYPE|SYNONYM|PACKAGE(?:\s+BODY)?)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:ONLY\s+)?({TARGET_NAME_PATTERN})"
    ))
    .expect("valid DDL object target regex")
});
static INDEX_ON_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?is)\b(?:CREATE|ALTER|DROP)\s+(?:UNIQUE\s+)?INDEX\b.*?\bON\s+({TARGET_NAME_PATTERN})"))
        .expect("valid index target regex")
});
static DATABASE_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)\b(?:CREATE|ALTER|DROP)\s+(DATABASE|SCHEMA|CATALOG)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?({IDENTIFIER_PATTERN})"
    ))
    .expect("valid database target regex")
});
static USE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"(?is)^\s*USE\s+({IDENTIFIER_PATTERN})")).expect("valid USE regex"));
static COPY_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?is)^\s*COPY\s+({TARGET_NAME_PATTERN})\s+FROM\b")).expect("valid COPY target regex")
});
static TRUNCATE_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?is)\bTRUNCATE\s+(?:TABLE\s+)?({TARGET_NAME_PATTERN})"))
        .expect("valid truncate target regex")
});
static RENAME_TABLE_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?is)\bRENAME\s+TABLE\s+({TARGET_NAME_PATTERN})\s+TO\s+({TARGET_NAME_PATTERN})"))
        .expect("valid rename table target regex")
});
static MAINTENANCE_TABLE_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)\b(?:ANALYZE|OPTIMIZE|REPAIR|CHECK)\s+(?:NO_WRITE_TO_BINLOG\s+|LOCAL\s+)?TABLE\s+({TARGET_NAME_PATTERN})"
    ))
    .expect("valid maintenance table target regex")
});
static COMMENT_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)\bCOMMENT\s+ON\s+(?:TABLE|VIEW|COLUMN|INDEX|SEQUENCE|FUNCTION|PROCEDURE|TYPE)\s+({TARGET_NAME_PATTERN})"
    ))
    .expect("valid comment target regex")
});
static ROUTINE_CALL_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?is)\b(?:CALL|EXEC|EXECUTE)\s+({QUALIFIED_NAME_PATTERN})"))
        .expect("valid routine call target regex")
});
static PRIVILEGE_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)\b(?:GRANT|REVOKE|DENY)\b.*?\bON\s+(?:(?:TABLE|SEQUENCE|FUNCTION|PROCEDURE|ROUTINE|OBJECT)\s+|OBJECT\s*::\s*)?({QUALIFIED_NAME_PATTERN})"
    ))
    .expect("valid privilege target regex")
});
static PRIVILEGE_DATABASE_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)\b(?:GRANT|REVOKE|DENY)\b.*?\bON\s+(?:DATABASE|CATALOG)(?:::|\s+)\s*({IDENTIFIER_PATTERN})"
    ))
    .expect("valid privilege database target regex")
});
static GLOBAL_PRIVILEGE_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)\b(?:GRANT|REVOKE|DENY)\b.*?\bON\s+\*\s*\.\s*\*").expect("valid global privilege target regex")
});
static GLOBAL_DDL_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)^\s*(?:CREATE|ALTER|DROP)\s+(?:USER|ROLE|LOGIN|SERVER|TABLESPACE|RESOURCE|PROFILE|ACCOUNT)\b")
        .expect("valid global DDL target regex")
});
static MULTI_TARGET_MUTATION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)^\s*(?:DROP\s+(?:TEMP(?:ORARY)?\s+)?TABLE\b.*,|RENAME\s+TABLE\b.*,)")
        .expect("valid multi-target mutation regex")
});
static FIRST_KEYWORD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(IDENTIFIER_PATTERN).expect("valid first keyword regex"));

#[derive(Default)]
struct ReferencedDatabaseAssessment {
    databases: HashSet<String>,
    linked_servers: HashSet<String>,
    uncertain: bool,
}

#[derive(Default)]
struct SqlTargetSafetyText {
    text: String,
    quoted_identifiers: HashMap<String, String>,
}

/// Returns whether the selected database inherits an explicit production marker.
pub fn is_production_database(config: &ConnectionConfig, database: &str) -> bool {
    config.is_production
        || (!database.trim().is_empty()
            && config
                .production_databases
                .iter()
                .any(|name| normalize_database_name(name) == normalize_database_name(database)))
}

/// Returns whether a MongoDB aggregation write stage targets production scope.
/// `$out` and `$merge` can name a database different from the pipeline's source
/// database, so checking only the selected database is insufficient.
pub fn mongo_pipeline_targets_production_database(
    config: &ConnectionConfig,
    active_database: &str,
    pipeline_json: &str,
) -> bool {
    if is_production_database(config, active_database) {
        return true;
    }

    let Ok(serde_json::Value::Array(stages)) = serde_json::from_str::<serde_json::Value>(pipeline_json) else {
        return true;
    };
    let mut has_write_stage = false;
    let mut uncertain = false;
    let mut targets = HashSet::new();

    for stage in stages {
        let Some(document) = stage.as_object() else {
            continue;
        };
        if let Some(target) = document.get("$out") {
            has_write_stage = true;
            match target {
                serde_json::Value::String(_) => {
                    add_mongo_current_database(&mut targets, &mut uncertain, active_database)
                }
                serde_json::Value::Object(target) => match target.get("db").and_then(serde_json::Value::as_str) {
                    Some(database) if !database.trim().is_empty() => {
                        targets.insert(database.to_string());
                    }
                    _ => uncertain = true,
                },
                _ => uncertain = true,
            }
        }
        if let Some(target) = document.get("$merge") {
            has_write_stage = true;
            match target {
                serde_json::Value::String(_) => {
                    add_mongo_current_database(&mut targets, &mut uncertain, active_database)
                }
                serde_json::Value::Object(target) => match target.get("into") {
                    Some(serde_json::Value::String(_)) => {
                        add_mongo_current_database(&mut targets, &mut uncertain, active_database)
                    }
                    Some(serde_json::Value::Object(into)) => match into.get("db").and_then(serde_json::Value::as_str) {
                        Some(database) if !database.trim().is_empty() => {
                            targets.insert(database.to_string());
                        }
                        _ => uncertain = true,
                    },
                    _ => uncertain = true,
                },
                _ => uncertain = true,
            }
        }
    }

    has_write_stage && (uncertain || targets.iter().any(|database| is_production_database(config, database)))
}

fn add_mongo_current_database(targets: &mut HashSet<String>, uncertain: &mut bool, active_database: &str) {
    if active_database.trim().is_empty() {
        *uncertain = true;
    } else {
        targets.insert(active_database.to_string());
    }
}

/// Returns whether a non-read SQL statement targets production scope.
///
/// Agent execution already classifies SQL risk with `sql_risk`; this function
/// focuses only on production scope, including qualified cross-database writes
/// such as `DELETE FROM prod_app.users` while the selected database is staging.
pub fn targets_production_database(config: &ConnectionConfig, active_database: &str, sql: &str) -> bool {
    if is_production_database(config, active_database) {
        return true;
    }

    let marked: HashSet<String> =
        config.production_databases.iter().map(|name| normalize_database_name(name)).collect();
    if marked.is_empty() {
        return false;
    }

    let assessment = referenced_databases(sql, &config.db_type, active_database, false, false);
    assessment.databases.into_iter().any(|database| marked.contains(&database))
        || !assessment.linked_servers.is_empty()
        || assessment.uncertain
}

/// Returns whether a statement references a database outside an MCP database
/// allowlist. Unlike production protection this examines read queries too:
/// `SELECT * FROM other_db.users` must not bypass a scope that was selected via
/// the request's `database` argument.
///
/// The caller is responsible for checking the active database itself. This
/// helper only adds protection for object references qualified in SQL.
pub fn sql_references_disallowed_database(
    sql: &str,
    db_type: &DatabaseType,
    active_database: &str,
    allowed_databases: &[String],
) -> bool {
    sql_database_scope_is_disallowed(sql, db_type, active_database, allowed_databases, false)
}

/// Referenced databases extracted without case folding, so collation-sensitive
/// engines such as SQL Server can resolve each candidate catalog on the server
/// instead of assuming client-side case-insensitive equality, and non-SQL-Server
/// engines can enforce exact-case target matching.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SqlReferencedDatabases {
    pub databases: HashSet<String>,
    /// Linked-server / external-server qualifiers extracted from four-part
    /// SQL Server object names (`server.database.schema.object`). Local catalog
    /// lookup cannot verify remote linked-server routing.
    pub linked_servers: HashSet<String>,
    pub uncertain: bool,
}

/// Extract database names referenced by `sql` while preserving exact identifier
/// casing and SQL Server linked-server qualifiers.
pub fn sql_referenced_databases_exact_for_connection(
    sql: &str,
    connection: &ConnectionConfig,
    active_database: &str,
) -> SqlReferencedDatabases {
    let static_postgres_query = connection.db_type.is_native_postgres_profile(connection.driver_profile.as_deref())
        && has_static_postgres_query_structure(sql);
    let mysql_cte_qualifiers = static_mysql_cte_qualifiers(sql, &connection.db_type);
    let mut assessment = referenced_databases_with_case(
        sql,
        &connection.db_type,
        active_database,
        true,
        static_postgres_query || mysql_cte_qualifiers.is_some(),
        false,
    );
    if let Some(qualifiers) = mysql_cte_qualifiers {
        assessment.databases.extend(qualifiers);
    }
    SqlReferencedDatabases {
        databases: assessment.databases,
        linked_servers: assessment.linked_servers,
        uncertain: assessment.uncertain,
    }
}

/// Uses the connection profile to recognize PostgreSQL query blocks. Compatible
/// engines with different database qualifiers keep the original scope scan.
pub fn sql_references_disallowed_database_for_connection(
    sql: &str,
    connection: &ConnectionConfig,
    active_database: &str,
    allowed_databases: &[String],
) -> bool {
    let static_postgres_query = connection.db_type.is_native_postgres_profile(connection.driver_profile.as_deref())
        && has_static_postgres_query_structure(sql);
    sql_database_scope_is_disallowed(
        sql,
        &connection.db_type,
        active_database,
        allowed_databases,
        static_postgres_query,
    )
}

fn sql_database_scope_is_disallowed(
    sql: &str,
    db_type: &DatabaseType,
    active_database: &str,
    allowed_databases: &[String],
    static_postgres_query: bool,
) -> bool {
    let allowed = allowed_databases
        .iter()
        .map(|database| normalize_database_name(database))
        .filter(|database| !database.is_empty())
        .collect::<HashSet<_>>();
    let mysql_cte_qualifiers = static_mysql_cte_qualifiers(sql, db_type);
    if mysql_cte_qualifiers
        .as_ref()
        .is_some_and(|qualifiers| qualifiers.iter().any(|qualifier| !allowed_databases.contains(qualifier)))
    {
        return true;
    }
    let assessment = referenced_databases(
        sql,
        db_type,
        active_database,
        true,
        static_postgres_query || mysql_cte_qualifiers.is_some(),
    );
    assessment.uncertain
        || !assessment.linked_servers.is_empty()
        || assessment.databases.into_iter().any(|database| !allowed.contains(&database))
}

fn normalize_database_name(value: &str) -> String {
    normalize_database_name_with_case(value, true)
}

fn normalize_database_name_with_case(value: &str, fold_case: bool) -> String {
    let trimmed = value.trim().trim_matches(|ch| matches!(ch, '`' | '"' | '[' | ']'));
    if fold_case {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_string()
    }
}

fn referenced_databases(
    sql: &str,
    db_type: &DatabaseType,
    active_database: &str,
    include_read_references: bool,
    static_postgres_query: bool,
) -> ReferencedDatabaseAssessment {
    referenced_databases_with_case(sql, db_type, active_database, include_read_references, static_postgres_query, true)
}

fn referenced_databases_with_case(
    sql: &str,
    db_type: &DatabaseType,
    active_database: &str,
    include_read_references: bool,
    static_postgres_query: bool,
    fold_case: bool,
) -> ReferencedDatabaseAssessment {
    let mut assessment = ReferencedDatabaseAssessment::default();
    let cleaned = sql_target_safety_text(sql, db_type);
    let mut use_database = String::new();
    let normalized_active_database = normalize_database_name_with_case(active_database, fold_case);

    for statement in cleaned.text.split(';').map(str::trim).filter(|statement| !statement.is_empty()) {
        let mut statement_databases = HashSet::new();
        let mut statement_linked_servers = HashSet::new();
        let statement_is_mutation = crate::query_execution_sql::is_write_sql(statement);
        if let Some(database) = USE_RE
            .captures(statement)
            .and_then(|capture| capture.get(1))
            .map(|value| {
                normalize_target_database_name_with_case(value.as_str(), &cleaned.quoted_identifiers, fold_case)
            })
            .filter(|value| !value.is_empty())
        {
            use_database = database;
            assessment.databases.insert(use_database.clone());
            continue;
        }

        if !statement_is_mutation && !include_read_references {
            continue;
        }

        let current_database =
            if use_database.is_empty() { normalized_active_database.as_str() } else { use_database.as_str() };

        if collect_qualified_target_databases(
            statement,
            db_type,
            &cleaned.quoted_identifiers,
            current_database,
            fold_case,
            &mut statement_databases,
            &mut statement_linked_servers,
            &[
                &UPDATE_TARGET_RE,
                &DELETE_TARGET_RE,
                &INSERT_TARGET_RE,
                &MERGE_TARGET_RE,
                &CLAUSE_TARGET_RE,
                &APPLY_TARGET_RE,
                &DDL_OBJECT_TARGET_RE,
                &INDEX_ON_TARGET_RE,
                &TRUNCATE_TARGET_RE,
                &MAINTENANCE_TABLE_TARGET_RE,
                &COMMENT_TARGET_RE,
                &ROUTINE_CALL_TARGET_RE,
                &PRIVILEGE_TARGET_RE,
            ],
        ) {
            assessment.uncertain = true;
        }
        if MERGE_OR_DELETE_RE.is_match(statement)
            && collect_qualified_target_database_groups(
                statement,
                db_type,
                &cleaned.quoted_identifiers,
                current_database,
                fold_case,
                &mut statement_databases,
                &mut statement_linked_servers,
                &USING_TARGET_RE,
                &[1],
            )
        {
            assessment.uncertain = true;
        }
        let mut statement_uncertain = false;
        if (statement_is_mutation || (include_read_references && !static_postgres_query))
            && analyze_statement_completeness(
                statement,
                db_type,
                &cleaned.quoted_identifiers,
                current_database,
                fold_case,
                &mut statement_databases,
                &mut statement_linked_servers,
                statement_is_mutation,
            )
        {
            statement_uncertain = true;
        }
        if collect_comma_separated_update_databases(
            statement,
            db_type,
            &cleaned.quoted_identifiers,
            current_database,
            fold_case,
            &mut statement_databases,
            &mut statement_linked_servers,
        ) {
            assessment.uncertain = true;
        }
        if collect_comma_separated_delete_databases(
            statement,
            db_type,
            &cleaned.quoted_identifiers,
            current_database,
            fold_case,
            &mut statement_databases,
            &mut statement_linked_servers,
        ) {
            assessment.uncertain = true;
        }
        if matches!(db_type, DatabaseType::SqlServer) {
            // Remote rowset functions (`OPENQUERY`, `OPENDATASOURCE`, `OPENROWSET`)
            // can route reads or mutations to external/linked servers that local
            // catalog verification cannot inspect.
            for capture in SQLSERVER_REMOTE_ROWSET_RE.captures_iter(statement) {
                if let Some(func) = capture.get(1) {
                    statement_linked_servers.insert(func.as_str().to_string());
                }
            }
        }
        let skip_legacy_comma_from_scan = statement_is_mutation
            && peel_leading_with_clause(statement)
                .ok()
                .flatten()
                .map(|(_, main_body)| main_body)
                .unwrap_or(statement)
                .split_whitespace()
                .next()
                .is_some_and(|kw| !kw.eq_ignore_ascii_case("SELECT"));
        if include_read_references
            && !static_postgres_query
            && !skip_legacy_comma_from_scan
            && collect_comma_separated_from_databases(
                statement,
                db_type,
                &cleaned.quoted_identifiers,
                current_database,
                fold_case,
                &mut statement_databases,
                &mut statement_linked_servers,
            )
        {
            assessment.uncertain = true;
        }
        if include_read_references
            && APPLY_RE.find_iter(statement).count() != APPLY_TARGET_RE.captures_iter(statement).count()
        {
            assessment.uncertain = true;
        }
        if collect_qualified_target_database_groups(
            statement,
            db_type,
            &cleaned.quoted_identifiers,
            current_database,
            fold_case,
            &mut statement_databases,
            &mut statement_linked_servers,
            &RENAME_TABLE_TARGET_RE,
            &[1, 2],
        ) {
            assessment.uncertain = true;
        }
        for capture in DATABASE_TARGET_RE.captures_iter(statement) {
            let Some(kind) = capture.get(1).map(|value| value.as_str()) else {
                continue;
            };
            if database_target_kind_means_database(kind, db_type) {
                if let Some(database) = capture
                    .get(2)
                    .map(|value| {
                        normalize_target_database_name_with_case(value.as_str(), &cleaned.quoted_identifiers, fold_case)
                    })
                    .filter(|value| !value.is_empty())
                {
                    statement_databases.insert(database);
                }
            } else if kind.eq_ignore_ascii_case("schema") && !current_database.is_empty() {
                // On schema-first engines (PostgreSQL, SQL Server, etc.),
                // CREATE/ALTER/DROP SCHEMA operates within the active database
                // rather than creating or dropping another database.
                statement_databases.insert(current_database.to_string());
            }
        }
        for capture in PRIVILEGE_DATABASE_TARGET_RE.captures_iter(statement) {
            if let Some(database) = capture
                .get(1)
                .map(|value| {
                    normalize_target_database_name_with_case(value.as_str(), &cleaned.quoted_identifiers, fold_case)
                })
                .filter(|value| !value.is_empty())
            {
                statement_databases.insert(database);
            }
        }
        if let Some(target) = COPY_TARGET_RE.captures(statement).and_then(|capture| capture.get(1)).map(|target| {
            database_from_qualified_name(
                target.as_str(),
                db_type,
                &cleaned.quoted_identifiers,
                current_database,
                fold_case,
            )
        }) {
            if target.uncertain {
                assessment.uncertain = true;
            }
            if let Some(database) = target.database.filter(|value| !value.is_empty()) {
                statement_databases.insert(database);
            }
            if let Some(linked_server) = target.linked_server.filter(|value| !value.is_empty()) {
                statement_linked_servers.insert(linked_server);
            }
        }
        let has_resolved_target = !statement_databases.is_empty() || !statement_linked_servers.is_empty();
        assessment.databases.extend(statement_databases);
        assessment.linked_servers.extend(statement_linked_servers);
        // The target regexes intentionally extract one object at a time. Until all
        // list forms are parsed, never let a resolved first target disable fallback.
        // Sticky `statement_uncertain` ensures an unresolved target/relation in a
        // compound mutation statement is never masked by another resolved clause.
        assessment.uncertain = assessment.uncertain
            || statement_uncertain
            || GLOBAL_PRIVILEGE_TARGET_RE.is_match(statement)
            || MULTI_TARGET_MUTATION_RE.is_match(statement)
            || is_ambiguous_production_target_statement(statement, has_resolved_target);
    }
    assessment
}

#[allow(clippy::too_many_arguments)]
fn collect_qualified_target_databases(
    statement: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    patterns: &[&LazyLock<Regex>],
) -> bool {
    let mut uncertain = false;
    for pattern in patterns {
        if collect_qualified_target_database_groups(
            statement,
            db_type,
            quoted_identifiers,
            current_database,
            fold_case,
            databases,
            linked_servers,
            pattern,
            &[1],
        ) {
            uncertain = true;
        }
    }
    uncertain
}

/// Recognizes PostgreSQL query blocks without changing database-name resolution.
/// Unsupported statements, call syntax and FROM factors keep the existing scan.
fn has_static_postgres_query_structure(sql: &str) -> bool {
    let dialect = PostgreSqlDialect {};
    let Some(tokens) = tokenize_scope_query(&dialect, sql) else {
        return false;
    };
    // Ordinary backslash strings depend on standard_conforming_strings, which
    // is not available here. E strings and dollar quotes have explicit semantics.
    if tokens.iter().any(|token| {
        matches!(token, Token::SingleQuotedString(value) | Token::NationalStringLiteral(value) if value.contains('\\'))
    }) {
        return false;
    }
    let Ok(statements) = Parser::new(&dialect).with_tokens(tokens).parse_statements() else {
        return false;
    };
    !statements.is_empty() && matches!(statements.visit(&mut StaticPostgresQuery), ControlFlow::Continue(()))
}

fn tokenize_scope_query(dialect: &dyn Dialect, sql: &str) -> Option<Vec<Token>> {
    let tokens = Tokenizer::new(dialect, sql).with_unescape(false).tokenize().ok()?;
    // Bound AST traversal and drop on worker stacks before parsing.
    if tokens.iter().filter(|token| !matches!(token, Token::Whitespace(_))).count() > MAX_SCOPE_QUERY_TOKENS
        || bracket_nesting_exceeds(&tokens, MAX_SCOPE_QUERY_NESTING_DEPTH)
    {
        return None;
    }
    Some(tokens)
}

/// The legacy FROM scan can cross a CTE's closing parenthesis and mistake a
/// comma in the outer projection for another table. For a proven static CTE,
/// collect the tables directly, including comma joins inside any query block.
fn static_mysql_cte_qualifiers(sql: &str, db_type: &DatabaseType) -> Option<HashSet<String>> {
    if !matches!(db_type, DatabaseType::Mysql | DatabaseType::Doris)
        || sql.contains(['\\', '"', '#', '$'])
        || sql.contains("/*")
        || sql.contains("--")
    {
        return None;
    }
    // Quotes, escapes and comments above can depend on engine or session modes.
    // Those inputs keep the existing conservative scan.
    let dialect = MySqlDialect {};
    let statements = Parser::new(&dialect).with_tokens(tokenize_scope_query(&dialect, sql)?).parse_statements().ok()?;
    let query = static_mysql_cte_query(statements.as_slice())?;
    query.with.as_ref()?;
    let mut scope = StaticMysqlCteScope::default();
    match query.visit(&mut scope) {
        ControlFlow::Continue(()) => Some(scope.qualifiers),
        ControlFlow::Break(()) => None,
    }
}

/// Returns the query whose CTE definitions can be trusted for a static scope
/// proof.
///
/// Besides a plain `WITH … SELECT`, MCP callers send `EXPLAIN WITH …` and
/// `INSERT INTO … WITH … SELECT`. Both keep the same `Query` node, so the
/// visitor can prove their CTE names instead of falling back to the legacy
/// FROM scan, which crossed the CTE boundary and rejected these statements
/// as out of scope (#15288).
fn static_mysql_cte_query(statements: &[Statement]) -> Option<&Query> {
    match statements {
        [Statement::Query(query)] => Some(query),
        [Statement::Explain { statement, .. }] => match statement.as_ref() {
            Statement::Query(query) => Some(query),
            Statement::Insert(insert) => insert.source.as_deref(),
            _ => None,
        },
        [Statement::Insert(insert)] => insert.source.as_deref(),
        _ => None,
    }
}

#[derive(Default)]
struct StaticMysqlCteScope {
    qualifiers: HashSet<String>,
}

impl Visitor for StaticMysqlCteScope {
    type Break = ();

    fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<Self::Break> {
        match query.body.as_ref() {
            SetExpr::Select(select) if select.into.is_none() && query.locks.is_empty() => ControlFlow::Continue(()),
            _ => ControlFlow::Break(()),
        }
    }

    fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<Self::Break> {
        match expr {
            Expr::Function(_) => ControlFlow::Break(()),
            _ => ControlFlow::Continue(()),
        }
    }

    fn pre_visit_table_factor(&mut self, table: &TableFactor) -> ControlFlow<Self::Break> {
        match table {
            TableFactor::Table { name, args: None, .. } => match name.0.as_slice() {
                [table] if table.as_ident().is_some() => {}
                [database, table] if table.as_ident().is_some() => {
                    let Some(database) = database.as_ident() else { return ControlFlow::Break(()) };
                    // MySQL database names may be case-sensitive. Require an exact
                    // allowlist match for qualifiers found by this proof.
                    self.qualifiers.insert(database.value.clone());
                }
                _ => return ControlFlow::Break(()),
            },
            TableFactor::Derived { .. } | TableFactor::NestedJoin { .. } => {}
            _ => return ControlFlow::Break(()),
        }
        ControlFlow::Continue(())
    }
}

/// Whether bracket nesting goes deeper than `limit`.
///
/// Only `(` counts: it is the only token that makes the parser and the visitor
/// recurse without bound. Brackets and braces appear in fixed-shape syntax.
fn bracket_nesting_exceeds(tokens: &[Token], limit: usize) -> bool {
    let mut depth = 0usize;
    for token in tokens {
        match token {
            Token::LParen => {
                depth += 1;
                if depth > limit {
                    return true;
                }
            }
            Token::RParen => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    false
}

/// Matches supported scope-call syntax, without resolving runtime function identity.
fn is_supported_postgres_scope_call(function: &Function) -> bool {
    if function.over.is_some() {
        return false;
    }
    let [part] = function.name.0.as_slice() else {
        return false;
    };
    let Some(ident) = part.as_ident() else {
        return false;
    };
    POSTGRES_SCOPE_QUERY_FUNCTIONS.iter().any(|name| {
        if ident.quote_style.is_some() {
            ident.value == *name
        } else {
            ident.value.eq_ignore_ascii_case(name)
        }
    })
}

/// Limits relaxation to static relations, supported calls and queries without DML or INTO.
struct StaticPostgresQuery;

impl Visitor for StaticPostgresQuery {
    type Break = ();

    fn pre_visit_statement(&mut self, statement: &Statement) -> ControlFlow<Self::Break> {
        // This callback also receives data-modifying statements inside CTEs.
        match statement {
            Statement::Query(_) => ControlFlow::Continue(()),
            _ => ControlFlow::Break(()),
        }
    }

    fn pre_visit_select(&mut self, select: &Select) -> ControlFlow<Self::Break> {
        if select.into.is_some() {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    }

    fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<Self::Break> {
        match expr {
            Expr::Function(function) if !is_supported_postgres_scope_call(function) => ControlFlow::Break(()),
            _ => ControlFlow::Continue(()),
        }
    }

    fn pre_visit_table_factor(&mut self, table: &TableFactor) -> ControlFlow<Self::Break> {
        match table {
            TableFactor::Table { args: None, .. } | TableFactor::Derived { .. } | TableFactor::NestedJoin { .. } => {
                ControlFlow::Continue(())
            }
            _ => ControlFlow::Break(()),
        }
    }
}

/// Collects every table factor in a comma-separated FROM list. Table aliases
/// are accepted, while derived tables and other forms this lightweight parser
/// cannot safely resolve are reported to the caller as uncertain.
fn collect_comma_separated_from_databases(
    statement: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
) -> bool {
    let mut uncertain = false;
    for capture in FROM_CLAUSE_RE.captures_iter(statement) {
        let Some(from_body) = capture.get(1).map(|value| value.as_str()) else {
            continue;
        };
        let factors = split_top_level_comma_separated_targets(from_body);
        if factors.len() < 2 {
            continue;
        }
        for factor in factors {
            if let Some(raw_target) = LEADING_TARGET_RE.captures(factor).and_then(|target| target.get(1)) {
                let target = database_from_qualified_name(
                    raw_target.as_str(),
                    db_type,
                    quoted_identifiers,
                    current_database,
                    fold_case,
                );
                if target.uncertain {
                    uncertain = true;
                }
                if let Some(database) = target.database.filter(|value| !value.is_empty()) {
                    databases.insert(database);
                } else if target.linked_server.is_none() {
                    uncertain = true;
                }
                if let Some(linked_server) = target.linked_server.filter(|value| !value.is_empty()) {
                    linked_servers.insert(linked_server);
                }
            } else if factor.trim_start().starts_with('(') {
                // Keep derived-table comma factors (e.g. `FROM (SELECT ...) a, b`)
                // conservative under the legacy comma-FROM scan.
                uncertain = true;
            } else {
                // Allow mixed comma + JOIN chains or safe inline row-constructor
                // table functions (such as `FROM tmp t, JSON_TABLE(...) AS jt`)
                // when every table factor and remainder in the chain is verified.
                if scan_join_chain(
                    factor,
                    RelationSlotOptions {
                        allow_trailing_paren_column_list: false,
                        allow_subquery: false,
                        allow_grouped_join: false,
                        allow_table_function: true,
                        allow_catalog_qualified_apply_tvf: false,
                    },
                    db_type,
                    quoted_identifiers,
                    current_database,
                    fold_case,
                    databases,
                    linked_servers,
                    0,
                ) {
                    uncertain = true;
                }
            }
        }
    }
    uncertain
}

fn split_top_level_comma_separated_targets(value: &str) -> Vec<&str> {
    let mut targets = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (index, ch) in value.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                targets.push(value[start..index].trim());
                start = index + ch.len_utf8();
            }
            _ => {}
        }
    }
    targets.push(value[start..].trim());
    targets
}

/// Collects every table factor in a comma-separated MySQL multi-table `UPDATE`
/// target list (`UPDATE t1, db2.t2 SET ...`). Ignores `MERGE ... UPDATE SET`
/// where nothing appears between `UPDATE` and `SET`.
fn collect_comma_separated_update_databases(
    statement: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
) -> bool {
    let mut uncertain = false;
    for header in UPDATE_HEADER_RE.find_iter(statement) {
        let rest = &statement[header.end()..];
        let Some(set_match) = SET_KEYWORD_RE.find(rest) else {
            continue;
        };
        let target_list = rest[..set_match.start()].trim();
        if target_list.is_empty() {
            continue;
        }
        let factors = split_top_level_comma_separated_targets(target_list);
        if factors.len() < 2 {
            continue;
        }
        for factor in factors {
            if factor.is_empty()
                || scan_join_chain(
                    factor,
                    RelationSlotOptions {
                        allow_trailing_paren_column_list: false,
                        allow_subquery: false,
                        allow_grouped_join: true,
                        allow_table_function: false,
                        allow_catalog_qualified_apply_tvf: false,
                    },
                    db_type,
                    quoted_identifiers,
                    current_database,
                    fold_case,
                    databases,
                    linked_servers,
                    0,
                )
            {
                uncertain = true;
            }
        }
    }
    uncertain
}

/// Collects every target in a comma-separated multi-table `DELETE` target list
/// (`DELETE t1, db2.t2 FROM ...`).
fn collect_comma_separated_delete_databases(
    statement: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
) -> bool {
    let mut uncertain = false;
    for header in DELETE_HEADER_RE.find_iter(statement) {
        let rest = &statement[header.end()..];
        let Some(from_match) = FROM_KEYWORD_RE.find(rest) else {
            continue;
        };
        if WHERE_KEYWORD_RE.find(rest).is_some_and(|where_match| where_match.start() < from_match.start()) {
            continue;
        }
        let target_list = rest[..from_match.start()].trim();
        if target_list.is_empty() {
            continue;
        }
        let factors = split_top_level_comma_separated_targets(target_list);
        if factors.len() < 2 {
            continue;
        }
        for factor in factors {
            let trimmed = factor.trim().trim_end_matches(".*").trim();
            let Some(raw_target) = LEADING_TARGET_RE.captures(trimmed).and_then(|target| target.get(1)) else {
                uncertain = true;
                continue;
            };
            if is_unquoted_dml_keyword(raw_target.as_str()) {
                uncertain = true;
                continue;
            }
            let target = database_from_qualified_name(
                raw_target.as_str(),
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
            );
            if target.uncertain {
                uncertain = true;
            }
            if let Some(database) = target.database.filter(|value| !value.is_empty()) {
                databases.insert(database);
            } else if target.linked_server.is_none() {
                uncertain = true;
            }
            if let Some(linked_server) = target.linked_server.filter(|value| !value.is_empty()) {
                linked_servers.insert(linked_server);
            }
        }
    }
    uncertain
}

/// Unquoted SQL modifier/clause keywords that must never be mistaken for a
/// resolved local table or database name when captured after a DML verb (quoted
/// identifiers have already been substituted with `__dbxqN__` tokens).
fn is_unquoted_dml_keyword(raw_target: &str) -> bool {
    matches!(
        raw_target.trim().to_ascii_uppercase().as_str(),
        "SET"
            | "TOP"
            | "PERCENT"
            | "LOW_PRIORITY"
            | "HIGH_PRIORITY"
            | "DELAYED"
            | "QUICK"
            | "IGNORE"
            | "ONLY"
            | "OR"
            | "INTO"
            | "FROM"
            | "WHERE"
            | "VALUES"
            | "SELECT"
            | "USING"
            | "OUTPUT"
            | "WHEN"
            | "MATCHED"
            | "THEN"
            | "TABLE"
            | "DEFAULT"
            | "RETURNING"
            | "LATERAL"
            | "UNNEST"
            | "OPENQUERY"
            | "OPENDATASOURCE"
            | "OPENROWSET"
            | "FUNCTION"
            | "ALL"
            | "FIRST"
            | "MATERIALIZED"
    )
}

const MAX_MUTATION_SCAN_DEPTH: usize = 32;

const POSTGRES_SAFE_TABLE_FUNCTIONS: &[&str] = &[
    "generate_series",
    "generate_subscripts",
    "unnest",
    "json_each",
    "json_each_text",
    "json_array_elements",
    "json_array_elements_text",
    "json_object_keys",
    "json_to_record",
    "json_to_recordset",
    "jsonb_each",
    "jsonb_each_text",
    "jsonb_array_elements",
    "jsonb_array_elements_text",
    "jsonb_object_keys",
    "jsonb_to_record",
    "jsonb_to_recordset",
    "jsonb_path_query",
    "jsonb_path_query_tz",
    "json_table",
    "regexp_matches",
    "regexp_split_to_table",
    "string_to_table",
    "xmltable",
];

const MYSQL_SAFE_TABLE_FUNCTIONS: &[&str] = &["json_table"];
const SQLSERVER_SAFE_TABLE_FUNCTIONS: &[&str] = &["openjson", "string_split", "generate_series"];
const SQLITE_SAFE_TABLE_FUNCTIONS: &[&str] = &["json_each", "json_tree", "generate_series"];

/// Returns whether `raw_target` names a built-in local row-constructor table
/// function for `db_type` that cannot access external databases except through
/// argument subqueries (which are separately scanned).
fn is_safe_inline_table_function(
    raw_target: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
) -> bool {
    let parts: Vec<String> = raw_target
        .split('.')
        .map(|part| normalize_target_database_name_with_case(part, quoted_identifiers, true))
        .collect();
    if parts.iter().any(String::is_empty) {
        return false;
    }
    match db_type {
        DatabaseType::Postgres
        | DatabaseType::Redshift
        | DatabaseType::Gaussdb
        | DatabaseType::OpenGauss
        | DatabaseType::Kingbase
        | DatabaseType::Highgo
        | DatabaseType::Uxdb
        | DatabaseType::Vastbase
        | DatabaseType::Gbase8c
        | DatabaseType::Kwdb => match parts.as_slice() {
            [name] => POSTGRES_SAFE_TABLE_FUNCTIONS.contains(&name.as_str()),
            [schema, name] if schema == "pg_catalog" => POSTGRES_SAFE_TABLE_FUNCTIONS.contains(&name.as_str()),
            _ => false,
        },
        DatabaseType::Mysql
        | DatabaseType::Doris
        | DatabaseType::StarRocks
        | DatabaseType::Goldendb
        | DatabaseType::ManticoreSearch => {
            matches!(parts.as_slice(), [name] if MYSQL_SAFE_TABLE_FUNCTIONS.contains(&name.as_str()))
        }
        DatabaseType::SqlServer => {
            matches!(parts.as_slice(), [name] if SQLSERVER_SAFE_TABLE_FUNCTIONS.contains(&name.as_str()))
        }
        DatabaseType::Sqlite | DatabaseType::CloudflareD1 => {
            matches!(parts.as_slice(), [name] if SQLITE_SAFE_TABLE_FUNCTIONS.contains(&name.as_str()))
        }
        _ => false,
    }
}

/// Returns whether `raw_target` is an explicitly three-part catalog-qualified
/// SQL Server TVF (`catalog.schema.func(...)`) in `CROSS/OUTER APPLY` (not a
/// remote four-part linked server or an unresolvable 1/2-part user TVF).
fn is_catalog_qualified_sqlserver_apply_tvf(
    raw_target: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
) -> bool {
    if !matches!(db_type, DatabaseType::SqlServer) {
        return false;
    }
    let slots: Vec<String> = raw_target
        .split('.')
        .map(|part| normalize_target_database_name_with_case(part, quoted_identifiers, true))
        .collect();
    slots.len() == 3 && !slots[0].is_empty() && !slots[2].is_empty()
}

/// Validates every DML target and relation clause in a statement (mutations and
/// read queries alike), peeling leading `WITH [RECURSIVE]` CTEs, splitting set
/// operations (`UNION`/`INTERSECT`/`EXCEPT`), and recursing into grouped table
/// expressions and nested subqueries inside any parenthesized expression.
/// Returns `true` (sticky uncertain) whenever any primary target, relation
/// slot, or nested query cannot be cleanly resolved.
#[allow(clippy::too_many_arguments)]
fn analyze_statement_completeness(
    statement: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    is_top_level_mutation: bool,
) -> bool {
    analyze_statement_unit(
        statement,
        db_type,
        quoted_identifiers,
        current_database,
        fold_case,
        databases,
        linked_servers,
        0,
        is_top_level_mutation,
    )
}

#[allow(clippy::too_many_arguments)]
fn analyze_statement_unit(
    unit: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
    is_top_level_mutation: bool,
) -> bool {
    if depth >= MAX_MUTATION_SCAN_DEPTH {
        return true;
    }
    let trimmed = unit.trim();
    if trimmed.is_empty() {
        return false;
    }
    if !has_balanced_parens(trimmed) {
        return true;
    }
    // Strip a leading PL/SQL `BEGIN` wrapper only when followed by an inline DML/DDL
    // statement (e.g. `BEGIN INSERT INTO tbl VALUES (1)`), preserving bare
    // `BEGIN NULL` blocks as transaction/block headers.
    let trimmed = strip_leading_keyword(trimmed, "BEGIN")
        .filter(|rest| {
            first_keyword(rest).as_deref().is_some_and(|kw| {
                matches!(
                    kw,
                    "insert" | "replace" | "update" | "delete" | "merge" | "create" | "alter" | "drop" | "truncate"
                )
            })
        })
        .unwrap_or(trimmed);
    let trimmed = if let Some(after_explain) = strip_leading_keyword(trimmed, "EXPLAIN") {
        let after_analyze = strip_leading_keyword(after_explain, "ANALYZE").unwrap_or(after_explain);
        if after_analyze.is_empty() {
            trimmed
        } else {
            after_analyze
        }
    } else {
        trimmed
    };

    let mut uncertain = false;
    let body = match peel_leading_with_clause(trimmed) {
        Ok(Some((cte_bodies, remainder))) => {
            for cte_body in cte_bodies {
                uncertain |= analyze_statement_unit(
                    cte_body,
                    db_type,
                    quoted_identifiers,
                    current_database,
                    fold_case,
                    databases,
                    linked_servers,
                    depth + 1,
                    crate::query_execution_sql::is_write_sql(cte_body),
                );
            }
            remainder
        }
        Ok(None) => trimmed,
        Err(()) => return true,
    };

    // Handle parenthesized query branches such as `(SELECT * FROM a) UNION (SELECT * FROM b)`.
    let set_branches = split_top_level_set_operations(body);
    if set_branches.len() > 1 {
        for branch in set_branches {
            let branch = branch.trim();
            if branch.is_empty() {
                uncertain = true;
                continue;
            }
            let inner = strip_outer_matching_parens(branch).unwrap_or(branch);
            uncertain |= analyze_statement_unit(
                inner,
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth + 1,
                crate::query_execution_sql::is_write_sql(inner),
            );
        }
        return uncertain;
    }

    if let Some(unwrapped) = strip_outer_matching_parens(body) {
        return uncertain
            || analyze_statement_unit(
                unwrapped,
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth + 1,
                is_top_level_mutation || crate::query_execution_sql::is_write_sql(unwrapped),
            );
    }

    let head = first_keyword(body);
    let head_str = head.as_deref().unwrap_or("");
    if is_transaction_keyword(head_str) {
        return uncertain;
    }

    // Check primary DML verb target slots so an unresolved primary target
    // (such as `UPDATE fn_target() SET ...`, `UPDATE (SELECT ...) SET ...`,
    // `DELETE FROM tvf(1) USING ...`, or `INSERT INTO FUNCTION ...`) sets
    // sticky uncertainty even if a `FROM`/`USING` clause resolves cleanly.
    if is_top_level_mutation || matches!(head_str, "update" | "delete" | "insert" | "replace" | "merge") {
        uncertain |= match head_str {
            "update" => validate_update_primary_targets(
                body,
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth,
            ),
            "delete" => validate_delete_primary_targets(
                body,
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth,
            ),
            "insert" | "replace" => validate_insert_primary_target(
                body,
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth,
            ),
            "merge" => validate_merge_primary_target(
                body,
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth,
            ),
            "create" | "alter" | "drop" | "truncate" | "rename" | "copy" | "grant" | "revoke" | "deny" | "analyze"
            | "optimize" | "repair" | "check" | "comment" | "call" | "exec" | "execute" | "select" | "values"
            | "table" | "use" => false,
            _ => is_top_level_mutation,
        };
    }

    let skip_from_clause = matches!(head_str, "copy" | "revoke" | "grant" | "deny");
    let skip_using_clause = matches!(head_str, "create" | "alter" | "drop");
    let words = top_level_words(body);
    let mut visited_paren_starts: HashSet<usize> = HashSet::new();
    let mut covered_clause_ranges: Vec<(usize, usize)> = Vec::new();
    let is_covered = |pos: usize, ranges: &[(usize, usize)]| ranges.iter().any(|&(s, e)| pos >= s && pos < e);
    let mut hint_skip_until = 0usize;

    for (idx, word) in words.iter().enumerate() {
        if idx < hint_skip_until || is_covered(word.start, &covered_clause_ranges) {
            continue;
        }
        if let Some(hint_end) = mysql_index_hint_header_end(&words, idx) {
            hint_skip_until = hint_end;
            continue;
        }
        let prev = idx.checked_sub(1).map(|i| words[i].text.as_str()).unwrap_or("");
        let rest = &body[word.end..];
        match word.text.to_ascii_uppercase().as_str() {
            "FROM" if !skip_from_clause => {
                // Covers every comma-separated join/apply chain in the FROM clause,
                // including mixed `FROM a, b JOIN c ON ...` and `FROM a JOIN b ON ..., c`.
                let (clause_uncertain, clause_end) = validate_comma_separated_relation_clause(
                    body,
                    word.end,
                    false,
                    None,
                    db_type,
                    quoted_identifiers,
                    current_database,
                    fold_case,
                    databases,
                    linked_servers,
                    depth,
                    &mut visited_paren_starts,
                );
                uncertain |= clause_uncertain;
                covered_clause_ranges.push((word.end, clause_end));
            }
            "JOIN" | "STRAIGHT_JOIN" => {
                // Fallback for JOINs outside FROM/USING (for example standalone
                // join clauses). Pass `initial_op` so the RHS of this JOIN is
                // permitted to carry its `ON`/`USING` predicate when allowed by
                // the join kind and dialect.
                let prev_upper = prev.to_ascii_uppercase();
                let is_natural = prev_upper == "NATURAL";
                let is_cross = prev_upper == "CROSS";
                let allows_predicate = !is_natural && (!is_cross || is_mysql_family_dialect(db_type));
                let (clause_uncertain, clause_end) = validate_comma_separated_relation_clause(
                    body,
                    word.end,
                    false,
                    Some(JoinChainOp::Join { allows_predicate }),
                    db_type,
                    quoted_identifiers,
                    current_database,
                    fold_case,
                    databases,
                    linked_servers,
                    depth,
                    &mut visited_paren_starts,
                );
                uncertain |= clause_uncertain;
                covered_clause_ranges.push((word.end, clause_end));
            }
            "USING" if !skip_using_clause => {
                if head_str == "merge" && !matches!(prev.to_ascii_uppercase().as_str(), "JOIN" | "STRAIGHT_JOIN") {
                    let (clause_uncertain, clause_end) = validate_merge_using_clause(
                        body,
                        word.end,
                        db_type,
                        quoted_identifiers,
                        current_database,
                        fold_case,
                        databases,
                        linked_servers,
                        depth,
                        &mut visited_paren_starts,
                    );
                    uncertain |= clause_uncertain;
                    covered_clause_ranges.push((word.end, clause_end));
                    continue;
                }
                // `JOIN ... USING (col1, col2)` specifies join columns, not a
                // relation. Only skip `(` when its body is not a query/VALUES.
                let trimmed_rest = rest.trim_start();
                if trimmed_rest.starts_with('(') {
                    let open_abs = word.end + (rest.len() - trimmed_rest.len());
                    if let Some(close_abs) = find_matching_paren(body, open_abs) {
                        let inner = body[open_abs + 1..close_abs].trim();
                        if looks_like_subquery_body(inner) {
                            visited_paren_starts.insert(open_abs);
                            uncertain |= analyze_statement_unit(
                                inner,
                                db_type,
                                quoted_identifiers,
                                current_database,
                                fold_case,
                                databases,
                                linked_servers,
                                depth + 1,
                                crate::query_execution_sql::is_write_sql(inner),
                            );
                        } else if !matches!(head_str, "merge" | "delete")
                            || matches!(prev.to_ascii_uppercase().as_str(), "JOIN" | "STRAIGHT_JOIN")
                        {
                            // Benign `JOIN ... USING (col)` column list.
                            continue;
                        } else {
                            // `DELETE USING (grouped join)` or unclassified parenthesized source.
                            visited_paren_starts.insert(open_abs);
                            uncertain |= scan_grouped_table_reference(
                                inner,
                                true,
                                db_type,
                                quoted_identifiers,
                                current_database,
                                fold_case,
                                databases,
                                linked_servers,
                                depth + 1,
                            );
                        }
                    } else {
                        uncertain = true;
                    }
                } else if matches!(head_str, "merge" | "delete")
                    || words
                        .iter()
                        .any(|w| w.text.eq_ignore_ascii_case("MERGE") || w.text.eq_ignore_ascii_case("DELETE"))
                {
                    let (clause_uncertain, clause_end) = validate_comma_separated_relation_clause(
                        body,
                        word.end,
                        false,
                        None,
                        db_type,
                        quoted_identifiers,
                        current_database,
                        fold_case,
                        databases,
                        linked_servers,
                        depth,
                        &mut visited_paren_starts,
                    );
                    uncertain |= clause_uncertain;
                    covered_clause_ranges.push((word.end, clause_end));
                }
            }
            "INTO" => {
                // Covers `INSERT [ALL] INTO`, `MERGE INTO`, `SELECT ... INTO`,
                // and T-SQL `OUTPUT ... INTO <target> [(cols)]`.
                uncertain |= scan_relation_target_expression(
                    body,
                    word.end,
                    RelationSlotOptions {
                        allow_trailing_paren_column_list: true,
                        allow_subquery: false,
                        allow_grouped_join: false,
                        allow_table_function: false,
                        allow_catalog_qualified_apply_tvf: false,
                    },
                    db_type,
                    quoted_identifiers,
                    current_database,
                    fold_case,
                    databases,
                    linked_servers,
                    depth,
                    &mut visited_paren_starts,
                );
            }
            _ => {}
        }
    }

    // Recursively scan every remaining parenthesized expression anywhere in
    // the statement (for example `SET col = COALESCE((SELECT ...), 0)`,
    // `VALUES ((SELECT ...))`, `WHERE (a = 1 OR id IN (SELECT ...))`,
    // `SELECT (SELECT ...) FROM ...`, etc.) so nested subqueries at any depth
    // are always classified.
    uncertain |= scan_expression_subqueries(
        body,
        db_type,
        quoted_identifiers,
        current_database,
        fold_case,
        databases,
        linked_servers,
        depth + 1,
        Some(&visited_paren_starts),
    );

    uncertain
}

fn has_balanced_parens(sql: &str) -> bool {
    let mut depth = 0usize;
    for &b in sql.as_bytes() {
        match b {
            b'(' => depth += 1,
            b')' => {
                let Some(next) = depth.checked_sub(1) else {
                    return false;
                };
                depth = next;
            }
            _ => {}
        }
    }
    depth == 0
}

fn strip_outer_matching_parens(sql: &str) -> Option<&str> {
    let trimmed = sql.trim();
    if !trimmed.starts_with('(') || !trimmed.ends_with(')') {
        return None;
    }
    let close = find_matching_paren(trimmed, 0)?;
    if close == trimmed.len() - 1 {
        Some(trimmed[1..close].trim())
    } else {
        None
    }
}

fn split_top_level_set_operations(sql: &str) -> Vec<&str> {
    let words = top_level_words(sql);
    let mut branches = Vec::new();
    let mut start = 0usize;
    let mut idx = 0usize;
    while idx < words.len() {
        if matches!(words[idx].text.to_ascii_uppercase().as_str(), "UNION" | "INTERSECT" | "EXCEPT") {
            branches.push(sql[start..words[idx].start].trim());
            let mut next_pos = words[idx].end;
            if let Some(modifier) = words.get(idx + 1) {
                if matches!(modifier.text.to_ascii_uppercase().as_str(), "ALL" | "DISTINCT") {
                    next_pos = modifier.end;
                    idx += 1;
                }
            }
            start = next_pos;
        }
        idx += 1;
    }
    branches.push(sql[start..].trim());
    branches
}

#[allow(clippy::too_many_arguments)]
fn scan_expression_subqueries(
    expr: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
    skip_starts: Option<&HashSet<usize>>,
) -> bool {
    let ranges = top_level_paren_ranges(expr);
    if ranges.is_empty() {
        return false;
    }
    if depth >= MAX_MUTATION_SCAN_DEPTH {
        return true;
    }
    let mut uncertain = false;
    for (open_abs, close_abs) in ranges {
        if skip_starts.is_some_and(|skip| skip.contains(&open_abs)) {
            continue;
        }
        let inner = expr[open_abs + 1..close_abs].trim();
        if looks_like_subquery_body(inner) {
            uncertain |= analyze_statement_unit(
                inner,
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth,
                crate::query_execution_sql::is_write_sql(inner),
            );
        } else {
            uncertain |= scan_expression_subqueries(
                inner,
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth + 1,
                None,
            );
        }
    }
    uncertain
}

#[derive(Debug)]
struct TopLevelWord {
    start: usize,
    end: usize,
    text: String,
}

fn top_level_words(sql: &str) -> Vec<TopLevelWord> {
    let mut words = Vec::new();
    let bytes = sql.as_bytes();
    let mut depth = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'(' => {
                depth += 1;
                i += 1;
            }
            b')' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            b if depth == 0 && is_word_byte(b) => {
                let start = i;
                while i < bytes.len() && is_word_byte(bytes[i]) {
                    i += 1;
                }
                words.push(TopLevelWord { start, end: i, text: sql[start..i].to_string() });
            }
            _ => i += 1,
        }
    }
    words
}

fn top_level_paren_ranges(sql: &str) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let bytes = sql.as_bytes();
    let mut depth = 0usize;
    let mut open_start = None;
    for (idx, &b) in bytes.iter().enumerate() {
        match b {
            b'(' => {
                if depth == 0 {
                    open_start = Some(idx);
                }
                depth += 1;
            }
            b')' if depth > 0 => {
                depth -= 1;
                if depth == 0 {
                    if let Some(start) = open_start.take() {
                        ranges.push((start, idx));
                    }
                }
            }
            _ => {}
        }
    }
    ranges
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'@' | b'$' | b'#')
}

fn find_matching_paren(sql: &str, open_idx: usize) -> Option<usize> {
    let bytes = sql.as_bytes();
    if bytes.get(open_idx) != Some(&b'(') {
        return None;
    }
    let mut depth = 0usize;
    for (offset, &b) in bytes[open_idx..].iter().enumerate() {
        match b {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(open_idx + offset);
                }
            }
            _ => {}
        }
    }
    None
}

fn strip_leading_keyword<'a>(input: &'a str, keyword: &str) -> Option<&'a str> {
    let trimmed = input.trim_start();
    if trimmed.len() < keyword.len() {
        return None;
    }
    let prefix = trimmed.get(..keyword.len())?;
    if !prefix.eq_ignore_ascii_case(keyword) {
        return None;
    }
    let rest = &trimmed[keyword.len()..];
    if rest.as_bytes().first().is_some_and(|&b| is_word_byte(b)) {
        return None;
    }
    Some(rest.trim_start())
}

fn looks_like_subquery_body(inner: &str) -> bool {
    let Some(first) = first_keyword(inner) else {
        return false;
    };
    matches!(first.as_str(), "select" | "with" | "values" | "table" | "update" | "delete" | "insert" | "merge")
}

/// Peels a leading `WITH [RECURSIVE] name [(cols)] AS [(NOT) MATERIALIZED] (body) [, ...]`
/// clause using balanced parentheses. Returns `Err(())` on malformed/unbalanced CTE headers.
fn peel_leading_with_clause(statement: &str) -> Result<Option<(Vec<&str>, &str)>, ()> {
    let Some(mut rest) = strip_leading_keyword(statement, "WITH") else {
        return Ok(None);
    };
    if let Some(after_recursive) = strip_leading_keyword(rest, "RECURSIVE") {
        rest = after_recursive;
    }
    let mut bodies = Vec::new();
    loop {
        let Some(name_match) = LEADING_IDENTIFIER_RE.find(rest) else {
            return Err(());
        };
        rest = rest[name_match.end()..].trim_start();
        // Optional CTE column list: `cte(a, b)`
        if rest.starts_with('(') {
            let Some(close) = find_matching_paren(rest, 0) else {
                return Err(());
            };
            rest = rest[close + 1..].trim_start();
        }
        let Some(after_as) = strip_leading_keyword(rest, "AS") else {
            return Err(());
        };
        rest = after_as;
        if let Some(after_not) = strip_leading_keyword(rest, "NOT") {
            let Some(after_mat) = strip_leading_keyword(after_not, "MATERIALIZED") else {
                return Err(());
            };
            rest = after_mat;
        } else if let Some(after_mat) = strip_leading_keyword(rest, "MATERIALIZED") {
            rest = after_mat;
        }
        if !rest.starts_with('(') {
            return Err(());
        }
        let Some(close) = find_matching_paren(rest, 0) else {
            return Err(());
        };
        let body = rest[1..close].trim();
        if body.is_empty() {
            return Err(());
        }
        bodies.push(body);
        rest = rest[close + 1..].trim_start();
        if let Some(after_comma) = rest.strip_prefix(',') {
            rest = after_comma.trim_start();
            continue;
        }
        break;
    }
    if rest.is_empty() {
        return Err(());
    }
    Ok(Some((bodies, rest)))
}

#[derive(Clone, Copy)]
struct RelationSlotOptions {
    allow_trailing_paren_column_list: bool,
    allow_subquery: bool,
    allow_grouped_join: bool,
    allow_table_function: bool,
    allow_catalog_qualified_apply_tvf: bool,
}

#[allow(clippy::too_many_arguments)]
fn validate_update_primary_targets(
    body: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
) -> bool {
    let Some(header) = LEADING_UPDATE_HEADER_RE.find(body) else {
        return true;
    };
    let rest = &body[header.end()..];
    // `MERGE ... WHEN MATCHED THEN UPDATE SET ...` has no target before `SET`.
    if strip_leading_keyword(rest, "SET").is_some() {
        return false;
    }
    let words = top_level_words(rest);
    let Some(set_word) = words.iter().find(|w| w.text.eq_ignore_ascii_case("SET")) else {
        return true;
    };
    let target_region = rest[..set_word.start].trim();
    if target_region.is_empty() {
        return true;
    }
    let mut uncertain = false;
    for factor in split_top_level_comma_separated_targets(target_region) {
        if factor.is_empty()
            || scan_join_chain(
                factor,
                RelationSlotOptions {
                    allow_trailing_paren_column_list: false,
                    allow_subquery: false,
                    allow_grouped_join: true,
                    allow_table_function: false,
                    allow_catalog_qualified_apply_tvf: false,
                },
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth,
            )
        {
            uncertain = true;
        }
    }
    uncertain
}

#[allow(clippy::too_many_arguments)]
fn validate_delete_primary_targets(
    body: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
) -> bool {
    let Some(header) = LEADING_DELETE_HEADER_RE.find(body) else {
        return true;
    };
    let rest = &body[header.end()..];
    let mut visited = HashSet::new();
    let delete_target_opts = RelationSlotOptions {
        allow_trailing_paren_column_list: false,
        allow_subquery: false,
        allow_grouped_join: false,
        allow_table_function: false,
        allow_catalog_qualified_apply_tvf: false,
    };
    if let Some(after_from) = strip_leading_keyword(rest, "FROM") {
        let from_offset = rest.len() - after_from.len();
        return scan_relation_target_expression(
            rest,
            from_offset,
            delete_target_opts,
            db_type,
            quoted_identifiers,
            current_database,
            fold_case,
            databases,
            linked_servers,
            depth,
            &mut visited,
        );
    }
    let words = top_level_words(rest);
    let from_pos = words.iter().find(|w| w.text.eq_ignore_ascii_case("FROM")).map(|w| w.start);
    let where_pos = words.iter().find(|w| w.text.eq_ignore_ascii_case("WHERE")).map(|w| w.start);
    if let Some(from_start) = from_pos.filter(|&fp| where_pos.is_none_or(|wp| fp < wp)) {
        let target_list = rest[..from_start].trim();
        if target_list.is_empty() {
            return true;
        }
        let mut uncertain = false;
        for factor in split_top_level_comma_separated_targets(target_list) {
            let trimmed = factor.trim().trim_end_matches(".*").trim();
            if trimmed.is_empty()
                || scan_table_factor_full(
                    trimmed,
                    delete_target_opts,
                    db_type,
                    quoted_identifiers,
                    current_database,
                    fold_case,
                    databases,
                    linked_servers,
                    depth,
                )
            {
                uncertain = true;
            }
        }
        return uncertain;
    }
    // Single-target `DELETE invoices WHERE ...` (T-SQL form without `FROM`).
    let end_pos = where_pos.unwrap_or(rest.len());
    scan_table_factor_full(
        rest[..end_pos].trim(),
        delete_target_opts,
        db_type,
        quoted_identifiers,
        current_database,
        fold_case,
        databases,
        linked_servers,
        depth,
    )
}

#[allow(clippy::too_many_arguments)]
fn validate_insert_primary_target(
    body: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
) -> bool {
    let Some(header) = LEADING_INSERT_HEADER_RE.find(body) else {
        return true;
    };
    let rest = body[header.end()..].trim_start();
    // Oracle multi-table `INSERT ALL INTO ...` / `INSERT FIRST WHEN ... THEN INTO ...`
    // delegates every `INTO` slot to the universal `INTO` clause validator.
    if let Some(after_multi) = strip_leading_keyword(rest, "ALL").or_else(|| strip_leading_keyword(rest, "FIRST")) {
        if strip_leading_keyword(after_multi, "INTO").is_some() || strip_leading_keyword(after_multi, "WHEN").is_some()
        {
            return false;
        }
        return true;
    }
    let target_slice = strip_leading_keyword(rest, "INTO").unwrap_or(rest);
    let mut visited = HashSet::new();
    scan_relation_target_expression(
        target_slice,
        0,
        RelationSlotOptions {
            allow_trailing_paren_column_list: true,
            allow_subquery: false,
            allow_grouped_join: false,
            allow_table_function: false,
            allow_catalog_qualified_apply_tvf: false,
        },
        db_type,
        quoted_identifiers,
        current_database,
        fold_case,
        databases,
        linked_servers,
        depth,
        &mut visited,
    )
}

#[allow(clippy::too_many_arguments)]
fn validate_merge_primary_target(
    body: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
) -> bool {
    let Some(header) = LEADING_MERGE_HEADER_RE.find(body) else {
        return true;
    };
    let rest = body[header.end()..].trim_start();
    let target_slice = strip_leading_keyword(rest, "INTO").unwrap_or(rest);
    let mut visited = HashSet::new();
    scan_relation_target_expression(
        target_slice,
        0,
        RelationSlotOptions {
            allow_trailing_paren_column_list: false,
            allow_subquery: false,
            allow_grouped_join: false,
            allow_table_function: false,
            allow_catalog_qualified_apply_tvf: false,
        },
        db_type,
        quoted_identifiers,
        current_database,
        fold_case,
        databases,
        linked_servers,
        depth,
        &mut visited,
    )
}

/// Returns the word index immediately after a MySQL index hint header
/// `{USE|IGNORE|FORCE} {INDEX|KEY} [FOR {JOIN|ORDER BY|GROUP BY}]` starting
/// at `words[idx]`, if one is present.
fn mysql_index_hint_header_end(words: &[TopLevelWord], idx: usize) -> Option<usize> {
    let first = words.get(idx)?.text.to_ascii_uppercase();
    if !matches!(first.as_str(), "USE" | "IGNORE" | "FORCE") {
        return None;
    }
    let second = words.get(idx + 1)?.text.to_ascii_uppercase();
    if !matches!(second.as_str(), "INDEX" | "KEY") {
        return None;
    }
    let mut next = idx + 2;
    if words.get(next).is_some_and(|w| w.text.eq_ignore_ascii_case("FOR")) {
        next += 1;
        if words.get(next).is_some_and(|w| w.text.eq_ignore_ascii_case("JOIN")) {
            next += 1;
        } else if words
            .get(next)
            .is_some_and(|w| w.text.eq_ignore_ascii_case("ORDER") || w.text.eq_ignore_ascii_case("GROUP"))
            && words.get(next + 1).is_some_and(|w| w.text.eq_ignore_ascii_case("BY"))
        {
            next += 2;
        }
    }
    Some(next)
}

/// Returns `true` only when a top-level `FOR` begins a genuine query-level
/// row-locking or output clause (`FOR UPDATE`, `FOR SHARE`, `FOR NO KEY UPDATE`,
/// `FOR KEY SHARE`, `FOR XML`, `FOR JSON`, `FOR BROWSE`). Temporal clauses like
/// `FOR SYSTEM_TIME ...` and MySQL index hints stay inside the relation region
/// so they are never silently cut off early.
fn is_query_level_for_clause(words: &[TopLevelWord], idx: usize) -> bool {
    let Some(next) = words.get(idx + 1).map(|w| w.text.to_ascii_uppercase()) else {
        return false;
    };
    match next.as_str() {
        "UPDATE" | "SHARE" | "XML" | "JSON" | "BROWSE" => true,
        "NO" => {
            words.get(idx + 2).is_some_and(|w| w.text.eq_ignore_ascii_case("KEY"))
                && words.get(idx + 3).is_some_and(|w| w.text.eq_ignore_ascii_case("UPDATE"))
        }
        "KEY" => words.get(idx + 2).is_some_and(|w| w.text.eq_ignore_ascii_case("SHARE")),
        _ => false,
    }
}

/// Validates a `MERGE ... USING <table_source> ON <merge_search_condition> WHEN ...`
/// clause. Slices up to the top-level `WHEN` keyword (marking `uncertain = true`
/// if `WHEN` or the final `MERGE` `ON <cond>` is missing/malformed), parses the
/// full joined `<table_source>` join/apply chain, and scans both join predicates
/// and the `MERGE` search condition for nested subqueries.
#[allow(clippy::too_many_arguments)]
fn validate_merge_using_clause(
    body: &str,
    clause_start: usize,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
    visited_paren_starts: &mut HashSet<usize>,
) -> (bool, usize) {
    let rest = &body[clause_start..];
    let words = top_level_words(rest);
    let mut when_pos: Option<usize> = None;
    let mut fallback_stop: Option<usize> = None;
    let mut idx = 0usize;
    while idx < words.len() {
        if let Some(hint_end) = mysql_index_hint_header_end(&words, idx) {
            idx = hint_end;
            continue;
        }
        let upper = words[idx].text.to_ascii_uppercase();
        if upper == "WHEN" {
            when_pos = Some(words[idx].start);
            break;
        }
        if fallback_stop.is_none()
            && (matches!(upper.as_str(), "OUTPUT" | "RETURNING")
                || (upper == "OPTION" && rest[words[idx].end..].trim_start().starts_with('(')))
        {
            fallback_stop = Some(words[idx].start);
        }
        idx += 1;
    }

    let missing_when = when_pos.is_none();
    let clause_end_rel = when_pos.or(fallback_stop).unwrap_or(rest.len());
    let clause_slice = &rest[..clause_end_rel];
    for (open_rel, _) in top_level_paren_ranges(clause_slice) {
        visited_paren_starts.insert(clause_start + open_rel);
    }

    let using_and_on = clause_slice.trim();
    if using_and_on.is_empty() || !has_balanced_parens(using_and_on) {
        return (true, clause_start + clause_end_rel);
    }

    let merge_source_opts = RelationSlotOptions {
        allow_trailing_paren_column_list: false,
        allow_subquery: true,
        allow_grouped_join: true,
        allow_table_function: true,
        allow_catalog_qualified_apply_tvf: false,
    };

    let splits = find_top_level_join_splits(using_and_on, db_type);
    let last_seg_start = splits.last().map_or(0, |s| s.op_end);
    let last_seg_expects_predicate = splits.last().is_some_and(|s| s.expects_predicate_in_merge);
    let last_seg = &using_and_on[last_seg_start..];
    let last_seg_words = top_level_words(last_seg);
    let Some(merge_on_word) = last_seg_words.iter().rev().find(|w| w.text.eq_ignore_ascii_case("ON")) else {
        // Malformed MERGE missing `ON <merge_cond>`: still scan the source so
        // any cross-database targets are extracted, and fail closed.
        let _ = scan_join_chain(
            using_and_on,
            merge_source_opts,
            db_type,
            quoted_identifiers,
            current_database,
            fold_case,
            databases,
            linked_servers,
            depth,
        );
        return (true, clause_start + clause_end_rel);
    };

    let merge_on_abs = last_seg_start + merge_on_word.start;
    let merge_on_end_abs = last_seg_start + merge_on_word.end;
    let source_part = using_and_on[..merge_on_abs].trim();
    let merge_cond_part = using_and_on[merge_on_end_abs..].trim();

    let mut uncertain = missing_when || source_part.is_empty() || merge_cond_part.is_empty();
    if last_seg_expects_predicate {
        let last_source_seg = using_and_on[last_seg_start..merge_on_abs].trim();
        let has_join_predicate = top_level_words(last_source_seg)
            .iter()
            .any(|w| matches!(w.text.to_ascii_uppercase().as_str(), "ON" | "USING"));
        if !has_join_predicate {
            uncertain = true;
        }
    }

    if !source_part.is_empty() {
        uncertain |= scan_join_chain(
            source_part,
            merge_source_opts,
            db_type,
            quoted_identifiers,
            current_database,
            fold_case,
            databases,
            linked_servers,
            depth,
        );
    }
    if !merge_cond_part.is_empty() {
        uncertain |= scan_expression_subqueries(
            merge_cond_part,
            db_type,
            quoted_identifiers,
            current_database,
            fold_case,
            databases,
            linked_servers,
            depth + 1,
            None,
        );
    }

    (uncertain, clause_start + clause_end_rel)
}

/// Validates a full `FROM` or `USING` relation clause containing comma-separated
/// join/apply chains (e.g. `FROM a, b JOIN c ON ..., d CROSS APPLY fn(d.id)`).
/// Returns `(uncertain, clause_end_abs_in_body)`.
#[allow(clippy::too_many_arguments)]
fn validate_comma_separated_relation_clause(
    body: &str,
    clause_start: usize,
    stop_at_on: bool,
    initial_op: Option<JoinChainOp>,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
    visited_paren_starts: &mut HashSet<usize>,
) -> (bool, usize) {
    let rest = &body[clause_start..];
    let words = top_level_words(rest);
    let mut stop = rest.len();
    let mut idx = 0usize;
    while idx < words.len() {
        if let Some(hint_end) = mysql_index_hint_header_end(&words, idx) {
            idx = hint_end;
            continue;
        }
        let upper = words[idx].text.to_ascii_uppercase();
        let is_terminator = (stop_at_on && upper == "ON")
            || (upper == "FOR" && is_query_level_for_clause(&words, idx))
            || (upper == "OPTION" && rest[words[idx].end..].trim_start().starts_with('('))
            || matches!(
                upper.as_str(),
                "WHERE"
                    | "GROUP"
                    | "HAVING"
                    | "ORDER"
                    | "LIMIT"
                    | "OFFSET"
                    | "FETCH"
                    | "UNION"
                    | "EXCEPT"
                    | "INTERSECT"
                    | "SET"
                    | "OUTPUT"
                    | "RETURNING"
                    | "VALUES"
                    | "SELECT"
                    | "WHEN"
                    | "WINDOW"
                    | "QUALIFY"
                    | "INTO"
            );
        if is_terminator {
            stop = words[idx].start;
            break;
        }
        idx += 1;
    }
    let clause = &rest[..stop];
    // Mark all top-level parens inside this clause as visited because
    // `scan_join_chain` scans every factor, hint, ON expression, and subquery.
    for (open_rel, _) in top_level_paren_ranges(clause) {
        visited_paren_starts.insert(clause_start + open_rel);
    }
    let mut uncertain = false;
    let factors = split_top_level_comma_separated_targets(clause);
    for (factor_idx, factor) in factors.into_iter().enumerate() {
        let factor_initial_op = if factor_idx == 0 { initial_op } else { None };
        if factor.is_empty()
            || scan_join_chain_with_initial_op(
                factor,
                factor_initial_op,
                RelationSlotOptions {
                    allow_trailing_paren_column_list: false,
                    allow_subquery: true,
                    allow_grouped_join: true,
                    allow_table_function: true,
                    allow_catalog_qualified_apply_tvf: false,
                },
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth,
            )
        {
            uncertain = true;
        }
    }
    (uncertain, clause_start + stop)
}

fn is_mysql_family_dialect(db_type: &DatabaseType) -> bool {
    matches!(
        db_type,
        DatabaseType::Mysql
            | DatabaseType::Doris
            | DatabaseType::StarRocks
            | DatabaseType::ManticoreSearch
            | DatabaseType::Goldendb
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum JoinChainOp {
    Join { allows_predicate: bool },
    Apply,
}

struct JoinSplit {
    op_start: usize,
    op_end: usize,
    op: JoinChainOp,
    expects_predicate_in_merge: bool,
}

fn find_top_level_join_splits(trimmed: &str, db_type: &DatabaseType) -> Vec<JoinSplit> {
    let words = top_level_words(trimmed);
    let mut splits: Vec<JoinSplit> = Vec::new();
    let mut idx = 0usize;
    while idx < words.len() {
        if let Some(hint_end) = mysql_index_hint_header_end(&words, idx) {
            idx = hint_end;
            continue;
        }
        let upper = words[idx].text.to_ascii_uppercase();
        if upper == "STRAIGHT_JOIN" || upper == "JOIN" {
            // Walk back over any immediately preceding join modifiers
            // (`LEFT [OUTER]`, `RIGHT [OUTER]`, `FULL [OUTER]`, `INNER`, `CROSS`, `NATURAL`).
            let mut op_start = words[idx].start;
            let mut back = idx;
            let mut is_cross = false;
            let mut is_natural = false;
            while back > 0 {
                let prev_upper = words[back - 1].text.to_ascii_uppercase();
                if matches!(prev_upper.as_str(), "INNER" | "LEFT" | "RIGHT" | "FULL" | "OUTER" | "CROSS" | "NATURAL") {
                    if prev_upper == "CROSS" {
                        is_cross = true;
                    } else if prev_upper == "NATURAL" {
                        is_natural = true;
                    }
                    op_start = words[back - 1].start;
                    back -= 1;
                } else {
                    break;
                }
            }
            // In MySQL-family dialects, `CROSS JOIN` is syntactically interchangeable
            // with `INNER JOIN` / `JOIN` and accepts optional `ON` or `USING`.
            // `NATURAL JOIN` never accepts `ON`/`USING` in any dialect, and non-MySQL
            // dialects (including SQL Server/Postgres `MERGE`) treat `CROSS JOIN` as
            // taking zero join predicates.
            let allows_predicate = !is_natural && (!is_cross || is_mysql_family_dialect(db_type));
            let expects_predicate_in_merge = !is_natural && !is_cross;
            splits.push(JoinSplit {
                op_start,
                op_end: words[idx].end,
                op: JoinChainOp::Join { allows_predicate },
                expects_predicate_in_merge,
            });
        } else if upper == "APPLY" && idx > 0 {
            let prev_upper = words[idx - 1].text.to_ascii_uppercase();
            if matches!(prev_upper.as_str(), "CROSS" | "OUTER") {
                splits.push(JoinSplit {
                    op_start: words[idx - 1].start,
                    op_end: words[idx].end,
                    op: JoinChainOp::Apply,
                    expects_predicate_in_merge: false,
                });
            }
        }
        idx += 1;
    }
    splits
}

/// Scans a single comma-separated relation item that may itself be a chain of
/// `JOIN`, `STRAIGHT_JOIN`, `CROSS APPLY`, and `OUTER APPLY` table factors with
/// `ON <expr>` / `USING (...)` join conditions.
#[allow(clippy::too_many_arguments)]
fn scan_join_chain(
    chain: &str,
    base_options: RelationSlotOptions,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
) -> bool {
    scan_join_chain_with_initial_op(
        chain,
        None,
        base_options,
        db_type,
        quoted_identifiers,
        current_database,
        fold_case,
        databases,
        linked_servers,
        depth,
    )
}

#[allow(clippy::too_many_arguments)]
fn scan_join_chain_with_initial_op(
    chain: &str,
    initial_op: Option<JoinChainOp>,
    base_options: RelationSlotOptions,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
) -> bool {
    if depth >= MAX_MUTATION_SCAN_DEPTH {
        return true;
    }
    let trimmed = chain.trim();
    if trimmed.is_empty() || !has_balanced_parens(trimmed) {
        return true;
    }

    let splits = find_top_level_join_splits(trimmed, db_type);
    let mut uncertain = false;
    let mut seg_start = 0usize;
    let mut seg_op: Option<JoinChainOp> = initial_op;
    for split in splits.into_iter().map(Some).chain(std::iter::once(None)) {
        let (seg_end, next_start, next_op) = match split {
            Some(s) => (s.op_start, s.op_end, Some(s.op)),
            None => (trimmed.len(), trimmed.len(), None),
        };
        let segment = trimmed[seg_start..seg_end].trim();
        if segment.is_empty() {
            uncertain = true;
        } else {
            let seg_options = match seg_op {
                Some(JoinChainOp::Apply) => RelationSlotOptions {
                    allow_trailing_paren_column_list: false,
                    allow_subquery: true,
                    allow_grouped_join: true,
                    allow_table_function: true,
                    allow_catalog_qualified_apply_tvf: true,
                },
                Some(JoinChainOp::Join { .. }) => RelationSlotOptions {
                    allow_trailing_paren_column_list: false,
                    allow_subquery: true,
                    allow_grouped_join: true,
                    allow_table_function: true,
                    allow_catalog_qualified_apply_tvf: false,
                },
                None => base_options,
            };
            // Separate trailing `ON <expr>` or `USING (...)` join predicate from the table factor.
            let seg_words = top_level_words(segment);
            let pred_matches: Vec<&TopLevelWord> =
                seg_words.iter().filter(|w| matches!(w.text.to_ascii_uppercase().as_str(), "ON" | "USING")).collect();
            if pred_matches.len() > 1 {
                uncertain = true;
            }
            let predicate_word = pred_matches.first().copied();
            if predicate_word.is_some() && !matches!(seg_op, Some(JoinChainOp::Join { allows_predicate: true })) {
                uncertain = true;
            }
            let (factor_part, predicate_part) = match predicate_word {
                Some(pred) => (segment[..pred.start].trim(), Some((pred.text.as_str(), segment[pred.end..].trim()))),
                None => (segment, None),
            };
            uncertain |= scan_table_factor_full(
                factor_part,
                seg_options,
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth,
            );
            if let Some((pred_kw, pred_body)) = predicate_part {
                if pred_body.is_empty() {
                    uncertain = true;
                } else if pred_kw.eq_ignore_ascii_case("USING") {
                    if let Some(inner) = strip_outer_matching_parens(pred_body) {
                        if looks_like_subquery_body(inner) {
                            uncertain |= analyze_statement_unit(
                                inner,
                                db_type,
                                quoted_identifiers,
                                current_database,
                                fold_case,
                                databases,
                                linked_servers,
                                depth + 1,
                                crate::query_execution_sql::is_write_sql(inner),
                            );
                        }
                    } else {
                        uncertain = true;
                    }
                } else {
                    uncertain |= scan_expression_subqueries(
                        pred_body,
                        db_type,
                        quoted_identifiers,
                        current_database,
                        fold_case,
                        databases,
                        linked_servers,
                        depth + 1,
                        None,
                    );
                }
            }
        }
        seg_start = next_start;
        seg_op = next_op;
    }
    uncertain
}

/// Validates a grouped table-reference expression inside parentheses such as
/// `(t1 JOIN t2 ON t1.id = t2.id)` or `((t1 LEFT JOIN t2 ON ...))`.
#[allow(clippy::too_many_arguments)]
fn scan_grouped_table_reference(
    inner: &str,
    allow_subquery: bool,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
) -> bool {
    if depth >= MAX_MUTATION_SCAN_DEPTH {
        return true;
    }
    let trimmed = inner.trim();
    if trimmed.is_empty() || !has_balanced_parens(trimmed) {
        return true;
    }
    let mut uncertain = false;
    for factor in split_top_level_comma_separated_targets(trimmed) {
        if factor.is_empty()
            || scan_join_chain(
                factor,
                RelationSlotOptions {
                    allow_trailing_paren_column_list: false,
                    allow_subquery,
                    allow_grouped_join: true,
                    allow_table_function: allow_subquery,
                    allow_catalog_qualified_apply_tvf: false,
                },
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth + 1,
            )
        {
            uncertain = true;
        }
    }
    uncertain
}

/// Validates an entire `<table_factor>` segment (its primary relation AND every
/// trailing alias/hint/partition/tablesample token up to the segment boundary).
/// Any unexpected or unclassified trailing token marks `uncertain = true`.
#[allow(clippy::too_many_arguments)]
fn scan_table_factor_full(
    segment: &str,
    options: RelationSlotOptions,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
) -> bool {
    let trimmed = segment.trim();
    if trimmed.is_empty() || !has_balanced_parens(trimmed) {
        return true;
    }
    let mut visited = HashSet::new();
    let (primary_uncertain, consumed_end) = scan_relation_target_expression_with_end(
        trimmed,
        0,
        options,
        db_type,
        quoted_identifiers,
        current_database,
        fold_case,
        databases,
        linked_servers,
        depth,
        &mut visited,
    );
    let remainder_uncertain = validate_table_factor_remainder(
        trimmed[consumed_end..].trim(),
        db_type,
        quoted_identifiers,
        current_database,
        fold_case,
        databases,
        linked_servers,
        depth,
    );
    primary_uncertain || remainder_uncertain
}

/// Validates trailing syntax permitted after a `<table_factor>` primary relation:
/// optional `PARTITION (...)`, `TABLESAMPLE <method> (...) [REPEATABLE (...)]`,
/// `WITH ORDINALITY`, `[AS] <alias> [(col1, col2, ...)]`, T-SQL `WITH (...)`
/// table hints, and MySQL `{USE|IGNORE|FORCE} {INDEX|KEY} [FOR ...] (...)`.
/// Returns `true` (`uncertain`) if any unexpected/unclassified token remains.
#[allow(clippy::too_many_arguments)]
fn validate_table_factor_remainder(
    remainder: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
) -> bool {
    let mut rest = remainder.trim();
    let mut saw_alias = false;
    let mut uncertain = false;

    while !rest.is_empty() {
        // 1) MySQL `PARTITION (p0, p1)`
        if let Some(after_part) = strip_leading_keyword(rest, "PARTITION") {
            if !after_part.starts_with('(') {
                return true;
            }
            let Some(close) = find_matching_paren(after_part, 0) else {
                return true;
            };
            uncertain |= scan_expression_subqueries(
                &after_part[1..close],
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth + 1,
                None,
            );
            rest = after_part[close + 1..].trim_start();
            continue;
        }

        // 2) `TABLESAMPLE <method> (...) [REPEATABLE (...)]`
        if let Some(after_ts) = strip_leading_keyword(rest, "TABLESAMPLE") {
            let Some(method_match) = LEADING_IDENTIFIER_RE.find(after_ts) else {
                return true;
            };
            let after_method = after_ts[method_match.end()..].trim_start();
            if !after_method.starts_with('(') {
                return true;
            }
            let Some(close) = find_matching_paren(after_method, 0) else {
                return true;
            };
            uncertain |= scan_expression_subqueries(
                &after_method[1..close],
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth + 1,
                None,
            );
            rest = after_method[close + 1..].trim_start();
            if let Some(after_rep) = strip_leading_keyword(rest, "REPEATABLE") {
                if !after_rep.starts_with('(') {
                    return true;
                }
                let Some(rep_close) = find_matching_paren(after_rep, 0) else {
                    return true;
                };
                uncertain |= scan_expression_subqueries(
                    &after_rep[1..rep_close],
                    db_type,
                    quoted_identifiers,
                    current_database,
                    fold_case,
                    databases,
                    linked_servers,
                    depth + 1,
                    None,
                );
                rest = after_rep[rep_close + 1..].trim_start();
            }
            continue;
        }

        // 3) `WITH ORDINALITY` (Postgres) or T-SQL `WITH (<table_hints>)`
        if let Some(after_with) = strip_leading_keyword(rest, "WITH") {
            if let Some(after_ord) = strip_leading_keyword(after_with, "ORDINALITY") {
                rest = after_ord;
                continue;
            }
            if after_with.starts_with('(') {
                let Some(close) = find_matching_paren(after_with, 0) else {
                    return true;
                };
                uncertain |= scan_expression_subqueries(
                    &after_with[1..close],
                    db_type,
                    quoted_identifiers,
                    current_database,
                    fold_case,
                    databases,
                    linked_servers,
                    depth + 1,
                    None,
                );
                rest = after_with[close + 1..].trim_start();
                continue;
            }
            return true;
        }

        // 4) MySQL index hints: `{USE|IGNORE|FORCE} {INDEX|KEY} [FOR {JOIN|ORDER BY|GROUP BY}] (...)`
        if let Some(after_hint) = strip_leading_keyword(rest, "USE")
            .or_else(|| strip_leading_keyword(rest, "IGNORE"))
            .or_else(|| strip_leading_keyword(rest, "FORCE"))
        {
            let Some(after_kind) =
                strip_leading_keyword(after_hint, "INDEX").or_else(|| strip_leading_keyword(after_hint, "KEY"))
            else {
                return true;
            };
            let mut next = after_kind;
            if let Some(after_for) = strip_leading_keyword(next, "FOR") {
                if let Some(after_join) = strip_leading_keyword(after_for, "JOIN") {
                    next = after_join;
                } else if let Some(after_order) = strip_leading_keyword(after_for, "ORDER") {
                    let Some(after_by) = strip_leading_keyword(after_order, "BY") else {
                        return true;
                    };
                    next = after_by;
                } else if let Some(after_group) = strip_leading_keyword(after_for, "GROUP") {
                    let Some(after_by) = strip_leading_keyword(after_group, "BY") else {
                        return true;
                    };
                    next = after_by;
                } else {
                    return true;
                }
            }
            if !next.starts_with('(') {
                return true;
            }
            let Some(close) = find_matching_paren(next, 0) else {
                return true;
            };
            let hint_body = next[1..close].trim();
            if looks_like_subquery_body(hint_body) {
                return true;
            }
            uncertain |= scan_expression_subqueries(
                hint_body,
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth + 1,
                None,
            );
            rest = next[close + 1..].trim_start();
            continue;
        }

        // 5) Optional table alias: `[AS] <alias> [(col1, col2, ...)]` (at most once)
        if !saw_alias {
            let (explicit_as, candidate) =
                if let Some(after_as) = strip_leading_keyword(rest, "AS") { (true, after_as) } else { (false, rest) };
            let Some(alias_match) = LEADING_IDENTIFIER_RE.find(candidate) else {
                return true;
            };
            let alias_token = candidate[..alias_match.end()].trim();
            if !explicit_as && is_unquoted_dml_keyword(alias_token) {
                return true;
            }
            if matches!(alias_token.to_ascii_uppercase().as_str(), "PIVOT" | "UNPIVOT" | "LATERAL") {
                return true;
            }
            saw_alias = true;
            rest = candidate[alias_match.end()..].trim_start();
            // Optional column-alias list `(c1, c2)` right after the table alias.
            if rest.starts_with('(') {
                let Some(close) = find_matching_paren(rest, 0) else {
                    return true;
                };
                if looks_like_subquery_body(rest[1..close].trim()) {
                    return true;
                }
                rest = rest[close + 1..].trim_start();
            }
            continue;
        }

        // Any remaining token after alias/hints is unrecognized: fail closed.
        return true;
    }

    uncertain
}

/// Validates a single relation expression starting at `body[offset..]`.
/// Returns `true` when the relation cannot be resolved cleanly (sticky uncertain).
#[allow(clippy::too_many_arguments)]
fn scan_relation_target_expression(
    body: &str,
    offset: usize,
    options: RelationSlotOptions,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
    visited_paren_starts: &mut HashSet<usize>,
) -> bool {
    scan_relation_target_expression_with_end(
        body,
        offset,
        options,
        db_type,
        quoted_identifiers,
        current_database,
        fold_case,
        databases,
        linked_servers,
        depth,
        visited_paren_starts,
    )
    .0
}

/// Validates a single relation expression starting at `body[offset..]` and also
/// returns the byte offset immediately after the consumed primary relation.
#[allow(clippy::too_many_arguments)]
fn scan_relation_target_expression_with_end(
    body: &str,
    offset: usize,
    options: RelationSlotOptions,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    depth: usize,
    visited_paren_starts: &mut HashSet<usize>,
) -> (bool, usize) {
    if depth >= MAX_MUTATION_SCAN_DEPTH {
        return (true, body.len());
    }
    let mut pos = offset;
    let slice_from = |p: usize| body.get(p..).unwrap_or("");
    let advance_ws = |p: &mut usize| {
        let s = body.get(*p..).unwrap_or("");
        *p += s.len() - s.trim_start().len();
    };
    advance_ws(&mut pos);
    if let Some(after_only) = strip_leading_keyword(slice_from(pos), "ONLY") {
        pos = body.len() - after_only.len();
    }
    let mut saw_lateral = false;
    if let Some(after_lateral) = strip_leading_keyword(slice_from(pos), "LATERAL") {
        pos = body.len() - after_lateral.len();
        saw_lateral = true;
    }
    if slice_from(pos).starts_with('(') {
        let Some(close_abs) = find_matching_paren(body, pos) else {
            return (true, body.len());
        };
        visited_paren_starts.insert(pos);
        let inner = body[pos + 1..close_abs].trim();
        if inner.is_empty() {
            return (true, close_abs + 1);
        }
        if looks_like_subquery_body(inner) {
            let sub_uncertain = analyze_statement_unit(
                inner,
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth + 1,
                crate::query_execution_sql::is_write_sql(inner),
            );
            return (!options.allow_subquery || sub_uncertain, close_abs + 1);
        }
        if options.allow_grouped_join && !saw_lateral {
            let grouped_uncertain = scan_grouped_table_reference(
                inner,
                options.allow_subquery,
                db_type,
                quoted_identifiers,
                current_database,
                fold_case,
                databases,
                linked_servers,
                depth + 1,
            );
            return (grouped_uncertain, close_abs + 1);
        }
        return (true, close_abs + 1);
    }

    let rest = slice_from(pos);
    let Some(capture) = LEADING_TARGET_TOKEN_RE.captures(rest) else {
        return (true, body.len());
    };
    let Some(raw_target) = capture.get(1) else {
        return (true, body.len());
    };
    let target_end_abs = pos + raw_target.end();
    let after_target_ws = &rest[raw_target.end()..];
    let after_target = after_target_ws.trim_start();
    if after_target.starts_with('(') && !options.allow_trailing_paren_column_list {
        let open_abs = pos + raw_target.end() + (after_target_ws.len() - after_target.len());
        let Some(close_abs) = find_matching_paren(body, open_abs) else {
            return (true, body.len());
        };
        visited_paren_starts.insert(open_abs);
        let args_inner = &body[open_abs + 1..close_abs];
        let args_uncertain = scan_expression_subqueries(
            args_inner,
            db_type,
            quoted_identifiers,
            current_database,
            fold_case,
            databases,
            linked_servers,
            depth + 1,
            None,
        );
        // Extract any qualified database/linked-server from the function name too.
        let target =
            database_from_qualified_name(raw_target.as_str(), db_type, quoted_identifiers, current_database, fold_case);
        let mut resolved = false;
        if let Some(database) = target.database.filter(|value| !value.is_empty()) {
            databases.insert(database);
            resolved = true;
        }
        if let Some(linked_server) = target.linked_server.filter(|value| !value.is_empty()) {
            linked_servers.insert(linked_server);
            resolved = true;
        }
        if options.allow_table_function
            && (is_safe_inline_table_function(raw_target.as_str(), db_type, quoted_identifiers)
                || (options.allow_catalog_qualified_apply_tvf
                    && is_catalog_qualified_sqlserver_apply_tvf(raw_target.as_str(), db_type, quoted_identifiers)))
        {
            return (args_uncertain || target.uncertain || !resolved, close_abs + 1);
        }
        // Unverified table-valued function or remote rowset call in a relation
        // or DML write target slot fails closed.
        return (true, close_abs + 1);
    }
    if is_unquoted_dml_keyword(raw_target.as_str()) {
        return (true, target_end_abs);
    }
    if saw_lateral {
        return (true, target_end_abs);
    }
    let target =
        database_from_qualified_name(raw_target.as_str(), db_type, quoted_identifiers, current_database, fold_case);
    let mut resolved = false;
    if let Some(database) = target.database.filter(|value| !value.is_empty()) {
        databases.insert(database);
        resolved = true;
    }
    if let Some(linked_server) = target.linked_server.filter(|value| !value.is_empty()) {
        linked_servers.insert(linked_server);
        resolved = true;
    }
    (target.uncertain || !resolved, target_end_abs)
}

#[allow(clippy::too_many_arguments)]
fn collect_qualified_target_database_groups(
    statement: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
    databases: &mut HashSet<String>,
    linked_servers: &mut HashSet<String>,
    pattern: &LazyLock<Regex>,
    capture_indexes: &[usize],
) -> bool {
    let mut uncertain = false;
    for capture in pattern.captures_iter(statement) {
        for capture_index in capture_indexes {
            if let Some(raw_target) = capture.get(*capture_index) {
                if is_unquoted_dml_keyword(raw_target.as_str()) {
                    continue;
                }
                let target = database_from_qualified_name(
                    raw_target.as_str(),
                    db_type,
                    quoted_identifiers,
                    current_database,
                    fold_case,
                );
                if target.uncertain {
                    uncertain = true;
                }
                if let Some(database) = target.database.filter(|value| !value.is_empty()) {
                    databases.insert(database);
                }
                if let Some(linked_server) = target.linked_server.filter(|value| !value.is_empty()) {
                    linked_servers.insert(linked_server);
                }
            }
        }
    }
    uncertain
}

struct QualifiedDatabaseTarget {
    database: Option<String>,
    linked_server: Option<String>,
    uncertain: bool,
}

fn database_from_qualified_name(
    qualified_name: &str,
    db_type: &DatabaseType,
    quoted_identifiers: &HashMap<String, String>,
    current_database: &str,
    fold_case: bool,
) -> QualifiedDatabaseTarget {
    let slots: Vec<Option<String>> = qualified_name
        .split('.')
        .map(|part| {
            let normalized = normalize_target_database_name_with_case(part, quoted_identifiers, fold_case);
            (!normalized.is_empty()).then_some(normalized)
        })
        .collect();
    let local_database = (!current_database.is_empty()).then(|| current_database.to_string());

    if matches!(db_type, DatabaseType::SqlServer) {
        // SQL Server preserves omitted intermediate qualifier slots in
        // multipart names: `server.database.schema.object`, `server.database..object`,
        // `server..schema.object`, `server...object`, `database..object`, `..object`.
        return match slots.as_slice() {
            [_] | [_, _] => QualifiedDatabaseTarget { database: local_database, linked_server: None, uncertain: false },
            [catalog, _, _] => QualifiedDatabaseTarget {
                database: catalog.clone().or(local_database),
                linked_server: None,
                uncertain: false,
            },
            [Some(server), catalog, _, _] => QualifiedDatabaseTarget {
                database: catalog.clone(),
                linked_server: Some(server.clone()),
                uncertain: false,
            },
            // Missing server in a 4-part name (e.g. `...obj` / `.db.dbo.obj`)
            // or >4 qualifier positions (e.g. `a....b` / `a.b.c.d.e`) fail closed.
            _ => QualifiedDatabaseTarget { database: None, linked_server: None, uncertain: true },
        };
    }

    if slots.len() > 4 || slots.iter().any(Option::is_none) {
        return QualifiedDatabaseTarget { database: None, linked_server: None, uncertain: true };
    }
    let parts: Vec<String> = slots.into_iter().flatten().collect();
    if parts.len() < 2 {
        return QualifiedDatabaseTarget { database: local_database, linked_server: None, uncertain: false };
    }
    if qualified_first_part_is_database(db_type, parts.len()) {
        return QualifiedDatabaseTarget { database: parts.into_iter().next(), linked_server: None, uncertain: false };
    }
    QualifiedDatabaseTarget { database: local_database, linked_server: None, uncertain: false }
}

fn normalize_target_database_name_with_case(
    value: &str,
    quoted_identifiers: &HashMap<String, String>,
    fold_case: bool,
) -> String {
    let lookup_key = normalize_database_name(value);
    if let Some(quoted) = quoted_identifiers.get(&lookup_key) {
        return normalize_database_name_with_case(quoted, fold_case);
    }
    normalize_database_name_with_case(value, fold_case)
}

fn qualified_first_part_is_database(db_type: &DatabaseType, part_count: usize) -> bool {
    if part_count >= 3
        && matches!(
            db_type,
            DatabaseType::SqlServer
                | DatabaseType::Snowflake
                | DatabaseType::Trino
                | DatabaseType::PrestoSql
                | DatabaseType::Databricks
                | DatabaseType::Bigquery
        )
    {
        return true;
    }
    if schema_first_qualifier_type(db_type) {
        return false;
    }
    part_count >= 2
}

fn database_target_kind_means_database(kind: &str, db_type: &DatabaseType) -> bool {
    if kind.eq_ignore_ascii_case("database") || kind.eq_ignore_ascii_case("catalog") {
        return true;
    }
    kind.eq_ignore_ascii_case("schema") && !schema_first_qualifier_type(db_type)
}

fn schema_first_qualifier_type(db_type: &DatabaseType) -> bool {
    matches!(
        db_type,
        DatabaseType::Postgres
            | DatabaseType::Redshift
            | DatabaseType::Gaussdb
            | DatabaseType::Kwdb
            | DatabaseType::OpenGauss
            | DatabaseType::Kingbase
            | DatabaseType::Highgo
            | DatabaseType::Uxdb
            | DatabaseType::Vastbase
            | DatabaseType::Gbase8c
            | DatabaseType::Yashandb
            | DatabaseType::Oracle
            | DatabaseType::OceanbaseOracle
            | DatabaseType::Dameng
            | DatabaseType::Firebird
            | DatabaseType::Exasol
            | DatabaseType::Teradata
            | DatabaseType::Vertica
            | DatabaseType::Db2
            | DatabaseType::Informix
            | DatabaseType::H2
            | DatabaseType::Iris
            | DatabaseType::Xugu
            | DatabaseType::Oscar
            | DatabaseType::Gbase
            | DatabaseType::Gbase8s
            | DatabaseType::SapHana
            | DatabaseType::SqlServer
            | DatabaseType::Snowflake
            | DatabaseType::Trino
            | DatabaseType::PrestoSql
            | DatabaseType::Databricks
            | DatabaseType::Bigquery
            // A Spanner JDBC connection is bound to a single database, so there is no
            // cross-database `db.table` syntax — the first part of `a.b` is always a schema.
            | DatabaseType::Spanner
    )
}

fn is_ambiguous_production_target_statement(statement: &str, has_resolved_target: bool) -> bool {
    if !crate::query_execution_sql::is_write_sql(statement) {
        return false;
    }
    let Some(first_keyword) = first_keyword(statement) else {
        return true;
    };
    if is_transaction_keyword(&first_keyword) {
        return false;
    }
    GLOBAL_DDL_TARGET_RE.is_match(statement) || !has_resolved_target
}

fn first_keyword(statement: &str) -> Option<String> {
    FIRST_KEYWORD_RE.find(statement).map(|value| value.as_str().to_ascii_lowercase())
}

fn is_transaction_keyword(keyword: &str) -> bool {
    matches!(keyword, "begin" | "start" | "commit" | "rollback" | "abort" | "savepoint" | "release" | "end" | "declare")
}

fn sql_target_safety_text(sql: &str, db_type: &DatabaseType) -> SqlTargetSafetyText {
    let chars: Vec<char> = sql.chars().collect();
    let mut result = SqlTargetSafetyText { text: String::with_capacity(sql.len()), quoted_identifiers: HashMap::new() };
    append_sql_target_safety_text(&chars, SqlScanLexerRules::for_database_type(db_type), &mut result);
    result
}

/// Lexer rules this scan reads. Everything the scan removes is text no target can
/// be found in, so claiming a feature the connection does not have hides writes
/// from the production gate: `SELECT * FROM #tmp; DELETE FROM prod_db.dbo.users;`
/// and `SELECT 'dir\'; DELETE FROM prod_db.dbo.users;` on SQL Server both lose the
/// `DELETE` when `#` and backslashes are read as MySQL constructs. Only features
/// the engine really has are assumed here, which can only make the gate stricter.
#[derive(Clone, Copy)]
struct SqlScanLexerRules {
    /// `#` starts a line comment: a MySQL family feature. On SQL Server `#tmp` is
    /// a temporary table, so the rest of the line is still SQL.
    hash_line_comments: bool,
    /// A backslash escapes the next character inside an ordinary `'...'` string.
    backslash_escaped_quotes: bool,
    /// `E'...'` literals escape with a backslash (PostgreSQL family and DuckDB).
    postgres_escape_strings: bool,
    /// `q'...'` / `nq'...'` alternative-quoted literals (Oracle family).
    oracle_alternative_quotes: bool,
}

impl SqlScanLexerRules {
    fn for_database_type(db_type: &DatabaseType) -> Self {
        let mysql_family = matches!(
            db_type,
            DatabaseType::Mysql
                | DatabaseType::Doris
                | DatabaseType::StarRocks
                | DatabaseType::ManticoreSearch
                | DatabaseType::Goldendb
        );
        let postgres_family = matches!(
            db_type,
            DatabaseType::Postgres
                | DatabaseType::OpenGauss
                | DatabaseType::Gaussdb
                | DatabaseType::Vastbase
                | DatabaseType::Kingbase
                | DatabaseType::Highgo
                | DatabaseType::Uxdb
                | DatabaseType::Gbase8c
                | DatabaseType::Kwdb
        );
        let oracle_family = matches!(db_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle);
        Self {
            hash_line_comments: mysql_family,
            // Only claim the escape where the engine has it: MySQL, and
            // PostgreSQL and DuckDB inside `E'...'`. Elsewhere a literal backslash can
            // only make this scan see more text, which asks for confirmation
            // sooner instead of hiding a write. (`ClickHouse` and Hive do escape,
            // so they may ask once too often — the safe direction here.)
            backslash_escaped_quotes: mysql_family,
            postgres_escape_strings: postgres_family || matches!(db_type, DatabaseType::DuckDb),
            oracle_alternative_quotes: oracle_family,
        }
    }
}

/// True when `prefix` ends with a PostgreSQL `E'`/`e'` introducer that starts its
/// own token, so `DATE'2020-01-01'` and `x$e'...'` are ordinary strings.
fn ends_with_escape_string_prefix(prefix: &[char]) -> bool {
    let mut chars = prefix.iter().rev();
    if !matches!(chars.next(), Some('E' | 'e')) {
        return false;
    }
    !chars.next().is_some_and(|ch| ch.is_alphanumeric() || *ch == '_' || *ch == '$')
}

/// Oracle alternative quoting: `q'...'` / `nq'...'` literals delimited by
/// `[`/`]`, `{`/`}`, `(`/`)`, `<`/`>` or a self-delimiting character, where the
/// quote character may appear inside the literal unchanged. The literal ends at
/// the first `closer + '` — Oracle has no escape or nesting inside these
/// literals. Mirrors `readOracleAlternativeQuoteEnd` in
/// `apps/desktop/src/lib/sql/sqlRisk.ts`.
fn read_oracle_alternative_quote_end(chars: &[char], index: usize) -> Option<usize> {
    let mut quote_index = index;
    match chars.get(index)? {
        'n' | 'N' => {
            if !matches!(chars.get(index + 1), Some('q' | 'Q')) {
                return None;
            }
            quote_index += 1;
        }
        'q' | 'Q' => {}
        _ => return None,
    }
    if chars.get(quote_index + 1) != Some(&'\'') {
        return None;
    }
    // The introducer must start its own token, so `aq'...'` and `q '...'` stay
    // ordinary strings. Oracle identifiers may contain `$` and `#`.
    if chars[..index].last().is_some_and(|ch| ch.is_alphanumeric() || *ch == '_' || *ch == '$' || *ch == '#') {
        return None;
    }
    let opener = *chars.get(quote_index + 2)?;
    if opener.is_whitespace() {
        return None;
    }
    let closer = match opener {
        '[' => ']',
        '{' => '}',
        '(' => ')',
        '<' => '>',
        other => other,
    };
    let mut scan = quote_index + 3;
    while scan + 1 < chars.len() {
        if chars[scan] == closer && chars[scan + 1] == '\'' {
            return Some(scan + 2);
        }
        scan += 1;
    }
    Some(chars.len())
}

fn append_sql_target_safety_text(chars: &[char], rules: SqlScanLexerRules, result: &mut SqlTargetSafetyText) {
    let mut index = 0usize;

    while index < chars.len() {
        let ch = chars[index];
        let next = chars.get(index + 1).copied();

        if ch == '-' && next == Some('-') {
            index += 2;
            while index < chars.len() && chars[index] != '\n' && chars[index] != '\r' {
                index += 1;
            }
            result.text.push(' ');
            continue;
        }
        if ch == '#' && rules.hash_line_comments {
            index += 1;
            while index < chars.len() && chars[index] != '\n' && chars[index] != '\r' {
                index += 1;
            }
            result.text.push(' ');
            continue;
        }
        if ch == '/' && next == Some('*') {
            if let Some((body, close_index)) = mysql_executable_comment_body(chars, index) {
                result.text.push(' ');
                let body_chars: Vec<char> = body.chars().collect();
                append_sql_target_safety_text(&body_chars, rules, result);
                result.text.push(' ');
                index = close_index;
            } else {
                index += 2;
                while index + 1 < chars.len() && !(chars[index] == '*' && chars[index + 1] == '/') {
                    index += 1;
                }
                index = (index + 2).min(chars.len());
                result.text.push(' ');
            }
            continue;
        }
        if let Some((tag, tag_len)) = dollar_quote_tag_at(chars, index) {
            index += tag_len;
            while index + tag_len <= chars.len() && !chars[index..index + tag_len].iter().collect::<String>().eq(&tag) {
                index += 1;
            }
            index = (index + tag_len).min(chars.len());
            result.text.push(' ');
            continue;
        }
        if rules.oracle_alternative_quotes && matches!(ch, 'q' | 'Q' | 'n' | 'N') {
            if let Some(end) = read_oracle_alternative_quote_end(chars, index) {
                index = end;
                result.text.push(' ');
                continue;
            }
        }
        if ch == '\'' {
            index = skip_string_literal(chars, index, '\'', '\'', rules);
            result.text.push(' ');
            continue;
        }
        if ch == '"' || ch == '`' || ch == '[' {
            let close = if ch == '[' { ']' } else { ch };
            index = append_quoted_identifier_token(chars, index, close, result);
            continue;
        }

        result.text.push(ch);
        index += 1;
    }
}

fn mysql_executable_comment_body(chars: &[char], start: usize) -> Option<(String, usize)> {
    if chars.get(start) != Some(&'/') || chars.get(start + 1) != Some(&'*') {
        return None;
    }
    let mut index = start + 2;
    match chars.get(index).copied() {
        Some('!') => index += 1,
        Some('M') if chars.get(index + 1) == Some(&'!') => index += 2,
        _ => return None,
    }
    while matches!(chars.get(index), Some(ch) if ch.is_ascii_digit() || ch.is_whitespace()) {
        index += 1;
    }
    let body_start = index;
    while index + 1 < chars.len() {
        if chars[index] == '*' && chars[index + 1] == '/' {
            return Some((chars[body_start..index].iter().collect(), index + 2));
        }
        index += 1;
    }
    Some((chars[body_start..].iter().collect(), chars.len()))
}

fn dollar_quote_tag_at(chars: &[char], start: usize) -> Option<(String, usize)> {
    if chars.get(start) != Some(&'$') {
        return None;
    }
    let mut index = start + 1;
    if chars.get(index) == Some(&'$') {
        return Some(("$$".to_string(), 2));
    }
    if !matches!(chars.get(index), Some(ch) if ch.is_ascii_alphabetic() || *ch == '_') {
        return None;
    }
    index += 1;
    while matches!(chars.get(index), Some(ch) if ch.is_ascii_alphanumeric() || *ch == '_') {
        index += 1;
    }
    if chars.get(index) != Some(&'$') {
        return None;
    }
    let tag: String = chars[start..=index].iter().collect();
    Some((tag, index - start + 1))
}

fn skip_string_literal(chars: &[char], start: usize, open: char, close: char, rules: SqlScanLexerRules) -> usize {
    let backslash_escapes = matches!(open, '\'' | '"')
        && (rules.backslash_escaped_quotes
            || (rules.postgres_escape_strings && open == '\'' && ends_with_escape_string_prefix(&chars[..start])));
    let mut index = start + 1;
    while index < chars.len() {
        if backslash_escapes && chars[index] == '\\' {
            index += 2;
            continue;
        }
        if chars[index] == close {
            if chars.get(index + 1) == Some(&close) {
                index += 2;
                continue;
            }
            return index + 1;
        }
        index += 1;
    }
    chars.len()
}

fn append_quoted_identifier_token(
    chars: &[char],
    start: usize,
    close: char,
    result: &mut SqlTargetSafetyText,
) -> usize {
    let mut index = start + 1;
    let mut identifier = String::new();
    while index < chars.len() {
        if chars[index] == close {
            if chars.get(index + 1) == Some(&close) {
                identifier.push(close);
                index += 2;
                continue;
            }
            let token = format!("__dbxq{}__", result.quoted_identifiers.len());
            result.quoted_identifiers.insert(token.to_ascii_lowercase(), identifier);
            result.text.push(' ');
            result.text.push_str(&token);
            result.text.push(' ');
            return index + 1;
        }
        identifier.push(if chars[index] == ';' { ' ' } else { chars[index] });
        index += 1;
    }
    let token = format!("__dbxq{}__", result.quoted_identifiers.len());
    result.quoted_identifiers.insert(token.to_ascii_lowercase(), identifier);
    result.text.push(' ');
    result.text.push_str(&token);
    result.text.push(' ');
    chars.len()
}

#[cfg(test)]
mod tests {
    use super::{
        is_production_database, mongo_pipeline_targets_production_database,
        sql_referenced_databases_exact_for_connection, sql_references_disallowed_database, sql_target_safety_text,
        targets_production_database,
    };
    use crate::models::connection::{ConnectionConfig, DatabaseType};
    use serde::Deserialize;
    use std::collections::HashSet;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ProductionSafetyCorpusCase {
        name: String,
        dialect: DatabaseType,
        production_databases: Vec<String>,
        active_database: String,
        sql: String,
        active: bool,
    }

    fn config() -> ConnectionConfig {
        ConnectionConfig {
            oracle_oci_nls_lang: None,
            oracle_oci_tns_admin: None,
            docs_notes_path: None,
            id: "conn".to_string(),
            name: "test".to_string(),
            note: String::new(),
            db_type: DatabaseType::Mysql,
            driver_profile: None,
            driver_label: None,
            url_params: None,
            agent_java_options: vec![],
            host: "localhost".to_string(),
            port: 3306,
            username: "root".to_string(),
            password: String::new(),
            database: None,
            default_schema: None,
            visible_databases: None,
            visible_database_patterns: None,
            visible_schemas: None,
            show_system_schemas: false,
            sidebar_auto_load_all_tables: false,
            show_database_links: None,
            show_native_jobs: None,
            show_user_admin: None,
            attached_databases: vec![],
            init_script: None,
            color: None,
            transport_layers: vec![],
            connect_timeout_secs: 10,
            query_timeout_secs: 30,
            write_timeout_secs: 0,
            idle_timeout_secs: 60,
            manual_transaction_timeout_secs: 300,
            mysql_connection_limit: 0,
            idle_disconnect_secs: 0,
            keepalive_interval_secs: 30,
            ssl: false,
            ca_cert_path: String::new(),
            client_cert_path: String::new(),
            client_key_path: String::new(),
            sysdba: false,
            oracle_connection_type: None,
            connection_string: None,
            jdbc_driver_class: None,
            jdbc_driver_paths: vec![],
            redis_connection_mode: None,
            redis_sentinel_master: String::new(),
            redis_sentinel_nodes: String::new(),
            redis_sentinel_username: String::new(),
            redis_sentinel_password: String::new(),
            redis_sentinel_tls: false,
            redis_cluster_nodes: String::new(),
            redis_key_separator: ":".to_string(),
            redis_scan_page_size: Some(1000),
            redis_database_aliases: Default::default(),
            redis_key_templates: Vec::new(),
            redis_key_filter: None,
            redis_key_grouping: None,
            etcd_endpoints: String::new(),
            gbase_server: String::new(),
            informix_server: String::new(),
            external_config: None,
            plugin_id: None,
            plugin_connection_provider: None,
            plugin_connection_type: None,
            connection_secrets: Default::default(),
            one_time: false,
            save_password: true,
            read_only: false,
            is_production: false,
            production_databases: vec!["prod_app".to_string()],
            production_badge_scope: None,
            watermark: None,
            database_info: None,
        }
    }

    #[test]
    fn matches_marked_database_case_insensitively() {
        assert!(is_production_database(&config(), "`PROD_APP`"));
        assert!(!is_production_database(&config(), "staging"));
    }

    #[test]
    fn detects_cross_database_production_targets() {
        assert!(targets_production_database(&config(), "staging", "DELETE FROM prod_app.users WHERE id = 1"));
        assert!(targets_production_database(&config(), "staging", "USE prod_app; DELETE FROM users WHERE id = 1"));
        assert!(targets_production_database(&config(), "staging", "COPY prod_app.users FROM '/tmp/users.csv'"));
        assert!(targets_production_database(&config(), "staging", "DROP DATABASE IF EXISTS `prod_app`"));
        assert!(targets_production_database(&config(), "staging", "CALL prod_app.purge_users()"));
        assert!(targets_production_database(&config(), "staging", "CALL `prod_app`.`purge_users`()"));
        assert!(targets_production_database(&config(), "staging", "GRANT ALL ON prod_app.* TO 'u'@'%'"));
        assert!(targets_production_database(
            &config(),
            "staging",
            "GRANT EXECUTE ON PROCEDURE prod_app.purge_users TO 'u'@'%'"
        ));
        assert!(!targets_production_database(&config(), "staging", "DELETE FROM staging.users WHERE id = 1"));
        assert!(!targets_production_database(&config(), "staging", "CALL staging.purge_users()"));
        assert!(!targets_production_database(&config(), "staging", "GRANT ALL ON staging.* TO 'u'@'%'"));
        assert!(!targets_production_database(
            &config(),
            "staging",
            "DELETE FROM staging.users WHERE note = 'FROM prod_app.users'"
        ));
        assert!(!targets_production_database(
            &config(),
            "staging",
            "SELECT * FROM prod_app.users; DELETE FROM staging.users WHERE id = 1"
        ));
        assert!(targets_production_database(&config(), "staging", "USE prod_app"));
    }

    #[test]
    fn reads_sqlserver_temp_tables_as_sql_instead_of_a_comment() {
        let config = ConnectionConfig { db_type: DatabaseType::SqlServer, ..config() };

        assert!(targets_production_database(&config, "staging", "SELECT * FROM #tmp; DELETE FROM prod_app.dbo.users;"));
    }

    #[test]
    fn reads_sqlserver_backslash_strings_as_literal_data() {
        let config = ConnectionConfig { db_type: DatabaseType::SqlServer, ..config() };

        // T-SQL escapes a quote by doubling it, so `'dir\'` ends at the second quote
        // and the DELETE behind it still targets production.
        assert!(targets_production_database(&config, "staging", r#"SELECT 'dir\'; DELETE FROM prod_app.dbo.users;"#));
    }

    #[test]
    fn keeps_mysql_hash_comments_and_backslash_escapes() {
        let mysql = config();

        assert!(!targets_production_database(&mysql, "staging", "SELECT 1; # DELETE FROM prod_app.users"));
        assert!(!targets_production_database(&mysql, "staging", r#"SELECT 'it\'s; DELETE FROM prod_app.users;'"#));
    }

    #[test]
    fn scans_postgres_and_duckdb_strings_by_the_dialect_lexer_rules() {
        for dialect in [DatabaseType::Postgres, DatabaseType::DuckDb] {
            let plain = sql_target_safety_text(r#"SELECT 'dir\'; DELETE FROM users;"#, &dialect);
            assert!(plain.text.contains("DELETE FROM users"), "{}", plain.text);

            let escape_string = sql_target_safety_text(r#"SELECT E'it\'s; DELETE FROM users;'"#, &dialect);
            assert!(!escape_string.text.contains("DELETE FROM users"), "{}", escape_string.text);
        }
    }

    #[test]
    fn scans_oracle_alternative_quoted_strings_by_the_dialect_lexer_rules() {
        for literal in ["q'[O'Reilly]'", "nq'{O'Reilly}'", "Q'<O'Reilly>'", "q'!O'Reilly!'"] {
            let sql = format!("SELECT {literal} FROM dual; DELETE FROM users;");
            // The quote inside q'...' is literal, so the DELETE after the
            // literal is real code and must stay visible to the gate.
            let scanned = sql_target_safety_text(&sql, &DatabaseType::Oracle);
            assert!(scanned.text.contains("DELETE FROM users"), "{literal}: {}", scanned.text);
            let scanned = sql_target_safety_text(&sql, &DatabaseType::OceanbaseOracle);
            assert!(scanned.text.contains("DELETE FROM users"), "{literal}: {}", scanned.text);
        }

        // SQL-looking text inside the literal stays literal data.
        let inside =
            sql_target_safety_text(r#"SELECT q'[it's; DELETE FROM users;]' FROM dual;"#, &DatabaseType::Oracle);
        assert!(!inside.text.contains("DELETE FROM users"), "{}", inside.text);
    }

    #[test]
    fn keeps_alternative_quoting_specific_to_the_oracle_family() {
        // Oracle reads the whole `q'[O' AS label FROM dual;` as an unterminated
        // alternative-quoted literal; PostgreSQL has no `q'...'` introducer.
        let oracle = sql_target_safety_text("SELECT q'[O' AS label FROM dual;", &DatabaseType::Oracle);
        assert!(!oracle.text.contains("AS label"), "{}", oracle.text);
        let postgres = sql_target_safety_text("SELECT q'[O' AS label FROM dual;", &DatabaseType::Postgres);
        assert!(postgres.text.contains("AS label"), "{}", postgres.text);
    }

    #[test]
    fn keeps_an_identifier_character_before_q_out_of_the_alternative_quote_rules() {
        // `aq` is one identifier, so the following literal is ordinary.
        let scanned = sql_target_safety_text(r#"SELECT aq'[x]' FROM dual; DELETE FROM users;"#, &DatabaseType::Oracle);
        assert!(scanned.text.contains("DELETE FROM users"), "{}", scanned.text);
    }

    #[test]
    fn detects_cross_database_references_for_mcp_database_scope() {
        let allowed = vec!["reporting".to_string()];
        let mysql = DatabaseType::Mysql;
        assert!(!sql_references_disallowed_database(
            "SELECT * FROM reporting.users JOIN reporting.audit_log ON 1 = 1",
            &mysql,
            "reporting",
            &allowed,
        ));
        assert!(sql_references_disallowed_database("SELECT * FROM production.users", &mysql, "reporting", &allowed,));
        assert!(sql_references_disallowed_database(
            "INSERT INTO reporting.audit_log SELECT * FROM production.users",
            &mysql,
            "reporting",
            &allowed,
        ));
        assert!(!sql_references_disallowed_database(
            "SELECT * FROM reporting.users AS users, reporting.audit_log AS audit_log",
            &mysql,
            "reporting",
            &allowed,
        ));
        assert!(sql_references_disallowed_database(
            "SELECT * FROM reporting.users, production.secrets",
            &mysql,
            "reporting",
            &allowed,
        ));
        assert!(sql_references_disallowed_database(
            "SELECT * FROM (SELECT * FROM reporting.users) AS users, reporting.audit_log AS audit_log",
            &mysql,
            "reporting",
            &allowed,
        ));

        let sqlserver = DatabaseType::SqlServer;
        assert!(sql_references_disallowed_database(
            "SELECT * FROM production.dbo.users",
            &sqlserver,
            "reporting",
            &allowed,
        ));
        assert!(sql_references_disallowed_database(
            "SELECT * FROM reporting.production.dbo.users",
            &sqlserver,
            "reporting",
            &allowed,
        ));
        assert!(!sql_references_disallowed_database(
            "SELECT * FROM reporting.dbo.users AS users CROSS APPLY reporting.dbo.visible_data(users.id) AS data",
            &sqlserver,
            "reporting",
            &allowed,
        ));
        assert!(sql_references_disallowed_database(
            "SELECT * FROM reporting.dbo.users AS users OUTER APPLY production.dbo.sensitive_data(users.id) AS data",
            &sqlserver,
            "reporting",
            &allowed,
        ));
        assert!(sql_references_disallowed_database(
            "SELECT * FROM reporting.dbo.users AS users CROSS APPLY (SELECT users.id) AS data",
            &sqlserver,
            "reporting",
            &allowed,
        ));
        assert!(!sql_references_disallowed_database("SELECT * FROM dbo.users", &sqlserver, "reporting", &allowed,));
    }

    /// Exercises connection-aware scope checks with the existing connection fixture.
    fn connection_scope_rejects(sql: &str, db_type: &DatabaseType, active: &str, allowed: &[String]) -> bool {
        let mut connection = config();
        connection.db_type = *db_type;
        super::sql_references_disallowed_database_for_connection(sql, &connection, active, allowed)
    }

    #[test]
    fn postgres_query_blocks_require_a_postgres_connection_profile() {
        // Compatible engines may resolve database qualifiers differently even
        // when they share DatabaseType::Postgres.
        let mut connection = config();
        connection.db_type = DatabaseType::Postgres;
        let allowed = vec!["reporting".to_string()];
        let cte = "WITH c AS (SELECT id FROM public.users) SELECT id, 2 FROM c";
        for profile in [None, Some(""), Some("postgres"), Some("POSTGRES"), Some("polardb-postgres")] {
            connection.driver_profile = profile.map(str::to_string);
            assert!(
                !super::sql_references_disallowed_database_for_connection(cte, &connection, "reporting", &allowed,)
            );
            assert!(super::sql_references_disallowed_database_for_connection(cte, &connection, "production", &allowed));
        }
        for profile in ["cockroachdb", "unknown-profile"] {
            connection.driver_profile = Some(profile.to_string());
            for sql in [
                cte,
                "WITH c AS (SELECT id FROM reporting.users) SELECT c.id, 2 FROM c, production.secrets s",
                "WITH c AS (SELECT id FROM reporting.public.users) SELECT c.id, 2 FROM c, production.public.secrets s",
            ] {
                assert!(
                    super::sql_references_disallowed_database_for_connection(sql, &connection, "reporting", &allowed,),
                    "compatible profile changed scope behavior ({profile}): {sql}"
                );
            }
        }
        assert!(sql_references_disallowed_database(cte, &DatabaseType::Postgres, "reporting", &allowed));
    }

    #[test]
    fn postgres_query_block_boundaries_do_not_trip_mcp_database_scope() {
        // A CTE's FROM must stop at its closing parenthesis so commas in the
        // outer SELECT list are not treated as additional table factors.
        let allowed = vec!["reporting".to_string()];
        for sql in [
            "WITH c AS (VALUES (1)), compared AS (SELECT * FROM c) SELECT 1, 2 FROM compared;",
            "WITH c(x) AS (VALUES (1), (2)), compared AS (SELECT x FROM c)
             SELECT COUNT(*) AS n, SUM(x) AS total FROM compared;",
            r#"WITH samples(state_code, event_code, checked_on, expected_result) AS (
                VALUES
                    (NULL::varchar, NULL::varchar, NULL::date, 'R0'::varchar),
                    (NULL::varchar, NULL::varchar, DATE '2020-01-02', 'R1'::varchar),
                    ('new'::varchar, 'requested'::varchar, NULL::date, 'R2'::varchar),
                    ('other'::varchar, 'responded'::varchar, NULL::date, 'R3'::varchar),
                    ('final_a'::varchar, 'requested'::varchar, NULL::date, 'R6'::varchar)
            ),
            compared AS (
                SELECT s.*,
                    CASE
                        WHEN s.state_code = CAST('final_a' AS varchar) THEN CAST('R6' AS varchar)
                        WHEN s.state_code = CAST('final_b' AS varchar) THEN CAST('R5' AS varchar)
                        WHEN s.state_code = CAST('intermediate' AS varchar) THEN CAST('R4' AS varchar)
                        WHEN s.event_code = CAST('responded' AS varchar) THEN CAST('R3' AS varchar)
                        WHEN s.event_code = CAST('requested' AS varchar) THEN CAST('R2' AS varchar)
                        WHEN s.checked_on::date BETWEEN DATE '2020-01-02' AND DATE '2020-01-05'
                            THEN CAST('R1' AS varchar)
                        ELSE CAST('R0' AS varchar)
                    END AS actual_result,
                    CASE
                        WHEN s.state_code = 'final_a' THEN 'R6'
                        WHEN s.state_code = 'final_b' THEN 'R5'
                        WHEN s.state_code = 'intermediate' THEN 'R4'
                        WHEN (s.state_code IS NULL OR s.state_code = 'new')
                            AND s.event_code = 'responded' THEN 'R3'
                        WHEN (s.state_code IS NULL OR s.state_code = 'new')
                            AND s.event_code = 'requested' THEN 'R2'
                        WHEN s.checked_on::date BETWEEN DATE '2020-01-02' AND DATE '2020-01-05'
                            THEN 'R1'
                        ELSE 'R0'
                    END AS previous_result
                FROM samples s
            )
            SELECT COUNT(1) AS sample_count,
                SUM(CASE WHEN actual_result IS DISTINCT FROM expected_result
                    THEN 1 ELSE 0 END) AS rule_mismatches,
                SUM(CASE WHEN actual_result IS DISTINCT FROM previous_result
                    THEN 1 ELSE 0 END) AS changed_count,
                SUM(CASE WHEN actual_result IS DISTINCT FROM previous_result
                    AND NOT (state_code = 'other' AND event_code IN ('requested', 'responded'))
                    THEN 1 ELSE 0 END) AS unexpected_changes
            FROM compared;"#,
            "WITH c AS (VALUES (1)), compared AS (SELECT * FROM c) SELECT 1 FROM compared;",
            "WITH c AS (VALUES (1)), compared AS (SELECT * FROM c WHERE TRUE) SELECT 1, 2 FROM compared;",
            "WITH c AS (VALUES (1)), compared AS (SELECT * FROM c LIMIT 1) SELECT 1, 2 FROM compared;",
            "WITH c AS (VALUES (1)), compared AS (SELECT * FROM c) SELECT 1, 2 FROM compared WHERE TRUE;",
            "SELECT (SELECT COUNT(*) FROM public.users) AS n, 2 FROM public.audit_log;",
        ] {
            assert!(
                !connection_scope_rejects(sql, &DatabaseType::Postgres, "reporting", &allowed),
                "query block boundaries must not be treated as FROM targets: {sql}"
            );
        }
    }

    #[test]
    fn long_read_only_postgres_queries_keep_the_static_scope_proof() {
        // #14586: the token bound only exists to keep the parser off a blown stack, so
        // it must sit far above ordinary long reports. A read-only CTE with thousands
        // of tokens used to fall back to the comma-FROM scan and be denied as
        // DATABASE_OUT_OF_SCOPE even though every reference was inside the allowlist.
        let allowed = vec!["reporting".to_string()];
        let mut sql = String::from("WITH c AS (SELECT id FROM reporting.users) SELECT c.id");
        for _ in 0..1200 {
            sql.push_str(" + 1");
        }
        sql.push_str(" AS total FROM c");
        assert!(
            sql.split_whitespace().count() > 2048,
            "the regression needs more tokens than the old bound: {}",
            sql.split_whitespace().count()
        );
        assert!(
            !connection_scope_rejects(&sql, &DatabaseType::Postgres, "reporting", &allowed),
            "a long read-only query must keep the static scope proof"
        );
    }

    #[test]
    fn deep_bracket_nesting_is_refused_before_parsing() {
        // The token bound alone cannot bound recursion: a short query can nest far
        // deeper than a long flat one, so depth is refused separately.
        let nested = |depth: usize| format!("SELECT {}1{}", "(".repeat(depth), ")".repeat(depth));
        let tokenize = |sql: &str| {
            sqlparser::tokenizer::Tokenizer::new(&sqlparser::dialect::PostgreSqlDialect {}, sql)
                .with_unescape(false)
                .tokenize()
                .expect("valid tokens")
        };
        let limit = super::MAX_SCOPE_QUERY_NESTING_DEPTH;
        assert!(!super::bracket_nesting_exceeds(&tokenize(&nested(limit)), limit));
        assert!(super::bracket_nesting_exceeds(&tokenize(&nested(limit + 2)), limit));
        // A long, flat query adds tokens but no depth.
        assert!(!super::bracket_nesting_exceeds(&tokenize(&format!("SELECT {}1", "1 + ".repeat(3000))), limit));

        // And the refusal is fail-closed: the query loses the static proof and the
        // comma-FROM scan sees the disallowed database again.
        let allowed = vec!["reporting".to_string()];
        let deep = format!(
            "WITH c AS (SELECT id FROM reporting.users) SELECT {}c.id{} FROM c, production.secrets s",
            "(".repeat(limit + 2),
            ")".repeat(limit + 2)
        );
        assert!(
            connection_scope_rejects(&deep, &DatabaseType::Postgres, "reporting", &allowed),
            "a pathologically nested query must not be relaxed"
        );
    }

    #[test]
    fn postgres_query_structure_preserves_scope_and_literal_semantics() {
        // Schema names, quoted identifiers and unused allowlist entries do not
        // change whether an otherwise static PostgreSQL query can be resolved.
        for sql in [
            "WITH c AS (SELECT id FROM public.users) SELECT id, 2 FROM c",
            "WITH c AS (TABLE public.users) SELECT id, 2 FROM c",
            "SELECT d.id, 2 FROM (SELECT id FROM public.users) d, public.audit_log a",
            "SELECT (SELECT COUNT(*) FROM public.users) AS n, 2 FROM public.audit_log",
            r#"WITH c AS (SELECT id FROM public."users.with.dots]") SELECT id, 2 FROM c"#,
            r#"WITH c AS (SELECT id FROM public."users\history") SELECT id, 2 FROM c"#,
            "WITH c AS (SELECT id FROM public.users) SELECT id, '/*!' FROM c",
            r"WITH c AS (SELECT id FROM public.users) SELECT id, E'it\'s' FROM c",
            r"WITH c AS (SELECT id FROM public.users) SELECT id, $$\$$ FROM c",
        ] {
            for database in ["reporting", "reporting]"] {
                for allowed in [vec![database.to_string()], vec![database.to_string(), "archive]".to_string()]] {
                    assert!(
                        !connection_scope_rejects(sql, &DatabaseType::Postgres, database, &allowed),
                        "static PostgreSQL query rejected: {sql}"
                    );
                }
            }
        }
        assert!(connection_scope_rejects(
            "SELECT id FROM public.users",
            &DatabaseType::Postgres,
            "reporting",
            &["other".to_string()],
        ));
    }

    #[test]
    fn postgres_non_static_queries_keep_the_existing_scope_scan() {
        // Function sources, session-dependent literals and writes remain on the
        // original path; no function-name exceptions weaken this boundary.
        for sql in [
            "WITH c AS (SELECT * FROM generate_series(1, 2) AS n) SELECT n, 2 FROM c",
            r#"WITH c AS (SELECT * FROM jsonb_each('{"a":1}'::jsonb)) SELECT key, value FROM c"#,
            "WITH c AS (SELECT * FROM regexp_split_to_table('a,b', ',') AS value) SELECT value, 2 FROM c",
            "WITH c AS (SELECT * FROM dblink('dbname=other', 'SELECT 1') AS t(id int)) SELECT id, 2 FROM c",
            r"WITH c AS (SELECT id FROM public.users) SELECT id, '\' FROM c",
            r"WITH c AS (SELECT id FROM public.users) SELECT id, N'\' FROM c",
            r"WITH c AS (SELECT id FROM public.users) SELECT 1, '\' -- '; DELETE FROM public.secret; -- ' FROM c",
            "WITH c AS (DELETE FROM public.users RETURNING id) SELECT id, 2 FROM c",
            "WITH seed AS (SELECT id FROM public.users), c AS (UPDATE public.users SET id = 1 RETURNING id) SELECT id, 2 FROM c",
            "WITH seed AS (SELECT id FROM public.users), c AS (INSERT INTO public.users VALUES (1) RETURNING id) SELECT id, 2 FROM c",
            "WITH c AS (SELECT id FROM public.users) SELECT id, 2 AS marker INTO public.copy FROM c",
            "EXPLAIN WITH c AS (SELECT id FROM public.users) SELECT id, 2 FROM c",
            "WITH c AS (SELECT id FROM public.users) SELECT id, 2 FROM c; DELETE FROM public.audit_log",
            "WITH c AS (SELECT id FROM public.users) SELECT id, 2 FROM c UNSUPPORTED SYNTAX",
        ] {
            assert!(
                connection_scope_rejects(
                    sql,
                    &DatabaseType::Postgres,
                    "reporting",
                    &["reporting".to_string()]
                ),
                "unsupported PostgreSQL query lost its existing check: {sql}"
            );
        }
        assert!(!connection_scope_rejects(
            "DELETE FROM public.users WHERE id = 1",
            &DatabaseType::Postgres,
            "reporting",
            &["reporting".to_string()],
        ));
    }

    #[test]
    fn postgres_unreviewed_expression_calls_keep_the_existing_scope_scan() {
        // The same call rule covers every expression position, including
        // nested arguments and aggregate filters; it is not a function denylist.
        let allowed = vec!["reporting".to_string()];
        for sql in [
            "WITH c AS (SELECT id FROM public.users) SELECT dblink_connect('remote', 'dbname=production'), 2 FROM c",
            "WITH c AS (SELECT id FROM public.users) SELECT dblink_exec('dbname=production', 'SET application_name = ''scope_review'''), 2 FROM c",
            "WITH c AS (SELECT id FROM public.users) SELECT dblink('dbname=production', 'SELECT 1'), 2 FROM c",
            "WITH c AS (SELECT id FROM public.users) SELECT remote_value(id), 2 FROM c",
            "WITH c AS (SELECT remote_value(id) AS id FROM public.users) SELECT id, 2 FROM c",
            "WITH c AS (SELECT id FROM public.users) SELECT id, 2 FROM c WHERE remote_value(id) > 0",
            "WITH c AS (SELECT id FROM public.users) SELECT id, COUNT(*) FROM c GROUP BY id HAVING remote_value(id) > 0",
            "WITH c AS (SELECT id FROM public.users) SELECT id, 2 FROM c ORDER BY remote_value(id)",
            "WITH c AS (SELECT id FROM public.users) SELECT COALESCE(remote_value(id), 0), 2 FROM c",
            "WITH c AS (SELECT id FROM public.users) SELECT (SELECT remote_value(id) FROM c), 2 FROM c",
            "WITH c AS (SELECT id FROM public.users) SELECT public.count(id), 2 FROM c",
            "WITH c AS (SELECT id FROM public.users) SELECT \"COUNT\"(id), 2 FROM c",
            "WITH c AS (SELECT id FROM public.users) SELECT COUNT(*) OVER (), 2 FROM c",
        ] {
            assert!(sql_references_disallowed_database(sql, &DatabaseType::Postgres, "reporting", &allowed));
            assert!(
                connection_scope_rejects(sql, &DatabaseType::Postgres, "reporting", &allowed),
                "unreviewed expression call changed its original rejection: {sql}"
            );
        }
        for sql in [
            "WITH c AS (SELECT id FROM public.users) SELECT COUNT(*), SUM(id) FROM c",
            "WITH c AS (SELECT id FROM public.users) SELECT \"count\"(*), \"sum\"(id) FROM c",
        ] {
            assert!(!connection_scope_rejects(sql, &DatabaseType::Postgres, "reporting", &allowed));
        }
        // These shapes already pass the original scanner; falling back must
        // preserve that behavior rather than impose a new function policy.
        for sql in [
            "SELECT remote_value(id) FROM public.users",
            "WITH c AS (SELECT id FROM public.users) SELECT COUNT(*) FILTER (WHERE remote_value(id) > 0), 2 FROM c",
        ] {
            assert!(!sql_references_disallowed_database(sql, &DatabaseType::Postgres, "reporting", &allowed));
            assert!(!connection_scope_rejects(sql, &DatabaseType::Postgres, "reporting", &allowed));
        }
    }

    #[test]
    fn postgres_query_block_fix_does_not_change_other_engines() {
        // Other engines retain their original rejection of these query shapes,
        // including case-sensitive names and mode-dependent MySQL strings.
        let allowed = vec!["reporting".to_string()];
        for (db_type, sql) in [
            (DatabaseType::Mysql, "WITH c AS (SELECT id FROM REPORTING.users) SELECT id, 2 FROM c"),
            (
                DatabaseType::Mysql,
                r"WITH c AS (SELECT id FROM reporting.users) SELECT c.id, '\' FROM c, production.secrets s -- ' FROM c",
            ),
            (DatabaseType::Mysql, "WITH c AS (SELECT id FROM `reporting```.users) SELECT id, 2 FROM c"),
            (DatabaseType::SqlServer, "WITH c AS (SELECT id FROM [reporting]]].dbo.users) SELECT id, 2 FROM c"),
            (
                DatabaseType::Doris,
                "WITH c AS (SELECT id FROM reporting.users) SELECT c.id, 2 FROM c, reporting.production.secrets s",
            ),
            (
                DatabaseType::StarRocks,
                "WITH c AS (SELECT id FROM reporting.users) SELECT c.id, 2 FROM c, reporting.production.secrets s",
            ),
            (DatabaseType::Gaussdb, "WITH c AS (SELECT id FROM public.users) SELECT id, 2 FROM c"),
        ] {
            assert!(
                connection_scope_rejects(sql, &db_type, "reporting", &allowed),
                "non-PostgreSQL query changed behavior ({db_type:?}): {sql}"
            );
        }
    }

    #[test]
    fn mysql_cte_scope_proof_covers_explain_and_insert_forms() {
        // Doris MCP callers send `EXPLAIN WITH …` and `INSERT INTO … WITH …`.
        // Both wrap the same query block, so the static CTE proof must reach
        // them instead of falling back to the legacy FROM scan (#15288).
        let allowed = vec!["reporting".to_string()];
        for sql in [
            "EXPLAIN WITH a AS (SELECT 1 AS id), b AS (SELECT id FROM a), c AS (SELECT id FROM b) SELECT id FROM c LIMIT 1",
            "EXPLAIN ANALYZE WITH a AS (SELECT 1 AS id) SELECT id FROM a",
            "INSERT INTO logs (id) WITH a AS (SELECT 1 AS id), b AS (SELECT id FROM a) SELECT id FROM b",
            "EXPLAIN INSERT INTO logs (id) WITH a AS (SELECT 1 AS id) SELECT id FROM a",
        ] {
            for db_type in [DatabaseType::Doris, DatabaseType::Mysql] {
                assert!(
                    !connection_scope_rejects(sql, &db_type, "reporting", &allowed),
                    "static CTE proof missed a supported form ({db_type:?}): {sql}"
                );
            }
        }
        for sql in [
            "EXPLAIN WITH a AS (SELECT id FROM production.users) SELECT id FROM a",
            "INSERT INTO logs (id) WITH a AS (SELECT id FROM production.users) SELECT id FROM a",
            "WITH a AS (SELECT id FROM production.users) SELECT id FROM a",
            // A UNION body is not part of the static proof; the legacy scan
            // must keep rejecting the cross-database branch.
            "INSERT INTO logs (id) WITH a AS (SELECT 1 AS id) SELECT id FROM a UNION SELECT id FROM production.users",
        ] {
            for db_type in [DatabaseType::Doris, DatabaseType::Mysql] {
                assert!(
                    connection_scope_rejects(sql, &db_type, "reporting", &allowed),
                    "cross-database CTE reference was accepted ({db_type:?}): {sql}"
                );
            }
        }
    }

    #[test]
    fn oversized_postgres_queries_keep_the_existing_scope_scan() {
        // A long left-associative expression can exhaust a worker stack while
        // traversing or dropping its AST despite the parser's recursion limit.
        std::thread::Builder::new()
            .stack_size(2 * 1024 * 1024)
            .spawn(|| {
                let expression = vec!["1"; 30_000].join("+");
                let sql = format!("WITH c AS (SELECT id FROM public.users) SELECT {expression}, 2 FROM c");
                let allowed = vec!["reporting".to_string()];
                assert!(sql_references_disallowed_database(&sql, &DatabaseType::Postgres, "reporting", &allowed));
                assert!(connection_scope_rejects(&sql, &DatabaseType::Postgres, "reporting", &allowed));
                let sql = format!("SELECT {expression} FROM public.users");
                assert!(!sql_references_disallowed_database(&sql, &DatabaseType::Postgres, "reporting", &allowed));
                assert!(!connection_scope_rejects(&sql, &DatabaseType::Postgres, "reporting", &allowed));
            })
            .unwrap()
            .join()
            .unwrap();
    }

    #[test]
    fn plsql_block_terminators_do_not_trip_mcp_database_scope() {
        // PL/SQL 按分号切分后会产生 "end"/"end loop"/"declare ..." 这类无对象目标的
        // 碎片；它们不是事务语句但同样不应被误判为无法解析目标的写语句，否则任何
        // 含 "; end;" 的匿名块、存储过程、包都会被 MCP 库范围整体拒绝。
        let allowed = vec!["mesdev".to_string()];
        let oracle = DatabaseType::Oracle;
        for sql in [
            "begin null; end;",
            "BEGIN NULL; END;",
            "begin\n  insert into reporting_rows values (1);\nend;",
            "declare\n  v_count number;\nbegin\n  null;\nend;",
            "create or replace procedure zap as begin null; end;",
            "create or replace package body zap as procedure go is begin null; end; end;",
        ] {
            assert!(
                !sql_references_disallowed_database(sql, &oracle, "mesdev", &allowed),
                "PL/SQL must not be rejected by database scope: {sql}"
            );
        }
        // 白名单只豁免歧义启发式；限定名引用的收集不受影响，跨库写入仍然拦截
        //（Oracle 属 schema-first 方言，两段式名字首段不计为 database，用 MySQL 验证）。
        assert!(sql_references_disallowed_database(
            "begin delete from production.audit_log; end;",
            &DatabaseType::Mysql,
            "reporting",
            &["reporting".to_string()],
        ));
    }

    #[test]
    fn exact_referenced_databases_preserve_sqlserver_catalog_casing() {
        let mut mssql = config();
        mssql.db_type = DatabaseType::SqlServer;

        let bracketed = sql_referenced_databases_exact_for_connection(
            "UPDATE [AppDb].[dbo].[invoices] SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(!bracketed.uncertain);
        assert_eq!(bracketed.databases, HashSet::from(["AppDb".to_string()]));

        let unquoted = sql_referenced_databases_exact_for_connection(
            "UPDATE APPDB.dbo.invoices SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(!unquoted.uncertain);
        assert!(unquoted.linked_servers.is_empty());
        assert_eq!(unquoted.databases, HashSet::from(["APPDB".to_string()]));

        // Four-part SQL Server linked-server names preserve both the server
        // qualifier and the catalog name.
        let linked_bracketed = sql_referenced_databases_exact_for_connection(
            "UPDATE [LinkedProd].[AppDb].[dbo].[invoices] SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(!linked_bracketed.uncertain);
        assert_eq!(linked_bracketed.databases, HashSet::from(["AppDb".to_string()]));
        assert_eq!(linked_bracketed.linked_servers, HashSet::from(["LinkedProd".to_string()]));

        let linked_unquoted = sql_referenced_databases_exact_for_connection(
            "UPDATE LinkedProd.dev_orders.dbo.invoices SET status = 'VOID'",
            &mssql,
            "dev_orders",
        );
        assert!(!linked_unquoted.uncertain);
        assert_eq!(linked_unquoted.databases, HashSet::from(["dev_orders".to_string()]));
        assert_eq!(linked_unquoted.linked_servers, HashSet::from(["LinkedProd".to_string()]));

        // T-SQL omitted-component multipart names preserve positional slots.
        let linked_omitted_schema = sql_referenced_databases_exact_for_connection(
            "UPDATE LinkedProd.AppDb..invoices SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(!linked_omitted_schema.uncertain);
        assert_eq!(linked_omitted_schema.databases, HashSet::from(["AppDb".to_string()]));
        assert_eq!(linked_omitted_schema.linked_servers, HashSet::from(["LinkedProd".to_string()]));

        let linked_bracketed_omitted_schema = sql_referenced_databases_exact_for_connection(
            "UPDATE [LinkedProd].[AppDb]..[invoices] SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(!linked_bracketed_omitted_schema.uncertain);
        assert_eq!(linked_bracketed_omitted_schema.databases, HashSet::from(["AppDb".to_string()]));
        assert_eq!(linked_bracketed_omitted_schema.linked_servers, HashSet::from(["LinkedProd".to_string()]));

        let linked_omitted_catalog = sql_referenced_databases_exact_for_connection(
            "UPDATE LinkedProd..dbo.invoices SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(!linked_omitted_catalog.uncertain);
        assert!(linked_omitted_catalog.databases.is_empty());
        assert_eq!(linked_omitted_catalog.linked_servers, HashSet::from(["LinkedProd".to_string()]));

        let linked_omitted_catalog_and_schema = sql_referenced_databases_exact_for_connection(
            "UPDATE LinkedProd...invoices SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(!linked_omitted_catalog_and_schema.uncertain);
        assert!(linked_omitted_catalog_and_schema.databases.is_empty());
        assert_eq!(linked_omitted_catalog_and_schema.linked_servers, HashSet::from(["LinkedProd".to_string()]));

        let other_db_omitted_schema = sql_referenced_databases_exact_for_connection(
            "UPDATE OtherDb..invoices SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(!other_db_omitted_schema.uncertain);
        assert!(other_db_omitted_schema.linked_servers.is_empty());
        assert_eq!(other_db_omitted_schema.databases, HashSet::from(["OtherDb".to_string()]));

        let other_db_bracketed_omitted = sql_referenced_databases_exact_for_connection(
            "UPDATE [OtherDb]..[invoices] SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(!other_db_bracketed_omitted.uncertain);
        assert!(other_db_bracketed_omitted.linked_servers.is_empty());
        assert_eq!(other_db_bracketed_omitted.databases, HashSet::from(["OtherDb".to_string()]));

        let local_double_dot =
            sql_referenced_databases_exact_for_connection("UPDATE ..invoices SET status = 'VOID'", &mssql, "appdb");
        assert!(!local_double_dot.uncertain);
        assert!(local_double_dot.linked_servers.is_empty());
        assert_eq!(local_double_dot.databases, HashSet::from(["appdb".to_string()]));

        for invalid_multipart in [
            "UPDATE ...invoices SET status = 'VOID'",
            "UPDATE .AppDb.dbo.invoices SET status = 'VOID'",
            "UPDATE LinkedProd....invoices SET status = 'VOID'",
            "UPDATE a.b.c.d.e SET status = 'VOID'",
        ] {
            let parsed = sql_referenced_databases_exact_for_connection(invalid_multipart, &mssql, "appdb");
            assert!(parsed.uncertain, "must fail closed as uncertain: {invalid_multipart}");
        }

        // Legacy scope & production-safety helpers also reject omitted-component remote/cross-DB forms.
        assert!(sql_references_disallowed_database(
            "UPDATE LinkedProd..dbo.invoices SET status = 'VOID'",
            &DatabaseType::SqlServer,
            "appdb",
            &["appdb".to_string()],
        ));
        assert!(sql_references_disallowed_database(
            "UPDATE OtherDb..invoices SET status = 'VOID'",
            &DatabaseType::SqlServer,
            "appdb",
            &["appdb".to_string()],
        ));
        assert!(!sql_references_disallowed_database(
            "UPDATE ..invoices SET status = 'VOID'",
            &DatabaseType::SqlServer,
            "appdb",
            &["appdb".to_string()],
        ));

        let mut mysql = config();
        mysql.db_type = DatabaseType::Mysql;
        let cross_db = sql_referenced_databases_exact_for_connection(
            "INSERT INTO dev_orders.invoices SELECT * FROM dev_users.invoices",
            &mysql,
            "dev_orders",
        );
        assert!(!cross_db.uncertain);
        assert!(cross_db.linked_servers.is_empty());
        assert_eq!(cross_db.databases, HashSet::from(["dev_orders".to_string(), "dev_users".to_string()]));

        // MySQL database names preserve exact case (e.g. lower_case_table_names = 0),
        // including inside static CTEs.
        let mysql_upper = sql_referenced_databases_exact_for_connection(
            "UPDATE DEV_ORDERS.invoices SET status = 'VOID'",
            &mysql,
            "dev_orders",
        );
        assert!(!mysql_upper.uncertain);
        assert_eq!(mysql_upper.databases, HashSet::from(["DEV_ORDERS".to_string()]));

        let mysql_cte = sql_referenced_databases_exact_for_connection(
            "INSERT INTO dev_orders.summary WITH cte AS (SELECT id FROM DEV_ORDERS.invoices) SELECT id FROM cte",
            &mysql,
            "dev_orders",
        );
        assert!(!mysql_cte.uncertain);
        assert_eq!(mysql_cte.databases, HashSet::from(["dev_orders".to_string(), "DEV_ORDERS".to_string()]));

        // P0 modifier / MERGE / multi-table UPDATE / remote rowset bypass checks:
        let mssql_top = sql_referenced_databases_exact_for_connection(
            "UPDATE TOP (10) OtherDb..invoices SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(!mssql_top.uncertain);
        assert_eq!(mssql_top.databases, HashSet::from(["OtherDb".to_string()]));

        let mssql_top_bare = sql_referenced_databases_exact_for_connection(
            "UPDATE TOP 10 [OtherDb].[dbo].[invoices] SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(!mssql_top_bare.uncertain);
        assert_eq!(mssql_top_bare.databases, HashSet::from(["OtherDb".to_string()]));

        let mssql_merge = sql_referenced_databases_exact_for_connection(
            "MERGE OtherDb..invoices AS t USING appdb.dbo.src AS s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(!mssql_merge.uncertain);
        assert!(mssql_merge.databases.contains("OtherDb"), "{mssql_merge:?}");

        let mssql_openquery = sql_referenced_databases_exact_for_connection(
            "UPDATE OPENQUERY(LinkedProd, 'SELECT status FROM invoices') SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(mssql_openquery.linked_servers.contains("OPENQUERY"), "{mssql_openquery:?}");

        let mysql_modifiers = sql_referenced_databases_exact_for_connection(
            "UPDATE LOW_PRIORITY IGNORE dev_users.invoices SET status = 'VOID'",
            &mysql,
            "dev_orders",
        );
        assert!(!mysql_modifiers.uncertain);
        assert_eq!(mysql_modifiers.databases, HashSet::from(["dev_users".to_string()]));

        let mysql_multi_update = sql_referenced_databases_exact_for_connection(
            "UPDATE dev_orders.invoices i, dev_users.accounts a SET i.status = 'VOID', a.balance = 0",
            &mysql,
            "dev_orders",
        );
        assert!(!mysql_multi_update.uncertain);
        assert_eq!(mysql_multi_update.databases, HashSet::from(["dev_orders".to_string(), "dev_users".to_string()]));

        let mysql_create_schema =
            sql_referenced_databases_exact_for_connection("CREATE SCHEMA dev_users", &mysql, "dev_orders");
        assert!(!mysql_create_schema.uncertain);
        assert_eq!(mysql_create_schema.databases, HashSet::from(["dev_users".to_string()]));

        // P1 valid Target-only DML/DDL forms resolve cleanly to Target without uncertain fallback:
        for local_mssql_sql in [
            "DELETE invoices WHERE invoice_id = 'INV-9001'",
            "INSERT invoices (invoice_id) VALUES ('INV-9002')",
            "UPDATE TOP (10) invoices SET status = 'VOID'",
            "MERGE invoices AS t USING source_tbl AS s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.status = 'VOID'",
            "CREATE SCHEMA app_schema",
        ] {
            let parsed = sql_referenced_databases_exact_for_connection(local_mssql_sql, &mssql, "appdb");
            assert!(!parsed.uncertain, "valid Target-only SQL must not be uncertain: {local_mssql_sql}");
            assert!(parsed.linked_servers.is_empty(), "{local_mssql_sql}: {parsed:?}");
            assert_eq!(parsed.databases, HashSet::from(["appdb".to_string()]), "{local_mssql_sql}");
        }

        for local_mysql_sql in [
            "UPDATE LOW_PRIORITY IGNORE invoices SET status = 'VOID'",
            "UPDATE dev_orders.invoices i, dev_orders.audit a SET i.status = 'VOID', a.updated = 1",
            "CREATE TEMPORARY TABLE IF NOT EXISTS staging_ids (id INT)",
        ] {
            let parsed = sql_referenced_databases_exact_for_connection(local_mysql_sql, &mysql, "dev_orders");
            assert!(!parsed.uncertain, "valid Target-only SQL must not be uncertain: {local_mysql_sql}");
            assert_eq!(parsed.databases, HashSet::from(["dev_orders".to_string()]), "{local_mysql_sql}");
        }

        let mut pg = config();
        pg.db_type = DatabaseType::Postgres;
        for local_pg_sql in [
            "CREATE TEMP TABLE staging_ids (id INT)",
            "CREATE TEMPORARY TABLE IF NOT EXISTS staging_ids (id INT)",
            "CREATE SCHEMA app_schema",
            "CREATE SCHEMA IF NOT EXISTS app_schema",
        ] {
            let parsed = sql_referenced_databases_exact_for_connection(local_pg_sql, &pg, "dev_orders");
            assert!(!parsed.uncertain, "valid Target-only Postgres SQL must not be uncertain: {local_pg_sql}");
            assert_eq!(parsed.databases, HashSet::from(["dev_orders".to_string()]), "{local_pg_sql}");
        }
    }

    #[test]
    fn compound_mutation_targets_and_ctes_preserve_sticky_uncertainty() {
        let mut mssql = config();
        mssql.db_type = DatabaseType::SqlServer;
        let mut mysql = config();
        mysql.db_type = DatabaseType::Mysql;

        // Leading WITH CTE mutations must scan both CTE bodies and main DML targets.
        let with_other_update = sql_referenced_databases_exact_for_connection(
            "WITH s AS (SELECT * FROM appdb.dbo.src) UPDATE OtherDb..invoices SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(with_other_update.databases.contains("OtherDb"), "{with_other_update:?}");

        let with_cte_target_other = sql_referenced_databases_exact_for_connection(
            "WITH target_cte AS (SELECT * FROM OtherDb..invoices) UPDATE target_cte SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(with_cte_target_other.databases.contains("OtherDb"), "{with_cte_target_other:?}");

        let with_cte_target_local = sql_referenced_databases_exact_for_connection(
            "WITH target_cte AS (SELECT * FROM invoices) UPDATE target_cte SET status = 'VOID', updated_at = GETDATE()",
            &mssql,
            "appdb",
        );
        assert!(!with_cte_target_local.uncertain, "{with_cte_target_local:?}");
        assert_eq!(with_cte_target_local.databases, HashSet::from(["appdb".to_string()]));

        let with_cte_unresolved = sql_referenced_databases_exact_for_connection(
            "WITH target_cte AS (SELECT * FROM fn_remote()) UPDATE target_cte SET status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(with_cte_unresolved.uncertain, "{with_cte_unresolved:?}");

        let with_delete_using = sql_referenced_databases_exact_for_connection(
            "WITH s AS (SELECT id FROM appdb.dbo.src) DELETE FROM invoices USING OtherDb..src WHERE invoices.id = src.id",
            &mssql,
            "appdb",
        );
        assert!(with_delete_using.databases.contains("OtherDb"), "{with_delete_using:?}");

        let with_merge_using = sql_referenced_databases_exact_for_connection(
            "WITH s AS (SELECT id FROM appdb.dbo.src) MERGE invoices AS t USING OtherDb..src AS u ON t.id = u.id WHEN MATCHED THEN UPDATE SET t.status = 'VOID'",
            &mssql,
            "appdb",
        );
        assert!(with_merge_using.databases.contains("OtherDb"), "{with_merge_using:?}");

        // Join-based multi-table UPDATE and derived/LATERAL JOIN targets.
        for join_sql in [
            "UPDATE dev_orders.invoices i JOIN dev_users.accounts a ON i.aid = a.id SET a.balance = 0",
            "UPDATE dev_orders.invoices i LEFT JOIN (SELECT * FROM dev_users.accounts) a ON i.aid = a.id SET i.status = 'VOID'",
            "UPDATE dev_orders.invoices i JOIN LATERAL (SELECT * FROM dev_users.accounts) a ON true SET i.status = 'VOID'",
        ] {
            let parsed = sql_referenced_databases_exact_for_connection(join_sql, &mysql, "dev_orders");
            assert!(
                parsed.databases.contains("dev_orders") && parsed.databases.contains("dev_users"),
                "{join_sql}: {parsed:?}"
            );
        }

        // T-SQL OUTPUT ... INTO targets and local table variables.
        let output_other = sql_referenced_databases_exact_for_connection(
            "UPDATE invoices SET status = 'VOID' OUTPUT deleted.id INTO OtherDb.dbo.audit_log",
            &mssql,
            "appdb",
        );
        assert!(output_other.databases.contains("OtherDb"), "{output_other:?}");

        let output_local_var = sql_referenced_databases_exact_for_connection(
            "UPDATE invoices SET status = 'VOID' OUTPUT deleted.id INTO @audit_log (id)",
            &mssql,
            "appdb",
        );
        assert!(!output_local_var.uncertain, "{output_local_var:?}");
        assert_eq!(output_local_var.databases, HashSet::from(["appdb".to_string()]));

        let output_unclassified = sql_referenced_databases_exact_for_connection(
            "UPDATE invoices SET status = 'VOID' OUTPUT deleted.id INTO (SELECT id FROM audit_log)",
            &mssql,
            "appdb",
        );
        assert!(output_unclassified.uncertain, "{output_unclassified:?}");

        // Partially resolved + partially unclassified compound statements must stay
        // uncertain (a resolved FROM/USING source must never mask an unresolved target).
        for unresolved_sql in [
            "UPDATE fn_target() SET x = 1 FROM appdb.dbo.src",
            "DELETE FROM tvf_target(1) USING appdb.dbo.src",
            "UPDATE (SELECT * FROM OtherDb..invoices) SET status = 'VOID'",
            "INSERT INTO FUNCTION foo() SELECT * FROM appdb.dbo.src",
            "UPDATE t SET t.status = 'VOID' FROM fn_remote(1) t",
        ] {
            let parsed = sql_referenced_databases_exact_for_connection(unresolved_sql, &mssql, "appdb");
            assert!(parsed.uncertain, "must fail closed as uncertain: {unresolved_sql} -> {parsed:?}");
        }

        // Benign Target-only mutations with subqueries and EXTRACT(... FROM ...) resolve cleanly.
        for benign_sql in [
            "UPDATE invoices SET status = 'VOID' WHERE id IN (SELECT id FROM customers)",
            "UPDATE invoices SET status = 'VOID' WHERE EXTRACT(YEAR FROM created_at) = 2025",
            "UPDATE t SET t.status = 'VOID' FROM invoices t JOIN (SELECT id FROM customers) c ON t.cid = c.id",
        ] {
            let parsed = sql_referenced_databases_exact_for_connection(benign_sql, &mssql, "appdb");
            assert!(!parsed.uncertain, "benign Target-only mutation must stay certain: {benign_sql} -> {parsed:?}");
            assert_eq!(parsed.databases, HashSet::from(["appdb".to_string()]), "{benign_sql}");
        }

        let cross_db_subquery = sql_referenced_databases_exact_for_connection(
            "UPDATE invoices SET status = 'VOID' WHERE id IN (SELECT id FROM OtherDb..customers)",
            &mssql,
            "appdb",
        );
        assert!(cross_db_subquery.databases.contains("OtherDb"), "{cross_db_subquery:?}");
    }

    #[test]
    fn nested_expression_subqueries_set_ops_grouped_joins_and_postgres_table_functions() {
        let mut mssql = config();
        mssql.db_type = DatabaseType::SqlServer;
        let mut mysql = config();
        mysql.db_type = DatabaseType::Mysql;
        let mut pg = config();
        pg.db_type = DatabaseType::Postgres;

        // Nested scalar/expression subqueries inside COALESCE, arithmetic, VALUES, and SELECT lists.
        for sql in [
            "UPDATE invoices SET total = (SELECT SUM(x) FROM OtherDb..items) WHERE id = 1",
            "UPDATE invoices SET total = COALESCE((SELECT SUM(x) FROM OtherDb..items), 0) WHERE id = 1",
            "INSERT INTO invoices (total) VALUES ((SELECT SUM(x) FROM OtherDb..items))",
            "UPDATE invoices SET x = 1 WHERE (a = 1 OR id IN (SELECT id FROM OtherDb..items))",
        ] {
            let parsed = sql_referenced_databases_exact_for_connection(sql, &mssql, "appdb");
            assert!(parsed.databases.contains("OtherDb"), "{sql}: {parsed:?}");
        }
        let select_scalar_other = sql_referenced_databases_exact_for_connection(
            "SELECT (SELECT 1 FROM dev_users.items) FROM dev_orders.invoices",
            &mysql,
            "dev_orders",
        );
        assert!(select_scalar_other.databases.contains("dev_users"), "{select_scalar_other:?}");
        for unresolved_nested in [
            "UPDATE invoices SET total = COALESCE((SELECT SUM(x) FROM fn_remote()), 0) WHERE id = 1",
            "SELECT (SELECT 1 FROM fn_remote()) FROM dev_orders.invoices",
            "SELECT id FROM dev_orders.invoices UNION SELECT id FROM fn_remote()",
            "INSERT INTO invoices SELECT id FROM appdb.dbo.src UNION ALL SELECT id FROM fn_remote()",
        ] {
            let parsed = sql_referenced_databases_exact_for_connection(unresolved_nested, &mssql, "appdb");
            assert!(parsed.uncertain, "unresolved nested query must fail closed: {unresolved_nested} -> {parsed:?}");
        }

        // Set operations (UNION / INTERSECT / EXCEPT) must inspect every branch.
        for set_op_sql in [
            "INSERT INTO invoices SELECT id FROM appdb.dbo.a UNION SELECT id FROM OtherDb..b",
            "(SELECT id FROM appdb.dbo.a) INTERSECT (SELECT id FROM OtherDb..b)",
            "SELECT id FROM appdb.dbo.a EXCEPT SELECT id FROM OtherDb..b",
        ] {
            let parsed = sql_referenced_databases_exact_for_connection(set_op_sql, &mssql, "appdb");
            assert!(parsed.databases.contains("OtherDb"), "{set_op_sql}: {parsed:?}");
        }

        // Grouped ANSI/MySQL table references in FROM and UPDATE.
        let grouped_select = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM (dev_orders.t1 JOIN dev_orders.t2 ON t1.id = t2.id)",
            &mysql,
            "dev_orders",
        );
        assert!(!grouped_select.uncertain, "{grouped_select:?}");
        assert_eq!(grouped_select.databases, HashSet::from(["dev_orders".to_string()]));

        let grouped_select_cross = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM (dev_users.t1 JOIN dev_orders.t2 ON t1.id = t2.id)",
            &mysql,
            "dev_orders",
        );
        assert!(grouped_select_cross.databases.contains("dev_users"), "{grouped_select_cross:?}");

        let grouped_update_cross = sql_referenced_databases_exact_for_connection(
            "UPDATE (dev_orders.t1 JOIN dev_users.t2 ON t1.id = t2.id) SET t1.x = 1",
            &mysql,
            "dev_orders",
        );
        assert!(
            grouped_update_cross.databases.contains("dev_orders")
                && grouped_update_cross.databases.contains("dev_users"),
            "{grouped_update_cross:?}"
        );

        let grouped_update_local = sql_referenced_databases_exact_for_connection(
            "UPDATE (dev_orders.t1 JOIN dev_orders.t2 ON t1.id = t2.id) SET t1.x = 1",
            &mysql,
            "dev_orders",
        );
        assert!(!grouped_update_local.uncertain, "{grouped_update_local:?}");
        assert_eq!(grouped_update_local.databases, HashSet::from(["dev_orders".to_string()]));

        // PostgreSQL built-in table functions in FROM/JOIN classify cleanly,
        // while unknown functions (e.g. dblink) and DML write targets fail closed.
        for pg_ok in [
            "SELECT * FROM generate_series(1, 5)",
            "SELECT * FROM pg_catalog.generate_series(1, 5)",
            "SELECT * FROM unnest(ARRAY[1, 2])",
            "INSERT INTO staging SELECT x FROM generate_series(1, 5) AS g(x)",
        ] {
            let parsed = sql_referenced_databases_exact_for_connection(pg_ok, &pg, "dev_orders");
            assert!(!parsed.uncertain, "safe Postgres table function should resolve cleanly: {pg_ok} -> {parsed:?}");
            assert_eq!(parsed.databases, HashSet::from(["dev_orders".to_string()]), "{pg_ok}");
        }
        let pg_dblink = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM dblink('dbname=other', 'SELECT 1') AS t(id int)",
            &pg,
            "dev_orders",
        );
        assert!(pg_dblink.uncertain, "{pg_dblink:?}");

        // MySQL JSON_TABLE (including exact query_execution_sql.rs:3019 shape and comma form).
        let mysql_json_table_join = "with tmp as (\n  select 'a,b,c' as `names`\n)\nSELECT jt.name\nFROM tmp t\nJOIN JSON_TABLE(\n    CONCAT('[\"',REPLACE(t.`names`,',','\",\"'),'\"]'),\n    '$[*]' COLUMNS(name VARCHAR(50) PATH '$')\n) jt";
        let parsed_jt_join = sql_referenced_databases_exact_for_connection(mysql_json_table_join, &mysql, "dev_orders");
        assert!(!parsed_jt_join.uncertain, "{parsed_jt_join:?}");
        assert!(!sql_references_disallowed_database(
            mysql_json_table_join,
            &DatabaseType::Mysql,
            "dev_orders",
            &["dev_orders".to_string()],
        ));

        let mysql_json_table_comma =
            "SELECT jt.name FROM tmp t, JSON_TABLE(t.doc, '$[*]' COLUMNS(name VARCHAR(50) PATH '$')) AS jt";
        let parsed_jt_comma =
            sql_referenced_databases_exact_for_connection(mysql_json_table_comma, &mysql, "dev_orders");
        assert!(!parsed_jt_comma.uncertain, "{parsed_jt_comma:?}");
        assert!(!sql_references_disallowed_database(
            mysql_json_table_comma,
            &DatabaseType::Mysql,
            "dev_orders",
            &["dev_orders".to_string()],
        ));

        // Mixed comma + JOIN / CROSS APPLY lists and full table-factor remainder validation.
        let mixed_select_cross = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM dev_orders.t1, dev_orders.t2 JOIN dev_users.t3 ON t2.id = t3.id",
            &mysql,
            "dev_orders",
        );
        assert!(mixed_select_cross.databases.contains("dev_users"), "{mixed_select_cross:?}");

        let mixed_select_trailing_comma = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM dev_orders.t1 JOIN dev_orders.t2 ON t1.id = t2.id, dev_users.t3",
            &mysql,
            "dev_orders",
        );
        assert!(mixed_select_trailing_comma.databases.contains("dev_users"), "{mixed_select_trailing_comma:?}");

        let mixed_update_cross = sql_referenced_databases_exact_for_connection(
            "UPDATE dev_orders.t1, dev_orders.t2 JOIN dev_users.t3 ON t2.id = t3.id SET t1.x = 1",
            &mysql,
            "dev_orders",
        );
        assert!(mixed_update_cross.databases.contains("dev_users"), "{mixed_update_cross:?}");

        let mixed_update_local = sql_referenced_databases_exact_for_connection(
            "UPDATE dev_orders.t1, dev_orders.t2 JOIN dev_orders.t3 ON t2.id = t3.id SET t1.x = 1",
            &mysql,
            "dev_orders",
        );
        assert!(!mixed_update_local.uncertain, "{mixed_update_local:?}");
        assert_eq!(mixed_update_local.databases, HashSet::from(["dev_orders".to_string()]));

        let mixed_unknown_tvf = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM t1, t2 JOIN unknown_tvf(1) ON t2.id = 1",
            &mssql,
            "appdb",
        );
        assert!(mixed_unknown_tvf.uncertain, "{mixed_unknown_tvf:?}");

        let trailing_unclassified = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM invoices alias1 unexpected_extra_token",
            &mssql,
            "appdb",
        );
        assert!(trailing_unclassified.uncertain, "{trailing_unclassified:?}");

        // SQL Server built-in OPENJSON vs cross-DB TVF vs unknown TVF in CROSS APPLY.
        let mssql_openjson = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM orders CROSS APPLY OPENJSON(orders.payload) AS j",
            &mssql,
            "appdb",
        );
        assert!(!mssql_openjson.uncertain, "{mssql_openjson:?}");
        assert_eq!(mssql_openjson.databases, HashSet::from(["appdb".to_string()]));

        let mssql_apply_other_db = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM orders CROSS APPLY OtherDb.dbo.fn_items(orders.id) AS j",
            &mssql,
            "appdb",
        );
        assert!(mssql_apply_other_db.databases.contains("OtherDb"), "{mssql_apply_other_db:?}");

        let mssql_apply_unknown = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM orders CROSS APPLY fn_unknown(orders.id) AS j",
            &mssql,
            "appdb",
        );
        assert!(mssql_apply_unknown.uncertain, "{mssql_apply_unknown:?}");

        // SQLite built-in json_each / json_tree stay local.
        let mut sqlite = config();
        sqlite.db_type = DatabaseType::Sqlite;
        let sqlite_json_each = sql_referenced_databases_exact_for_connection(
            "SELECT value FROM orders, json_each(orders.payload) AS j",
            &sqlite,
            "main",
        );
        assert!(!sqlite_json_each.uncertain, "{sqlite_json_each:?}");
    }

    #[test]
    fn mysql_index_hints_and_joined_merge_sources_preserve_full_target_scanning() {
        let mut mysql = config();
        mysql.db_type = DatabaseType::Mysql;
        let mut mssql = config();
        mssql.db_type = DatabaseType::SqlServer;

        let mysql_for_order_by = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM invoices USE INDEX FOR ORDER BY (idx_created), OtherDb.customers",
            &mysql,
            "dev_orders",
        );
        assert!(!mysql_for_order_by.uncertain, "{mysql_for_order_by:?}");
        assert!(mysql_for_order_by.databases.contains("OtherDb"), "{mysql_for_order_by:?}");

        let mysql_for_join = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM invoices FORCE INDEX FOR JOIN (idx_cid) JOIN OtherDb.customers c ON invoices.cid = c.id",
            &mysql,
            "dev_orders",
        );
        assert!(!mysql_for_join.uncertain, "{mysql_for_join:?}");
        assert!(mysql_for_join.databases.contains("OtherDb"), "{mysql_for_join:?}");

        let mysql_update_for_group_by = sql_referenced_databases_exact_for_connection(
            "UPDATE dev_orders.invoices IGNORE INDEX FOR GROUP BY (idx_g), dev_users.accounts SET dev_orders.invoices.status = 'done'",
            &mysql,
            "dev_orders",
        );
        assert!(!mysql_update_for_group_by.uncertain, "{mysql_update_for_group_by:?}");
        assert!(mysql_update_for_group_by.databases.contains("dev_orders"), "{mysql_update_for_group_by:?}");
        assert!(mysql_update_for_group_by.databases.contains("dev_users"), "{mysql_update_for_group_by:?}");

        // Temporal `FOR SYSTEM_TIME ...` must NOT prematurely terminate the FROM clause.
        let mssql_system_time_cross = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM invoices FOR SYSTEM_TIME AS OF '2026-01-01', OtherDb.dbo.customers",
            &mssql,
            "appdb",
        );
        assert!(mssql_system_time_cross.databases.contains("OtherDb"), "{mssql_system_time_cross:?}");
        assert!(mssql_system_time_cross.uncertain, "{mssql_system_time_cross:?}");

        // Joined MERGE source with multiple joins across databases.
        let mssql_joined_merge_cross = sql_referenced_databases_exact_for_connection(
            "MERGE INTO invoices AS t USING staging_a AS a JOIN OtherDb.dbo.staging_b AS b ON a.id = b.id JOIN OtherDb2.dbo.staging_c AS c ON b.id = c.id ON t.id = a.id WHEN MATCHED THEN UPDATE SET t.status = b.status",
            &mssql,
            "appdb",
        );
        assert!(!mssql_joined_merge_cross.uncertain, "{mssql_joined_merge_cross:?}");
        assert!(mssql_joined_merge_cross.databases.contains("OtherDb"), "{mssql_joined_merge_cross:?}");
        assert!(mssql_joined_merge_cross.databases.contains("OtherDb2"), "{mssql_joined_merge_cross:?}");

        // Joined MERGE source with only local tables stays non-uncertain and local-only.
        let mssql_joined_merge_local = sql_referenced_databases_exact_for_connection(
            "MERGE INTO invoices AS t USING staging_a AS a JOIN staging_b AS b ON a.id = b.id ON t.id = a.id WHEN MATCHED THEN UPDATE SET t.status = b.status",
            &mssql,
            "appdb",
        );
        assert!(!mssql_joined_merge_local.uncertain, "{mssql_joined_merge_local:?}");
        assert_eq!(mssql_joined_merge_local.databases, HashSet::from(["appdb".to_string()]));

        // Malformed / incomplete MERGE USING sources must fail closed (uncertain = true).
        let mssql_merge_missing_when = sql_referenced_databases_exact_for_connection(
            "MERGE INTO invoices AS t USING staging_a AS a JOIN OtherDb.dbo.staging_b AS b ON a.id = b.id ON t.id = a.id",
            &mssql,
            "appdb",
        );
        assert!(mssql_merge_missing_when.uncertain, "{mssql_merge_missing_when:?}");
        assert!(mssql_merge_missing_when.databases.contains("OtherDb"), "{mssql_merge_missing_when:?}");

        let mssql_merge_missing_join_on = sql_referenced_databases_exact_for_connection(
            "MERGE INTO invoices AS t USING staging_a AS a JOIN staging_b AS b ON t.id = a.id WHEN MATCHED THEN DELETE",
            &mssql,
            "appdb",
        );
        assert!(mssql_merge_missing_join_on.uncertain, "{mssql_merge_missing_join_on:?}");

        // Dialect-aware MySQL `CROSS JOIN ... ON / USING` support vs non-MySQL dialects.
        let mysql_cross_join_on = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM orders CROSS JOIN order_items ON orders.id = order_items.order_id",
            &mysql,
            "dev_orders",
        );
        assert!(!mysql_cross_join_on.uncertain, "{mysql_cross_join_on:?}");
        assert_eq!(mysql_cross_join_on.databases, HashSet::from(["dev_orders".to_string()]));

        let mysql_cross_join_using = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM orders CROSS JOIN order_items USING (order_id)",
            &mysql,
            "dev_orders",
        );
        assert!(!mysql_cross_join_using.uncertain, "{mysql_cross_join_using:?}");
        assert_eq!(mysql_cross_join_using.databases, HashSet::from(["dev_orders".to_string()]));

        let mysql_cross_join_cross_db = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM orders CROSS JOIN OtherDb.order_items ON orders.id = order_items.order_id",
            &mysql,
            "dev_orders",
        );
        assert!(!mysql_cross_join_cross_db.uncertain, "{mysql_cross_join_cross_db:?}");
        assert!(mysql_cross_join_cross_db.databases.contains("OtherDb"), "{mysql_cross_join_cross_db:?}");

        // Non-MySQL dialects keep `CROSS JOIN ... ON` rejected while `MERGE ... CROSS JOIN ... ON` assigns `ON` to `MERGE`.
        let mssql_cross_join_on = sql_referenced_databases_exact_for_connection(
            "SELECT * FROM orders CROSS JOIN order_items ON orders.id = order_items.order_id",
            &mssql,
            "appdb",
        );
        assert!(mssql_cross_join_on.uncertain, "{mssql_cross_join_on:?}");

        let mssql_merge_cross_join = sql_referenced_databases_exact_for_connection(
            "MERGE INTO invoices AS t USING staging_a AS a CROSS JOIN staging_b AS b ON t.id = a.id WHEN MATCHED THEN UPDATE SET t.status = b.status",
            &mssql,
            "appdb",
        );
        assert!(!mssql_merge_cross_join.uncertain, "{mssql_merge_cross_join:?}");
        assert_eq!(mssql_merge_cross_join.databases, HashSet::from(["appdb".to_string()]));
    }

    #[test]
    fn matches_shared_sql_target_safety_corpus() {
        let corpus: Vec<ProductionSafetyCorpusCase> =
            serde_json::from_str(include_str!("../../../../tests/fixtures/production-safety-corpus.json"))
                .expect("production safety corpus is valid JSON");

        for corpus_case in corpus {
            let mut config = config();
            config.db_type = corpus_case.dialect;
            config.production_databases = corpus_case.production_databases;
            assert_eq!(
                targets_production_database(&config, &corpus_case.active_database, &corpus_case.sql),
                corpus_case.active,
                "{}",
                corpus_case.name
            );
        }
    }

    #[test]
    fn conservatively_blocks_ambiguous_production_targets() {
        assert!(targets_production_database(&config(), "staging", "CALL purge_users()"));
        assert!(targets_production_database(&config(), "staging", "GRANT PROCESS ON *.* TO 'u'@'%'"));
        assert!(targets_production_database(&config(), "staging", "GRANT ALL ON users TO 'u'@'%'"));
        assert!(targets_production_database(&config(), "staging", "CREATE USER 'u'@'%'"));
    }

    #[test]
    fn resolves_sqlserver_database_qualifiers_dialect_aware() {
        let mut sqlserver = config();
        sqlserver.db_type = DatabaseType::SqlServer;

        assert!(targets_production_database(&sqlserver, "staging", "DELETE FROM prod_app.dbo.users WHERE id = 1"));
        assert!(!targets_production_database(&sqlserver, "staging", "DELETE FROM prod_app.users WHERE id = 1"));
    }

    /// A Spanner JDBC connection is bound to exactly one database, so `a.b` can only be
    /// `schema.table`. Treating `a` as a database name would match a database that cannot
    /// be addressed from this connection at all.
    #[test]
    fn resolves_spanner_qualifiers_as_schema_not_database() {
        let mut spanner = config();
        spanner.db_type = DatabaseType::Spanner;

        assert!(!targets_production_database(&spanner, "staging", "DELETE FROM prod_app.users WHERE TRUE"));
        assert!(targets_production_database(&spanner, "prod_app", "DELETE FROM public.users WHERE TRUE"));
    }

    #[test]
    fn detects_cross_database_mongo_aggregate_write_targets() {
        let mut mongo = config();
        mongo.db_type = DatabaseType::MongoDb;
        mongo.database = Some("staging".to_string());
        mongo.production_databases = vec!["production".to_string()];

        assert!(mongo_pipeline_targets_production_database(
            &mongo,
            "staging",
            r#"[{"$out":{"db":"production","coll":"copied"}}]"#
        ));
        assert!(mongo_pipeline_targets_production_database(
            &mongo,
            "staging",
            r#"[{"$merge":{"into":{"db":"production","coll":"copied"}}}]"#
        ));
        assert!(!mongo_pipeline_targets_production_database(&mongo, "staging", r#"[{"$out":"copied"}]"#));
        assert!(mongo_pipeline_targets_production_database(&mongo, "production", r#"[{"$merge":{"into":"copied"}}]"#));
    }

    #[test]
    fn fails_closed_for_indeterminate_mongo_aggregate_write_targets() {
        let mut mongo = config();
        mongo.db_type = DatabaseType::MongoDb;
        mongo.database = None;
        mongo.production_databases = vec!["production".to_string()];

        assert!(mongo_pipeline_targets_production_database(&mongo, "", r#"[{"$out":"copied"}]"#));
        assert!(mongo_pipeline_targets_production_database(
            &mongo,
            "staging",
            r#"[{"$merge":{"whenMatched":"replace"}}]"#
        ));
    }
}
