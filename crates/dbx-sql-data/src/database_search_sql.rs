use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::models::connection::DatabaseType;
use crate::sql_dialect::{
    firebird_rows_clause, pagination_strategy, qualified_table_name, quote_table_identifier,
    sqlserver_select_top_clause, PaginationContext, TablePaginationStrategy,
};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DatabaseSearchColumn {
    pub name: String,
    pub data_type: String,
    #[serde(default)]
    pub is_primary_key: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseSearchSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub table_name: String,
    #[serde(default)]
    pub columns: Vec<DatabaseSearchColumn>,
    pub term: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseSearchSql {
    pub sql: String,
    pub searchable_columns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResultWhereOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    #[serde(default)]
    pub columns: Vec<DatabaseSearchColumn>,
    #[serde(default)]
    pub result_columns: Vec<String>,
    #[serde(default)]
    pub row: Vec<Value>,
    #[serde(default)]
    pub matched_columns: Vec<String>,
}

const TEXT_TYPES: &[&str] =
    &["char", "text", "clob", "varchar", "nvarchar", "nchar", "uuid", "uniqueidentifier", "enum"];
const NUMBER_TYPES: &[&str] = &["int", "serial", "number", "numeric", "decimal", "float", "double", "real", "money"];
const SKIPPED_TYPES: &[&str] = &["blob", "binary", "bytea", "image", "geometry", "geography"];
/// Names that contain a number type, but whose values are not one number. PostgreSQL also
/// calls an array of `int4` `_int4`.
const NOT_NUMBER_TYPES: &[&str] =
    &["interval", "range", "array", "[", "<", "map(", "tuple(", "struct", "row(", "nested", "set(", "list(", "enum"];

pub fn is_text_search_column(column: &DatabaseSearchColumn) -> bool {
    let data_type = column.data_type.to_ascii_lowercase();
    if SKIPPED_TYPES.iter().any(|skipped| data_type.contains(skipped)) {
        return false;
    }
    TEXT_TYPES.iter().any(|text_type| data_type.contains(text_type))
}

pub fn is_numeric_search_column(column: &DatabaseSearchColumn) -> bool {
    let data_type = column.data_type.to_ascii_lowercase();
    if SKIPPED_TYPES.iter().any(|skipped| data_type.contains(skipped)) {
        return false;
    }
    if data_type.starts_with('_')
        || NOT_NUMBER_TYPES.iter().any(|other| data_type.contains(other))
        // `point` contains `int`, but `floating point` is a number.
        || (data_type.contains("point") && !data_type.contains("float"))
    {
        return false;
    }
    NUMBER_TYPES.iter().any(|number_type| data_type.contains(number_type))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableSearchConditions {
    pub where_clause: String,
    pub searchable_columns: Vec<String>,
}

/// 单表搜索条件拼装：数据搜索单表查询与多表探测分支共用，
/// 保证两条路径对同一表同一关键词产出完全一致的 WHERE 条件。
pub fn build_table_search_conditions(
    database_type: Option<DatabaseType>,
    driver_profile: Option<&str>,
    columns: &[DatabaseSearchColumn],
    term: &str,
) -> Option<TableSearchConditions> {
    let term = clean_term(term);
    if term.is_empty() {
        return None;
    }

    let text_columns: Vec<_> = columns.iter().filter(|column| is_text_search_column(column)).collect();
    let numeric_term = parse_numeric_term(&term);
    let numeric_columns: Vec<_> = if numeric_term.is_some() {
        columns.iter().filter(|column| is_numeric_search_column(column)).collect()
    } else {
        Vec::new()
    };

    let mut conditions = Vec::new();
    for column in &text_columns {
        let identifier = quote_table_identifier(database_type, &column.name);
        conditions.push(text_search_condition(database_type, driver_profile, column, &identifier, &term));
    }
    for column in &numeric_columns {
        let identifier = quote_table_identifier(database_type, &column.name);
        let term = numeric_term.as_deref().unwrap_or_default();
        conditions.push(search_equality(database_type, &column.data_type, &identifier, term, Some(term)));
    }
    if conditions.is_empty() {
        return None;
    }

    Some(TableSearchConditions {
        where_clause: conditions.join(" OR "),
        searchable_columns: text_columns
            .iter()
            .chain(numeric_columns.iter())
            .map(|column| column.name.clone())
            .collect(),
    })
}

pub fn build_database_search_sql(options: DatabaseSearchSqlOptions) -> Option<DatabaseSearchSql> {
    let conditions = build_table_search_conditions(
        options.database_type,
        options.driver_profile.as_deref(),
        &options.columns,
        &options.term,
    )?;
    let table = qualified_table_name(options.database_type, options.schema.as_deref(), &options.table_name);
    let where_clause = conditions.where_clause;
    let limit = clamp_limit(options.limit);
    let searchable_columns = conditions.searchable_columns;

    let sql = match pagination_strategy(options.database_type, PaginationContext::BoundedRead) {
        // Teradata spells the row cap as `TOP n` and rejects `LIMIT` (#14604). This
        // query never pages, so `TOP` expresses the limit exactly.
        _ if options.database_type == Some(DatabaseType::Teradata) => {
            format!("SELECT TOP {limit} * FROM {table} WHERE ({where_clause});")
        }
        // Totality arm: the guard above already handled Teradata.
        TablePaginationStrategy::TeradataTop => format!("SELECT TOP {limit} * FROM {table} WHERE ({where_clause})"),
        TablePaginationStrategy::SqlServerTop => format!("SELECT {} * FROM {table} WHERE ({where_clause})", sqlserver_select_top_clause(limit)),
        TablePaginationStrategy::IrisTop => format!("SELECT TOP {limit} * FROM {table} WHERE ({where_clause})"),
        TablePaginationStrategy::InformixFirst => format!("SELECT FIRST {limit} * FROM {table} WHERE ({where_clause})"),
        TablePaginationStrategy::FirebirdRows => {
            let rows = firebird_rows_clause(limit, 0);
            format!("SELECT * FROM {table} WHERE ({where_clause}) {rows}")
        }
        TablePaginationStrategy::Db2FetchFirst | TablePaginationStrategy::FetchFirst => {
            format!("SELECT * FROM {table} WHERE ({where_clause}) FETCH FIRST {limit} ROWS ONLY")
        }
        TablePaginationStrategy::Rownum => {
            format!("SELECT * FROM (SELECT * FROM {table} WHERE ({where_clause})) WHERE ROWNUM <= {limit}")
        }
        TablePaginationStrategy::AgentMaxRows => format!("SELECT * FROM {table} WHERE ({where_clause});"),
        TablePaginationStrategy::QuestDbLimit
        | TablePaginationStrategy::LimitOffset
        // Bounded search reads never offset; a bare `LIMIT` is valid in the
        // OFFSET-first engines' grammar too (Trino/PrestoDB, #16800).
        | TablePaginationStrategy::OffsetLimit => {
            format!("SELECT * FROM {table} WHERE ({where_clause}) LIMIT {limit};")
        }
        TablePaginationStrategy::Unbounded => format!("SELECT * FROM {table} WHERE ({where_clause})"),
    };

    Some(DatabaseSearchSql { sql, searchable_columns })
}

pub fn build_search_result_where(options: SearchResultWhereOptions) -> String {
    let mut value_by_column = std::collections::HashMap::new();
    for (index, column) in options.result_columns.iter().enumerate() {
        if let Some(value) = options.row.get(index) {
            value_by_column.insert(column.to_ascii_lowercase(), value);
        }
    }

    let primary_columns: Vec<_> = options
        .columns
        .iter()
        .filter(|column| column.is_primary_key && value_by_column.contains_key(&column.name.to_ascii_lowercase()))
        .collect();
    let fallback_columns: Vec<_> = options
        .columns
        .iter()
        .filter(|column| {
            options.matched_columns.iter().any(|name| name.eq_ignore_ascii_case(&column.name))
                && value_by_column.contains_key(&column.name.to_ascii_lowercase())
        })
        .collect();
    let selected_columns = if primary_columns.is_empty() { fallback_columns } else { primary_columns };

    selected_columns
        .iter()
        .take(3)
        .map(|column| {
            let identifier = quote_table_identifier(options.database_type, &column.name);
            let value = value_by_column.get(&column.name.to_ascii_lowercase()).copied().unwrap_or(&Value::Null);
            if value.is_null() {
                format!("{identifier} IS NULL")
            } else {
                let numeric_literal = match value {
                    Value::Number(number) => Some(number.to_string()),
                    Value::String(text) if is_numeric_search_column(column) => parse_numeric_term(text),
                    _ => None,
                };
                match numeric_literal {
                    Some(literal) => search_equality(
                        options.database_type,
                        &column.data_type,
                        &identifier,
                        &literal,
                        Some(value.as_str().unwrap_or(&literal)),
                    ),
                    None => search_equality(
                        options.database_type,
                        &column.data_type,
                        &identifier,
                        &sql_value_literal(options.database_type, value),
                        None,
                    ),
                }
            }
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn clean_term(term: &str) -> String {
    term.trim().to_string()
}

pub(crate) fn clamp_limit(limit: Option<usize>) -> usize {
    limit.unwrap_or(20).clamp(1, 100)
}

fn parse_numeric_term(term: &str) -> Option<String> {
    let trimmed = clean_term(term);
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let start = usize::from(matches!(bytes.first(), Some(b'+') | Some(b'-')));
    let number = &trimmed[start..];
    if number.is_empty() {
        return None;
    }
    let mut dot_count = 0;
    let mut digit_count = 0;
    for ch in number.chars() {
        if ch == '.' {
            dot_count += 1;
            if dot_count > 1 {
                return None;
            }
        } else if ch.is_ascii_digit() {
            digit_count += 1;
        } else {
            return None;
        }
    }
    if digit_count == 0 {
        None
    } else {
        Some(trimmed)
    }
}

/// MySQL (default sql_mode), GoldenDB, Spark SQL and ClickHouse read `\` as an
/// escape inside string literals, so a backslash must be doubled to reach the
/// server as itself.
fn uses_backslash_string_escapes(database_type: Option<DatabaseType>) -> bool {
    matches!(
        database_type,
        Some(DatabaseType::Mysql | DatabaseType::ClickHouse | DatabaseType::Goldendb | DatabaseType::Spark)
    )
}

fn sql_string_literal(database_type: Option<DatabaseType>, value: &str) -> String {
    let escaped = value.replace('\'', "''");
    if uses_backslash_string_escapes(database_type) {
        format!("'{}'", escaped.replace('\\', "\\\\"))
    } else {
        format!("'{escaped}'")
    }
}

fn like_pattern(term: &str) -> String {
    let mut pattern = String::from("%");
    for ch in clean_term(term).to_ascii_lowercase().chars() {
        if matches!(ch, '~' | '%' | '_') {
            pattern.push('~');
        }
        pattern.push(ch);
    }
    pattern.push('%');
    pattern
}

fn text_cast_expression(database_type: Option<DatabaseType>, driver_profile: Option<&str>, identifier: &str) -> String {
    match database_type {
        Some(DatabaseType::Mysql) => format!("LOWER(CAST({identifier} AS CHAR))"),
        Some(DatabaseType::SqlServer)
            if driver_profile.is_some_and(|profile| profile.trim().eq_ignore_ascii_case("sqlserver-legacy")) =>
        {
            format!("LOWER(CAST({identifier} AS NVARCHAR(4000)))")
        }
        Some(DatabaseType::SqlServer) => format!("LOWER(CAST({identifier} AS NVARCHAR(MAX)))"),
        Some(DatabaseType::Oracle | DatabaseType::OceanbaseOracle) => {
            format!("LOWER(CAST({identifier} AS VARCHAR2(4000)))")
        }
        Some(DatabaseType::ClickHouse) => format!("lower(toString({identifier}))"),
        _ => format!("LOWER(CAST({identifier} AS TEXT))"),
    }
}

/// Oracle 家族的 CLOB 列不能走 CAST AS VARCHAR2(4000)：内容超 4000 字符时直接抛
/// ORA-22835（整表不可搜）。改用 DBMS_LOB.INSTR 全量搜索——不截断、不报错；
/// LOWER(CLOB) 返回 CLOB，INSTR 对 CLOB 直接可用。DM8/OB Oracle 模式均提供 DBMS_LOB。
/// INSTR 按字面子串匹配，与 LIKE '%term%' ESCAPE（通配符已被转义为字面量）语义一致。
fn is_oracle_family_clob(database_type: Option<DatabaseType>, data_type: &str) -> bool {
    matches!(database_type, Some(DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng))
        && data_type.to_ascii_lowercase().contains("clob")
}

fn text_search_condition(
    database_type: Option<DatabaseType>,
    driver_profile: Option<&str>,
    column: &DatabaseSearchColumn,
    identifier: &str,
    term: &str,
) -> String {
    if is_oracle_family_clob(database_type, &column.data_type) {
        return format!(
            "DBMS_LOB.INSTR(LOWER({identifier}), {}) > 0",
            sql_string_literal(database_type, &clean_term(term).to_ascii_lowercase())
        );
    }
    format!(
        "{} LIKE {} ESCAPE '~'",
        text_cast_expression(database_type, driver_profile, identifier),
        sql_string_literal(database_type, &like_pattern(term))
    )
}

/// Whether a search compares a column by value, so that 42 finds 42.00, and not by its text.
pub fn is_searched_by_value(database_type: Option<DatabaseType>, data_type: &str) -> bool {
    !crate::data_grid_sql::is_postgres_like_pattern_database(database_type)
        || is_money(data_type)
        || is_plain_number(data_type)
}

const PLAIN_NUMBERS: &[&str] = &[
    "tinyint",
    "smallint",
    "mediumint",
    "int",
    "integer",
    "bigint",
    "int1",
    "int2",
    "int4",
    "int8",
    "int16",
    "smallserial",
    "serial",
    "bigserial",
    "numeric",
    "decimal",
    "number",
    "real",
    "float",
    "float4",
    "float8",
    "double",
];

fn type_words(data_type: &str) -> impl Iterator<Item = String> {
    let name = data_type.split('(').next().unwrap_or_default().to_ascii_lowercase();
    name.split_whitespace().map(str::to_string).collect::<Vec<_>>().into_iter()
}

fn is_money(data_type: &str) -> bool {
    type_words(data_type).any(|word| word == "money")
}

fn is_plain_number(data_type: &str) -> bool {
    type_words(data_type).next().is_some_and(|word| PLAIN_NUMBERS.contains(&word.as_str()))
}

/// Use the same typed equality when searching and reopening a result row.
fn search_equality(
    database_type: Option<DatabaseType>,
    data_type: &str,
    identifier: &str,
    literal: &str,
    numeric_text: Option<&str>,
) -> String {
    let literal =
        crate::data_grid_sql::clickhouse_float_predicate_literal(literal.to_string(), database_type, Some(data_type));
    let Some(numeric_text) =
        numeric_text.filter(|_| crate::data_grid_sql::is_postgres_like_pattern_database(database_type))
    else {
        return format!("{identifier} = {literal}");
    };
    if is_money(data_type) {
        return format!("CAST({identifier} AS NUMERIC) = {literal}");
    }
    if is_plain_number(data_type) {
        return format!("{identifier} = {literal}");
    }
    // The name is the user's own, such as an enum `paint_kind` or a domain `positive_int`.
    format!("CAST({identifier} AS TEXT) = {}", sql_string_literal(database_type, numeric_text))
}

fn sql_value_literal(database_type: Option<DatabaseType>, value: &Value) -> String {
    match value {
        Value::Null => "NULL".to_string(),
        Value::Number(number) => number.to_string(),
        Value::Bool(value) => {
            if *value {
                "TRUE".to_string()
            } else {
                "FALSE".to_string()
            }
        }
        Value::String(value) => {
            if database_type == Some(DatabaseType::SqlServer) {
                format!("N{}", sql_string_literal(database_type, value))
            } else {
                sql_string_literal(database_type, value)
            }
        }
        other => sql_string_literal(database_type, &other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, data_type: &str, is_primary_key: bool) -> DatabaseSearchColumn {
        DatabaseSearchColumn { name: name.to_string(), data_type: data_type.to_string(), is_primary_key }
    }

    /// #14604: Teradata rejects `LIMIT`; the row search caps with `TOP n` instead.
    #[test]
    fn teradata_search_uses_top_instead_of_limit() {
        let query = build_database_search_sql(DatabaseSearchSqlOptions {
            database_type: Some(DatabaseType::Teradata),
            driver_profile: None,
            schema: Some("DLWEB".to_string()),
            table_name: "USERS".to_string(),
            columns: vec![col("NAME", "varchar", false)],
            term: "alice".to_string(),
            limit: Some(20),
        })
        .unwrap();

        assert!(query.sql.starts_with("SELECT TOP 20 * FROM"), "{}", query.sql);
        assert!(!query.sql.to_uppercase().contains("LIMIT"), "{}", query.sql);
    }

    #[test]
    fn oracle_family_clob_columns_use_dbms_lob_instr() {
        let query = build_database_search_sql(DatabaseSearchSqlOptions {
            database_type: Some(DatabaseType::Oracle),
            driver_profile: None,
            schema: Some("ZOEDM".to_string()),
            table_name: "CLOSED_LOOP_VIEW_LOG".to_string(),
            columns: vec![col("ID", "number", true), col("TITLE", "varchar2", false), col("CONTENT", "clob", false)],
            term: "closed_loop".to_string(),
            limit: Some(20),
        })
        .unwrap();

        // CLOB 列走 DBMS_LOB.INSTR(全量、不抛 ORA-22835),varchar2 列保持 CAST+LIKE
        assert!(query.sql.contains("DBMS_LOB.INSTR(LOWER(\"CONTENT\"), 'closed_loop') > 0"));
        // LIKE 侧通配符照常转义(_ → ~_)
        assert!(query.sql.contains("LOWER(CAST(\"TITLE\" AS VARCHAR2(4000))) LIKE '%closed~_loop%' ESCAPE '~'"));

        // Dameng / OceanBase Oracle 同为 Oracle 家族
        let dameng = build_database_search_sql(DatabaseSearchSqlOptions {
            database_type: Some(DatabaseType::Dameng),
            driver_profile: None,
            schema: None,
            table_name: "t".to_string(),
            columns: vec![col("BODY", "clob", false)],
            term: "x".to_string(),
            limit: None,
        })
        .unwrap();
        assert!(dameng.sql.contains("DBMS_LOB.INSTR(LOWER(\"BODY\"), 'x') > 0"));

        // 其他方言的 clob/text 列不受影响,仍走 CAST+LIKE
        let mysql = build_database_search_sql(DatabaseSearchSqlOptions {
            database_type: Some(DatabaseType::Mysql),
            driver_profile: None,
            schema: None,
            table_name: "t".to_string(),
            columns: vec![col("body", "longtext", false)],
            term: "x".to_string(),
            limit: None,
        })
        .unwrap();
        assert!(mysql.sql.contains("LIKE '%x%'"));
    }

    #[test]
    fn builds_table_search_query_over_text_columns() {
        let query = build_database_search_sql(DatabaseSearchSqlOptions {
            database_type: Some(DatabaseType::Mysql),
            driver_profile: None,
            schema: None,
            table_name: "users".to_string(),
            columns: vec![col("id", "bigint", true), col("email", "varchar", false), col("avatar", "blob", false)],
            term: "alice@example.com".to_string(),
            limit: Some(20),
        })
        .unwrap();

        assert_eq!(query.searchable_columns, vec!["email"]);
        assert_eq!(
            query.sql,
            "SELECT * FROM `users` WHERE (LOWER(CAST(`email` AS CHAR)) LIKE '%alice@example.com%' ESCAPE '~') LIMIT 20;"
        );
    }

    #[test]
    fn uses_legacy_sqlserver_cast_without_max_type() {
        let query = build_database_search_sql(DatabaseSearchSqlOptions {
            database_type: Some(DatabaseType::SqlServer),
            driver_profile: Some(" SQLSERVER-LEGACY ".to_string()),
            schema: Some("dbo".to_string()),
            table_name: "users".to_string(),
            columns: vec![col("name", "nvarchar", false)],
            term: "alice".to_string(),
            limit: Some(20),
        })
        .unwrap();

        assert_eq!(
            query.sql,
            "SELECT TOP 20 * FROM [dbo].[users] WHERE (LOWER(CAST([name] AS NVARCHAR(4000))) LIKE '%alice%' ESCAPE '~')"
        );
    }

    #[test]
    fn adds_numeric_predicates_only_for_numeric_terms() {
        let query = build_database_search_sql(DatabaseSearchSqlOptions {
            database_type: Some(DatabaseType::Postgres),
            driver_profile: None,
            schema: Some("public".to_string()),
            table_name: "orders".to_string(),
            columns: vec![col("id", "integer", true), col("note", "text", false)],
            term: "42".to_string(),
            limit: Some(10),
        })
        .unwrap();

        assert_eq!(query.searchable_columns, vec!["note", "id"]);
        assert!(query.sql.contains("\"id\" = 42"));
        assert!(query.sql.contains("FROM \"public\".\"orders\""));
    }

    #[test]
    fn a_number_is_compared_with_numbers_only() {
        let condition = |database_type, data_type: &str| {
            build_table_search_conditions(Some(database_type), None, &[col("c", data_type, false)], "42")
                .map(|conditions| conditions.where_clause)
        };
        use DatabaseType::*;
        for (database_type, types) in [
            (Postgres, &["integer", "int8", "numeric(10,2)", "double precision", "bigserial"][..]),
            (Oracle, &["NUMBER(10,2)", "FLOAT"]),
            (SqlServer, &["int identity", "money"]),
            (Mysql, &["bigint unsigned", "decimal(10,2)"]),
            (ClickHouse, &["Nullable(Int32)", "LowCardinality(UInt64)", "Decimal(10, 2)"]),
            (Sqlite, &["FLOATING POINT", "UNSIGNED BIG INT"]),
        ] {
            for data_type in types {
                let found = condition(database_type, data_type).unwrap_or_default();
                assert!(found.ends_with(" = 42"), "{database_type:?} {data_type}: {found}");
            }
        }
        for (database_type, types) in [
            (Postgres, &["interval", "point", "integer[]", "_int4", "int4range", "int8multirange"][..]),
            (Oracle, &["INTERVAL DAY(2) TO SECOND(6)"]),
            (Mysql, &["multipoint", "set('int')"]),
            (ClickHouse, &["Array(Int32)", "Map(String, Int64)", "Tuple(Int32)", "IntervalDay"]),
            (DuckDb, &["INTEGER[]", "STRUCT(a INTEGER)", "MAP(VARCHAR, INTEGER)"]),
            (Hive, &["array<int>", "map<string,int>"]),
            (Trino, &["array(integer)", "row(a integer)", "interval day to second"]),
        ] {
            for data_type in types {
                let found = condition(database_type, data_type).unwrap_or_default();
                assert!(!found.contains("= 42"), "{database_type:?} {data_type}: {found}");
            }
        }
        for database_type in [Postgres, Kingbase, OpenGauss, Redshift] {
            assert_eq!(condition(database_type, "money").unwrap(), "CAST(\"c\" AS NUMERIC) = 42");
            for own_type in ["paint_kind", "positive_int", "public.integration_state"] {
                assert_eq!(condition(database_type, own_type).unwrap(), "CAST(\"c\" AS TEXT) = '42'");
            }
        }
    }

    #[test]
    fn postgres_reopens_results_with_their_search_equality() {
        let columns = vec![col("price", "money", true), col("amount", "numeric", true), col("tag", "paint_kind", true)];
        let where_clause = build_search_result_where(SearchResultWhereOptions {
            database_type: Some(DatabaseType::Postgres),
            columns,
            result_columns: vec!["price".to_string(), "amount".to_string(), "tag".to_string()],
            row: vec![serde_json::json!("42.00"), serde_json::json!("42.000"), serde_json::json!(" 042 ")],
            matched_columns: vec![],
        });

        assert_eq!(
            where_clause,
            r#"CAST("price" AS NUMERIC) = 42.00 AND "amount" = 42.000 AND CAST("tag" AS TEXT) = ' 042 '"#
        );
    }

    #[test]
    fn cassandra_bounded_search_keeps_its_limit() {
        let query = build_database_search_sql(DatabaseSearchSqlOptions {
            database_type: Some(DatabaseType::Cassandra),
            driver_profile: None,
            schema: Some("app".to_string()),
            table_name: "events".to_string(),
            columns: vec![col("id", "int", true)],
            term: "42".to_string(),
            limit: Some(17),
        })
        .unwrap();

        assert!(query.sql.ends_with(" LIMIT 17;"), "sql was: {}", query.sql);
    }

    #[test]
    fn builds_oceanbase_oracle_search_query_with_rownum_limit() {
        let query = build_database_search_sql(DatabaseSearchSqlOptions {
            database_type: Some(DatabaseType::OceanbaseOracle),
            driver_profile: None,
            schema: Some("APP".to_string()),
            table_name: "USERS".to_string(),
            columns: vec![col("NAME", "varchar2", false)],
            term: "alice".to_string(),
            limit: Some(20),
        })
        .unwrap();

        assert_eq!(query.searchable_columns, vec!["NAME"]);
        assert_eq!(
            query.sql,
            "SELECT * FROM (SELECT * FROM \"APP\".\"USERS\" WHERE (LOWER(CAST(\"NAME\" AS VARCHAR2(4000))) LIKE '%alice%' ESCAPE '~')) WHERE ROWNUM <= 20"
        );
    }

    #[test]
    fn returns_none_for_tables_without_searchable_columns() {
        assert_eq!(
            build_database_search_sql(DatabaseSearchSqlOptions {
                database_type: Some(DatabaseType::Sqlite),
                driver_profile: None,
                schema: None,
                table_name: "files".to_string(),
                columns: vec![col("payload", "blob", false)],
                term: "needle".to_string(),
                limit: None,
            }),
            None
        );
    }

    #[test]
    fn builds_stable_where_predicate_for_opening_result_rows() {
        let where_clause = build_search_result_where(SearchResultWhereOptions {
            database_type: Some(DatabaseType::SqlServer),
            columns: vec![col("id", "integer", true), col("email", "varchar", false)],
            result_columns: vec!["id".to_string(), "email".to_string()],
            row: vec![Value::from(42), Value::from("alice@example.com")],
            matched_columns: Vec::new(),
        });

        assert_eq!(where_clause, "[id] = 42");
    }

    fn search_where(database_type: DatabaseType, term: &str) -> String {
        build_table_search_conditions(Some(database_type), None, &[col("path", "varchar", false)], term)
            .unwrap()
            .where_clause
    }

    fn reopen_where(database_type: DatabaseType, key: &str) -> String {
        build_search_result_where(SearchResultWhereOptions {
            database_type: Some(database_type),
            columns: vec![col("path", "varchar", true)],
            result_columns: vec!["path".to_string()],
            row: vec![Value::from(key)],
            matched_columns: Vec::new(),
        })
    }

    /// Backslash-escaping dialects (MySQL, GoldenDB, Spark, ClickHouse) read `\` as an
    /// escape inside string literals, so `C:\temp` used to search for `c:<TAB>emp` and
    /// `it\'s` left the literal unterminated; a trailing `\` swallowed the closing quote.
    /// Engines with standard strings keep a single backslash.
    #[test]
    fn search_terms_escape_backslashes_for_backslash_escaping_dialects() {
        let cases = [
            (DatabaseType::Mysql, r"C:\temp", r"LOWER(CAST(`path` AS CHAR)) LIKE '%c:\\temp%' ESCAPE '~'"),
            (DatabaseType::Mysql, r"C:\temp\", r"LOWER(CAST(`path` AS CHAR)) LIKE '%c:\\temp\\%' ESCAPE '~'"),
            (DatabaseType::Mysql, r"it\'s", r"LOWER(CAST(`path` AS CHAR)) LIKE '%it\\''s%' ESCAPE '~'"),
            (DatabaseType::Mysql, "a%b_c", "LOWER(CAST(`path` AS CHAR)) LIKE '%a~%b~_c%' ESCAPE '~'"),
            (DatabaseType::Goldendb, r"C:\temp\", r"LOWER(CAST(`path` AS TEXT)) LIKE '%c:\\temp\\%' ESCAPE '~'"),
            (DatabaseType::Spark, r"C:\temp\", r"LOWER(CAST(`path` AS TEXT)) LIKE '%c:\\temp\\%' ESCAPE '~'"),
            (DatabaseType::ClickHouse, r"C:\temp", r"lower(toString(`path`)) LIKE '%c:\\temp%' ESCAPE '~'"),
            (DatabaseType::ClickHouse, r"C:\temp\", r"lower(toString(`path`)) LIKE '%c:\\temp\\%' ESCAPE '~'"),
            (DatabaseType::ClickHouse, r"it\'s", r"lower(toString(`path`)) LIKE '%it\\''s%' ESCAPE '~'"),
            (DatabaseType::Postgres, r"C:\temp", r#"LOWER(CAST("path" AS TEXT)) LIKE '%c:\temp%' ESCAPE '~'"#),
            (DatabaseType::Postgres, r"C:\temp\", r#"LOWER(CAST("path" AS TEXT)) LIKE '%c:\temp\%' ESCAPE '~'"#),
            (DatabaseType::Postgres, r"it\'s", r#"LOWER(CAST("path" AS TEXT)) LIKE '%it\''s%' ESCAPE '~'"#),
        ];
        for (database_type, term, expected) in cases {
            assert_eq!(search_where(database_type, term), expected, "{database_type:?} {term}");
        }
    }

    /// Re-opening a hit must find the row whose key contains a backslash.
    #[test]
    fn result_row_keys_escape_backslashes_for_backslash_escaping_dialects() {
        let cases = [
            (DatabaseType::Mysql, r"C:\temp\new", r"`path` = 'C:\\temp\\new'"),
            (DatabaseType::Mysql, r"C:\temp\", r"`path` = 'C:\\temp\\'"),
            (DatabaseType::Mysql, r"it\'s", r"`path` = 'it\\''s'"),
            (DatabaseType::Goldendb, r"C:\temp\", r"`path` = 'C:\\temp\\'"),
            (DatabaseType::Spark, r"C:\temp\", r"`path` = 'C:\\temp\\'"),
            (DatabaseType::ClickHouse, r"C:\temp\new", r"`path` = 'C:\\temp\\new'"),
            (DatabaseType::ClickHouse, r"C:\temp\", r"`path` = 'C:\\temp\\'"),
            (DatabaseType::Postgres, r"C:\temp\new", r#""path" = 'C:\temp\new'"#),
            (DatabaseType::Postgres, r"C:\temp\", r#""path" = 'C:\temp\'"#),
            (DatabaseType::SqlServer, r"C:\temp\new", r"[path] = N'C:\temp\new'"),
        ];
        for (database_type, key, expected) in cases {
            assert_eq!(reopen_where(database_type, key), expected, "{database_type:?} {key}");
        }
    }

    #[test]
    fn clickhouse_float32_and_bfloat16_search_wrap_predicate_literals() {
        let columns = vec![
            col("code", "Float32", true),
            col("weight", "Nullable(BFloat16)", false),
            col("ratio", "Float64", false),
        ];
        let conditions =
            build_table_search_conditions(Some(DatabaseType::ClickHouse), None, &columns, "0.000001").unwrap();
        assert_eq!(
            conditions.where_clause,
            "`code` = toFloat32(0.000001) OR `weight` = toBFloat16(0.000001) OR `ratio` = 0.000001"
        );

        let reopen = build_search_result_where(SearchResultWhereOptions {
            database_type: Some(DatabaseType::ClickHouse),
            columns,
            result_columns: vec!["code".to_string(), "weight".to_string(), "ratio".to_string()],
            row: vec![Value::String("0.000001".to_string()), Value::String("0.1".to_string()), Value::from(0.5)],
            matched_columns: vec!["code".to_string()],
        });
        assert_eq!(reopen, "`code` = toFloat32(0.000001)");
    }
}
