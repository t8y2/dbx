use crate::models::connection::DatabaseType;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TablePaginationStrategy {
    LimitOffset,
    // `OFFSET m LIMIT n`: the SQL-standard clause order shared by the Trino
    // and PrestoDB engines (see `pagination_strategy`, #16800).
    OffsetLimit,
    FetchFirst,
    Db2FetchFirst,
    SqlServerTop,
    TeradataTop,
    IrisTop,
    InformixFirst,
    FirebirdRows,
    Rownum,
    QuestDbLimit,
    Unbounded,
    AgentMaxRows,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaginationContext {
    TablePreview,
    BoundedRead,
    UserQuery,
}

pub fn is_schema_aware(database_type: DatabaseType) -> bool {
    matches!(
        database_type,
        DatabaseType::Postgres
            | DatabaseType::SqlServer
            | DatabaseType::Oracle
            | DatabaseType::Redshift
            | DatabaseType::Dameng
            | DatabaseType::Gaussdb
            | DatabaseType::Kwdb
            | DatabaseType::Kingbase
            | DatabaseType::Highgo
            | DatabaseType::Uxdb
            | DatabaseType::Gbase8c
            | DatabaseType::Vastbase
            | DatabaseType::Yashandb
            | DatabaseType::Oscar
            | DatabaseType::Databricks
            | DatabaseType::SapHana
            | DatabaseType::Teradata
            | DatabaseType::Vertica
            | DatabaseType::Exasol
            | DatabaseType::OpenGauss
            | DatabaseType::OceanbaseOracle
            | DatabaseType::Gbase
            | DatabaseType::Gbase8s
            | DatabaseType::Databend
            | DatabaseType::Jdbc
            | DatabaseType::H2
            | DatabaseType::Snowflake
            | DatabaseType::Trino
            | DatabaseType::PrestoSql
            | DatabaseType::Hive
            | DatabaseType::Kyuubi
            | DatabaseType::Impala
            | DatabaseType::Argo
            | DatabaseType::Transwarp
            | DatabaseType::Spark
            | DatabaseType::Db2
            | DatabaseType::Informix
            | DatabaseType::Tdengine
            | DatabaseType::Cnosdb
            | DatabaseType::Xugu
            | DatabaseType::Sqlite
            | DatabaseType::DuckDb
            | DatabaseType::Iris
            // Spanner supports named schemas; the PostgreSQL dialect defaults to `public`.
            // GoogleSQL's default schema is the empty string, which the blank-schema filters
            // in `qualified_table_name` / `table_data_qualified_table_name` drop along with
            // the dot separator (`` `s`.`t` `` with an empty `s` is a Spanner syntax error).
            | DatabaseType::Spanner
    )
}

pub fn uses_fetch_first(database_type: DatabaseType) -> bool {
    matches!(database_type, DatabaseType::Oracle | DatabaseType::Dameng | DatabaseType::Db2)
}

pub fn uses_oracle_row_id(database_type: Option<DatabaseType>) -> bool {
    matches!(database_type, Some(DatabaseType::Oracle | DatabaseType::OceanbaseOracle))
}

/// Xugu exposes an unqualified ROWID pseudo-column for base, partitioned and
/// temporary tables. It is intentionally separate from Oracle's ROWIDTOCHAR
/// representation because qualified ROWID and ROWIDTOCHAR are not supported
/// by Xugu.
pub fn uses_xugu_row_id(database_type: Option<DatabaseType>) -> bool {
    database_type == Some(DatabaseType::Xugu)
}

/// PostgreSQL exposes `ctid` on ordinary tables. Pair it with `tableoid` to
/// distinguish inherited relations and `xmin` to reject a recycled tuple location.
pub fn uses_postgres_ctid(database_type: Option<DatabaseType>) -> bool {
    database_type == Some(DatabaseType::Postgres)
}

pub fn uses_synthetic_row_id(database_type: Option<DatabaseType>) -> bool {
    uses_oracle_row_id(database_type) || uses_xugu_row_id(database_type) || uses_postgres_ctid(database_type)
}

/// Oracle 系方言和 SAP HANA 不支持 `INSERT ... VALUES (...), (...)` 多行语法，
/// 复制为 INSERT 与导出 INSERT 都需按行生成单条语句。
pub fn uses_single_row_insert_statements(database_type: DatabaseType) -> bool {
    matches!(database_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::SapHana)
}

pub fn pagination_strategy(database_type: Option<DatabaseType>, context: PaginationContext) -> TablePaginationStrategy {
    match database_type {
        Some(DatabaseType::Jdbc) => TablePaginationStrategy::AgentMaxRows,
        // Teradata has no `LIMIT` clause — appending one is a syntax error
        // ("expected something between ... and the 'LIMIT' keyword", #14604) —
        // and it has no `OFFSET` either, so a page cannot be expressed in SQL.
        // User queries therefore take the same route as generic JDBC: the
        // statement runs unmodified, the agent caps it with
        // `Statement.setMaxRows()`, and later pages consume the result session
        // up to the requested offset (#8993).
        //
        // Table previews and bounded reads keep `LIMIT` for now: rewriting them
        // needs a `ROW_NUMBER() ... QUALIFY` strategy, and dropping the bound
        // there would either re-return the same rows on page 2 or scan the whole
        // table, so that is a separate change rather than part of this fix.
        Some(DatabaseType::Teradata) if matches!(context, PaginationContext::UserQuery) => {
            TablePaginationStrategy::AgentMaxRows
        }
        Some(DatabaseType::Cassandra)
            if matches!(context, PaginationContext::TablePreview | PaginationContext::UserQuery) =>
        {
            TablePaginationStrategy::AgentMaxRows
        }
        // Oracle's row-limiting clause (`FETCH FIRST`/`OFFSET ... FETCH`) was
        // introduced in 12c. ROWNUM remains compatible with the supported 11g
        // baseline while still providing a bounded read and user query pagination (#12789).
        Some(DatabaseType::Oracle) => TablePaginationStrategy::Rownum,
        // OSCAR (神通) rejects a statement that mixes its ROWNUM pseudo-column
        // with a LIMIT. The JDBC agent caps every table-data statement with
        // `Statement.setMaxRows()`, which the OSCAR driver forwards as a row
        // limit, so a ROWNUM-wrapped later page (its inner bound is
        // `offset + limit`, above the driver cap) collides. OSCAR supports
        // `LIMIT n OFFSET m` directly, so table previews use that single
        // pagination form instead of ROWNUM. Bounded reads (export, compare,
        // transfer) do not set the driver cap, so they keep ROWNUM.
        Some(DatabaseType::Oscar) if matches!(context, PaginationContext::TablePreview) => {
            TablePaginationStrategy::LimitOffset
        }
        Some(DatabaseType::Oscar) if matches!(context, PaginationContext::BoundedRead) => {
            TablePaginationStrategy::Rownum
        }
        Some(DatabaseType::Oscar) => TablePaginationStrategy::Unbounded,
        Some(DatabaseType::Dameng) => TablePaginationStrategy::Rownum,
        Some(DatabaseType::Db2) => TablePaginationStrategy::Db2FetchFirst,
        Some(DatabaseType::SqlServer) => TablePaginationStrategy::SqlServerTop,
        Some(DatabaseType::Iris) => TablePaginationStrategy::IrisTop,
        // Teradata's ANSI dialect has no LIMIT: it takes either `TOP n` or
        // `SAMPLE n` (quality-dependent). TOP with an ORDER BY keeps a stable
        // prefix, matching the previous SQL Server behaviour.
        Some(DatabaseType::Teradata) => TablePaginationStrategy::TeradataTop,
        Some(DatabaseType::Informix | DatabaseType::Gbase8s) => TablePaginationStrategy::InformixFirst,
        Some(DatabaseType::Firebird) => TablePaginationStrategy::FirebirdRows,
        Some(DatabaseType::OceanbaseOracle) => TablePaginationStrategy::Rownum,
        Some(DatabaseType::Questdb) => TablePaginationStrategy::QuestDbLimit,
        // Trino and PrestoDB share the standard clause order: `OFFSET` comes
        // before the row limit, so `LIMIT n OFFSET m` is a syntax error and
        // every table data page after the first failed (#15231). `FETCH FIRST`
        // is not a safe replacement for the whole family: PrestoDB only
        // learned it in 0.280, and older PrestoDB parses `FETCH` as a table
        // alias, so even page 1 failed ("mismatched input 'FIRST'", #16800).
        // `OFFSET m LIMIT n` is accepted by both engines on every release.
        // User queries keep their current path: the statement is sent
        // unchanged and later pages come from the result session.
        Some(DatabaseType::Trino | DatabaseType::PrestoSql)
            if matches!(context, PaginationContext::TablePreview | PaginationContext::BoundedRead) =>
        {
            TablePaginationStrategy::OffsetLimit
        }
        // H2 2.x rejects `LIMIT` in its Oracle, MSSQLServer, Derby and STRICT
        // compatibility modes, while every mode takes `FETCH FIRST` (#17706).
        // User queries keep the standard path, which handles their own `LIMIT`
        // and renders the page with `row_limit_clause`.
        Some(DatabaseType::H2)
            if matches!(context, PaginationContext::TablePreview | PaginationContext::BoundedRead) =>
        {
            TablePaginationStrategy::FetchFirst
        }
        _ => TablePaginationStrategy::LimitOffset,
    }
}

pub fn table_pagination_strategy(database_type: Option<DatabaseType>) -> TablePaginationStrategy {
    pagination_strategy(database_type, PaginationContext::TablePreview)
}

pub(super) fn is_simple_informix_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '$')
}

/// Row limit suffix for statements that otherwise share the `LIMIT` shape.
/// H2 needs the standard spelling, see [`pagination_strategy`] (#17706).
pub fn row_limit_clause(database_type: Option<DatabaseType>, limit: usize, offset: Option<u64>) -> String {
    if database_type == Some(DatabaseType::H2) {
        let offset = offset.filter(|offset| *offset > 0).map(|offset| format!("OFFSET {offset} ROWS "));
        return format!("{}FETCH FIRST {limit} ROWS ONLY", offset.unwrap_or_default());
    }
    let offset = offset.map(|offset| format!(" OFFSET {offset}"));
    format!("LIMIT {limit}{}", offset.unwrap_or_default())
}

/// SQL Server 2000 only accepts an unparenthesized integer in SELECT TOP.
/// Keep expression-valued TOP and DML outside this SELECT-only helper.
pub fn sqlserver_select_top_clause(limit: usize) -> String {
    format!("TOP {limit}")
}

pub fn firebird_rows_clause(limit: usize, offset: usize) -> String {
    if offset > 0 {
        let start = offset + 1;
        let end = offset + limit;
        format!("ROWS {start} TO {end}")
    } else {
        format!("ROWS {limit}")
    }
}
