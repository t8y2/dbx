use serde::{Deserialize, Serialize};

use crate::models::connection::DatabaseType;
use crate::sql_dialect::{
    is_schema_aware, profile_for, qualified_table_name, quote_table_data_identifier, quote_table_identifier,
    uses_connection_identifier_quote, DdlDialectProfile,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DatabaseObjectType {
    Table,
    View,
    MaterializedView,
    Procedure,
    Function,
    Event,
    Trigger,
    Sequence,
    Package,
    PackageBody,
    Type,
    TypeBody,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TableChildObjectType {
    Column,
    Index,
    ForeignKey,
    Trigger,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameObjectSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    pub object_type: DatabaseObjectType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub old_name: String,
    pub new_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDatabaseSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<DatabaseCreationTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub charset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DatabaseCreationTarget {
    Database,
    Schema,
    Catalog,
    Namespace,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg(feature = "duckdb-sidecar")]
pub struct DuckDbAttachDatabaseSqlOptions {
    pub path: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqliteAttachDatabaseSqlOptions {
    pub path: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DropObjectSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    pub object_type: DatabaseObjectType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OracleTypeGrantSqlOptions {
    pub database_type: DatabaseType,
    pub owner: String,
    pub type_name: String,
    pub grantee: String,
    pub privilege: String,
    #[serde(default)]
    pub grantable: bool,
}

pub fn build_oracle_type_grant_sql(options: OracleTypeGrantSqlOptions) -> Result<String, String> {
    if !matches!(options.database_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng) {
        return Err("TYPE EXECUTE grants are supported only for Oracle-family databases.".to_string());
    }
    if options.owner.trim().is_empty() || options.type_name.trim().is_empty() || options.grantee.trim().is_empty() {
        return Err("TYPE owner, name, and grantee are required.".to_string());
    }
    let privilege = options.privilege.to_ascii_uppercase();
    if !matches!(privilege.as_str(), "EXECUTE" | "DEBUG" | "UNDER")
        || (options.database_type == DatabaseType::Dameng && privilege != "EXECUTE")
    {
        return Err("Unsupported direct TYPE privilege for this database.".into());
    }
    let object = format!(
        "{}.{}",
        quote_table_identifier(Some(options.database_type), &options.owner),
        quote_table_identifier(Some(options.database_type), &options.type_name),
    );
    let grantee = if options.grantee == "PUBLIC" {
        "PUBLIC".into()
    } else {
        quote_table_identifier(Some(options.database_type), &options.grantee)
    };
    let option = if options.grantable { " WITH GRANT OPTION" } else { "" };
    Ok(format!("GRANT {privilege} ON {object} TO {grantee}{option};"))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableAdminSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub table_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cascade: Option<bool>,
    /// Quote character reported by the connected server, for types whose quote is not a property of
    /// the database type alone. See [`qualified_name_with_quote`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
    /// Whether the target relation is a foreign table (PostgreSQL `relkind = 'f'`).
    ///
    /// PostgreSQL requires `DROP FOREIGN TABLE` for those; `DROP TABLE` fails with
    /// `"<name>" is not a table`. Callers set this from the relation's reported
    /// table type, so only dialects that actually report foreign tables take the
    /// foreign branch.
    #[serde(default)]
    pub foreign_table: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VacuumTableSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub table_name: String,
    #[serde(default)]
    pub full: bool,
    #[serde(default)]
    pub analyze: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MysqlAutoIncrementSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub table_name: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DropTableChildObjectSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    pub object_type: TableChildObjectType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub table_name: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseNameSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
    /// Ask the server to drop the database even while other sessions still reference it.
    ///
    /// SQL Server refuses `DROP DATABASE` with `Msg 3702` as long as any other session sits in
    /// the database, so the generated script evicts them first. Only SQL Server implements the
    /// switch today; for every other dialect the flag is ignored and the plain statement is
    /// returned.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub close_existing_connections: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaNameSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabasePropertyEditSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_profile: Option<String>,
    pub target: DatabasePropertyTarget,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub charset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DatabasePropertyTarget {
    Database,
    Schema,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateTableStructureSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub source_name: String,
    pub target_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_comment: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub column_comments: Vec<DuplicateTableColumnComment>,
    /// Source primary-key columns to recreate on the clone. SQL Server's
    /// `SELECT ... INTO` copies columns but drops constraints, so the clone
    /// needs an explicit `ALTER TABLE ... ADD CONSTRAINT ... PRIMARY KEY`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub primary_key_columns: Vec<String>,
    /// Pre-computed primary-key constraint name for the clone. Callers derive
    /// it from the source index names so the generated `PK_{target}` respects
    /// SQL Server's 128-character identifier limit and avoids a name that
    /// already exists on the source table.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_key_constraint_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateTableColumnComment {
    pub name: String,
    pub comment: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyTableDataSqlOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub source_name: String,
    pub target_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub columns: Option<Vec<String>>,
    #[serde(default)]
    pub postgres_overriding_system_value: bool,
    #[serde(default)]
    pub sqlserver_identity_insert: bool,
    #[serde(default)]
    pub dameng_identity_insert: bool,
    #[serde(default)]
    pub normalize_new_target_name: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
}

const MYSQL_COMPATIBLE_PROFILES: &[&str] = &["mysql", "mariadb", "tidb", "oceanbase", "custom_mysql"];
const CREATE_DATABASE_CHARSET_UNSUPPORTED_PROFILES: &[&str] = &["doris", "selectdb", "starrocks"];
const MYSQL_AUTO_INCREMENT_PROFILES: &[&str] =
    &["mysql", "mariadb", "tidb", "oceanbase", "tdsql", "polardb", "greatsql", "custom_mysql", "dolt", "goldendb"];

pub fn supports_create_database_charset(database_type: Option<DatabaseType>, driver_profile: Option<&str>) -> bool {
    let normalized_profile = driver_profile.map(str::to_ascii_lowercase);
    if normalized_profile
        .as_deref()
        .is_some_and(|profile| CREATE_DATABASE_CHARSET_UNSUPPORTED_PROFILES.contains(&profile))
    {
        return false;
    }
    matches!(database_type, Some(DatabaseType::Mysql | DatabaseType::Goldendb))
        || normalized_profile.as_deref().is_some_and(|profile| MYSQL_COMPATIBLE_PROFILES.contains(&profile))
}

pub fn supports_mysql_auto_increment(database_type: Option<DatabaseType>, driver_profile: Option<&str>) -> bool {
    if database_type == Some(DatabaseType::Goldendb) {
        return true;
    }
    if database_type != Some(DatabaseType::Mysql) {
        return false;
    }
    let profile = driver_profile.map(str::trim).unwrap_or_default();
    profile.is_empty() || MYSQL_AUTO_INCREMENT_PROFILES.iter().any(|candidate| profile.eq_ignore_ascii_case(candidate))
}

pub fn build_create_database_sql(options: CreateDatabaseSqlOptions) -> Result<String, String> {
    match options.target.unwrap_or(DatabaseCreationTarget::Database) {
        DatabaseCreationTarget::Database => build_create_database_statement(&options),
        // Schema creation is exposed through the same frontend dialog contract when the tree target is a database node.
        DatabaseCreationTarget::Schema => build_create_schema_sql(SchemaNameSqlOptions {
            database_type: options.database_type,
            name: options.name,
            identifier_quote: options.identifier_quote,
        }),
        DatabaseCreationTarget::Catalog => Err("Creating catalogs is not supported yet.".to_string()),
        DatabaseCreationTarget::Namespace => Err("Creating namespaces is not supported yet.".to_string()),
    }
}

fn build_create_database_statement(options: &CreateDatabaseSqlOptions) -> Result<String, String> {
    if !supports_create_database_target(options.database_type, options.driver_profile.as_deref()) {
        return Err(format!("Creating databases is not supported for {}.", database_label(options.database_type)));
    }
    if options.database_type == Some(DatabaseType::Transwarp) {
        return Ok(format!(
            "CREATE DATABASE IF NOT EXISTS {};",
            quote_table_identifier(options.database_type, &options.name)
        ));
    }
    if is_informix_family(options.database_type) {
        // Informix / GBase 8s accept only a bare `CREATE DATABASE <name>`. The new database
        // inherits the instance default locale, and the MySQL `CHARACTER SET`/`COLLATE`
        // clauses are invalid syntax here. Database names are ordinary identifiers, so quote
        // them with the Informix rule (unquoted for simple identifiers) rather than the
        // default double-quote path that other types would otherwise take.
        let name = quote_table_identifier(Some(DatabaseType::Informix), &options.name);
        let locale = clean_sql_option(options.charset.as_deref());
        if locale.is_empty() {
            return Ok(format!("CREATE DATABASE {name};"));
        }
        // Informix has no charset clause in `CREATE DATABASE`; the new database inherits the
        // creating session's DB_LOCALE. Carry the chosen locale as a directive the GBase 8s agent
        // honors by running the statement on a sysmaster session pinned to that DB_LOCALE.
        return Ok(format!("-- DBX_DB_LOCALE={locale}\nCREATE DATABASE {name};"));
    }
    let name =
        quote_rename_identifier_with_quote(options.database_type, &options.name, options.identifier_quote.as_deref());
    if options.database_type == Some(DatabaseType::Postgres) {
        let encoding = options.charset.as_deref().unwrap_or_default().trim();
        // Older clients sent the MySQL default even for a PostgreSQL dialog without a picker.
        if encoding.is_empty() || encoding.eq_ignore_ascii_case("utf8mb4") {
            return Ok(format!("CREATE DATABASE {name};"));
        }
        if !encoding.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_') {
            return Err("Invalid PostgreSQL database encoding.".to_string());
        }
        return Ok(format!("CREATE DATABASE {name} TEMPLATE template0 ENCODING {};", quote_sql_string(encoding)));
    }
    let charset = clean_sql_option(options.charset.as_deref());
    let collation = clean_sql_option(options.collation.as_deref());
    if !supports_create_database_charset(options.database_type, options.driver_profile.as_deref()) || charset.is_empty()
    {
        return Ok(format!("CREATE DATABASE {name};"));
    }
    let collate_clause = if collation.is_empty() { String::new() } else { format!(" COLLATE {collation}") };
    Ok(format!("CREATE DATABASE {name} CHARACTER SET {charset}{collate_clause};"))
}

/// Whether the connection belongs to the Informix family: standalone Informix, or GBase 8s.
/// Informix-family servers accept `CREATE DATABASE` but have no `CREATE SCHEMA <name>`
/// statement (a "schema" is the table owner), so the create targets differ from the MySQL-based
/// GBase 8a (`DatabaseType::Gbase`).
fn is_informix_family(database_type: Option<DatabaseType>) -> bool {
    matches!(database_type, Some(DatabaseType::Informix | DatabaseType::Gbase8s))
}

pub fn supports_create_database_target(database_type: Option<DatabaseType>, _driver_profile: Option<&str>) -> bool {
    // Informix / GBase 8s create namespaces with `CREATE DATABASE`, so they are valid targets
    // even though they are absent from the explicit list below.
    if is_informix_family(database_type) {
        return true;
    }
    matches!(
        database_type,
        Some(
            DatabaseType::Mysql
                | DatabaseType::Doris
                | DatabaseType::StarRocks
                | DatabaseType::Goldendb
                | DatabaseType::ClickHouse
                | DatabaseType::SqlServer
                | DatabaseType::InfluxDb
                | DatabaseType::Databend
                | DatabaseType::Snowflake
                | DatabaseType::Tdengine
                | DatabaseType::Cnosdb
                | DatabaseType::Postgres
                | DatabaseType::Redshift
                | DatabaseType::Gaussdb
                | DatabaseType::Kwdb
                | DatabaseType::OpenGauss
                | DatabaseType::Vastbase
                | DatabaseType::Highgo
                | DatabaseType::Kingbase
                | DatabaseType::Yashandb
                | DatabaseType::Transwarp
                | DatabaseType::Spark
        )
    )
}

pub fn supports_create_schema_target(database_type: Option<DatabaseType>) -> bool {
    matches!(
        database_type,
        Some(
            DatabaseType::Postgres
                | DatabaseType::Redshift
                | DatabaseType::SqlServer
                | DatabaseType::Db2
                | DatabaseType::Gaussdb
                | DatabaseType::Kwdb
                | DatabaseType::Kingbase
                | DatabaseType::Highgo
                | DatabaseType::Uxdb
                | DatabaseType::Vastbase
                | DatabaseType::Yashandb
                | DatabaseType::Dameng
                | DatabaseType::Databricks
                | DatabaseType::SapHana
                | DatabaseType::Teradata
                | DatabaseType::Vertica
                | DatabaseType::Exasol
                | DatabaseType::OpenGauss
                | DatabaseType::Gbase
                | DatabaseType::Trino
                | DatabaseType::PrestoSql
                | DatabaseType::H2
                | DatabaseType::Xugu
                | DatabaseType::Oscar
                | DatabaseType::Iris
                | DatabaseType::Snowflake
        )
    )
}

pub fn supports_database_property_charset(database_type: Option<DatabaseType>, driver_profile: Option<&str>) -> bool {
    supports_create_database_charset(database_type, driver_profile)
        && matches!(database_type, Some(DatabaseType::Mysql | DatabaseType::Goldendb))
}

pub fn supports_database_property_comment(database_type: Option<DatabaseType>) -> bool {
    matches!(
        database_type,
        Some(
            DatabaseType::Postgres
                | DatabaseType::Gaussdb
                | DatabaseType::Kwdb
                | DatabaseType::Kingbase
                | DatabaseType::Highgo
                | DatabaseType::Uxdb
                | DatabaseType::Vastbase
                | DatabaseType::OpenGauss
                | DatabaseType::Yashandb
        )
    )
}

#[cfg(feature = "duckdb-sidecar")]
pub fn build_duckdb_attach_database_sql(options: DuckDbAttachDatabaseSqlOptions) -> String {
    format!(
        "ATTACH {} AS {};",
        quote_sql_string(&options.path),
        quote_table_identifier(Some(DatabaseType::DuckDb), &options.name)
    )
}

pub fn build_sqlite_attach_database_sql(options: SqliteAttachDatabaseSqlOptions) -> String {
    format!(
        "ATTACH DATABASE {} AS {};",
        quote_sql_string(&options.path),
        quote_table_identifier(Some(DatabaseType::Sqlite), &options.name)
    )
}

pub fn build_create_user_sql(username: &str, password: &str, tablespace: &str) -> String {
    format!(
        "CREATE USER {} IDENTIFIED BY {} DEFAULT TABLESPACE {};",
        quote_table_identifier(Some(DatabaseType::Dameng), username),
        quote_sql_string(password),
        quote_table_identifier(Some(DatabaseType::Dameng), tablespace)
    )
}

pub fn build_drop_object_sql(options: DropObjectSqlOptions) -> String {
    // Db2 的特定名称是独立的例程标识符，不能拼入参数类型列表。
    if options.database_type == Some(DatabaseType::Db2) && options.object_type == DatabaseObjectType::Function {
        if let Some(specific) = options.signature.as_deref().and_then(|s| s.strip_prefix("SPECIFIC:")) {
            let name = qualified_name_with_quote(
                options.database_type,
                options.schema.as_deref(),
                specific,
                options.identifier_quote.as_deref(),
            );
            return format!("DROP SPECIFIC FUNCTION {name};");
        }
    }
    let signature =
        if matches!(options.database_type, Some(DatabaseType::Postgres | DatabaseType::Kingbase | DatabaseType::Db2))
            && matches!(options.object_type, DatabaseObjectType::Function | DatabaseObjectType::Procedure)
        {
            options.signature.as_deref().map(|value| format!("({value})")).unwrap_or_default()
        } else {
            String::new()
        };
    let restrict = if options.database_type == Some(DatabaseType::Dameng)
        && matches!(options.object_type, DatabaseObjectType::Type | DatabaseObjectType::TypeBody)
    {
        " RESTRICT"
    } else {
        ""
    };
    format!(
        "DROP {} {}{}{};",
        object_type_keyword(options.object_type),
        qualified_name_with_quote(
            options.database_type,
            options.schema.as_deref(),
            &options.name,
            options.identifier_quote.as_deref(),
        ),
        signature,
        restrict
    )
}

pub fn build_drop_table_sql(options: TableAdminSqlOptions) -> String {
    let table = qualified_name_with_quote(
        options.database_type,
        options.schema.as_deref(),
        &options.table_name,
        options.identifier_quote.as_deref(),
    );
    // IoTDB is the one engine whose drop target is a derived path pattern rather than the
    // qualified name, so it cannot be expressed as a profile template.
    if matches!(options.database_type, Some(DatabaseType::Iotdb)) {
        return format!("DELETE TIMESERIES {};", iotdb_timeseries_pattern(&table));
    }
    let cascade = if options.cascade.unwrap_or(false) && supports_drop_table_cascade(options.database_type) {
        " CASCADE"
    } else {
        ""
    };
    // PostgreSQL rejects `DROP TABLE` on a foreign table ("is not a table", #14717),
    // so the statement keyword follows the relation kind. `foreign_table` is only
    // ever set from a reported `FOREIGN TABLE`, which PostgreSQL-family drivers are
    // the only ones to produce.
    if options.foreign_table {
        return format!("DROP FOREIGN TABLE {table}{cascade};");
    }
    // Unknown database type: fall back to the ANSI shape rather than guessing a profile.
    let Some(database_type) = options.database_type else {
        return format!("DROP TABLE {table}{cascade};");
    };
    DdlDialectProfile::render_template(
        profile_for(database_type).drop_table_template,
        &[("table", &table), ("cascade", cascade)],
    )
}

fn supports_drop_table_cascade(database_type: Option<DatabaseType>) -> bool {
    database_type.is_some_and(|database_type| profile_for(database_type).drop_table_supports_cascade)
}

pub fn build_drop_table_child_object_sql(options: DropTableChildObjectSqlOptions) -> Result<String, String> {
    let database_type = options.database_type;
    let table = qualified_name_with_quote(
        database_type,
        options.schema.as_deref(),
        &options.table_name,
        options.identifier_quote.as_deref(),
    );
    let name = quote_rename_identifier_with_quote(database_type, &options.name, options.identifier_quote.as_deref());
    match options.object_type {
        TableChildObjectType::Column => Ok(format!("ALTER TABLE {table} DROP COLUMN {name};")),
        TableChildObjectType::Index => {
            if matches!(database_type, Some(DatabaseType::ClickHouse | DatabaseType::Redshift)) {
                return Err(format!("Dropping indexes is not supported for {}.", database_label(database_type)));
            }
            if database_type == Some(DatabaseType::Doris) && options.name.trim().eq_ignore_ascii_case("unique key") {
                return Err(
                    "The Doris key index is part of the table's UNIQUE KEY and cannot be dropped from this editor."
                        .to_string(),
                );
            }
            if matches!(
                database_type,
                Some(DatabaseType::Mysql | DatabaseType::Doris | DatabaseType::Goldendb | DatabaseType::SqlServer)
            ) {
                return Ok(format!("DROP INDEX {name} ON {table};"));
            }
            if matches!(
                database_type,
                Some(
                    DatabaseType::Postgres
                        | DatabaseType::Gaussdb
                        | DatabaseType::Kwdb
                        | DatabaseType::OpenGauss
                        | DatabaseType::Questdb
                        | DatabaseType::Highgo
                        | DatabaseType::Uxdb
                        | DatabaseType::Vastbase
                        | DatabaseType::Kingbase
                        | DatabaseType::Oracle
                        | DatabaseType::Dameng
                        | DatabaseType::OceanbaseOracle
                        | DatabaseType::Iris
                        | DatabaseType::Sqlite
                )
            ) && options.schema.as_deref().is_some_and(|schema| !schema.is_empty())
            {
                let schema = quote_rename_identifier_with_quote(
                    database_type,
                    options.schema.as_deref().unwrap(),
                    options.identifier_quote.as_deref(),
                );
                return Ok(format!("DROP INDEX {schema}.{name};"));
            }
            Ok(format!("DROP INDEX {name};"))
        }
        TableChildObjectType::ForeignKey => {
            if matches!(database_type, Some(DatabaseType::Mysql | DatabaseType::Goldendb)) {
                Ok(format!("ALTER TABLE {table} DROP FOREIGN KEY {name};"))
            } else {
                Ok(format!("ALTER TABLE {table} DROP CONSTRAINT {name};"))
            }
        }
        TableChildObjectType::Trigger => {
            if matches!(
                database_type,
                Some(
                    DatabaseType::Postgres
                        | DatabaseType::Gaussdb
                        | DatabaseType::Kwdb
                        | DatabaseType::OpenGauss
                        | DatabaseType::Questdb
                        | DatabaseType::Highgo
                        | DatabaseType::Uxdb
                        | DatabaseType::Vastbase
                        | DatabaseType::Kingbase
                )
            ) {
                Ok(format!("DROP TRIGGER {name} ON {table};"))
            } else if matches!(database_type, Some(DatabaseType::SqlServer)) {
                Ok(format!("DROP TRIGGER {name};"))
            } else if database_type.is_some_and(is_schema_aware)
                && options.schema.as_deref().is_some_and(|schema| !schema.is_empty())
                && !matches!(database_type, Some(DatabaseType::Mysql | DatabaseType::Goldendb))
            {
                let schema = quote_rename_identifier_with_quote(
                    database_type,
                    options.schema.as_deref().unwrap(),
                    options.identifier_quote.as_deref(),
                );
                Ok(format!("DROP TRIGGER {schema}.{name};"))
            } else {
                Ok(format!("DROP TRIGGER {name};"))
            }
        }
    }
}

pub fn build_empty_table_sql(options: TableAdminSqlOptions) -> String {
    let table = qualified_name_with_quote(
        options.database_type,
        options.schema.as_deref(),
        &options.table_name,
        options.identifier_quote.as_deref(),
    );
    match options.database_type {
        Some(DatabaseType::ClickHouse) => format!("ALTER TABLE {table} DELETE WHERE 1 = 1;"),
        // BigQuery and Spanner both reject an unqualified `DELETE FROM t`; DML requires a
        // WHERE clause.
        Some(DatabaseType::Bigquery | DatabaseType::Spanner) => format!("DELETE FROM {table} WHERE TRUE;"),
        Some(
            DatabaseType::Cassandra
                | DatabaseType::Hive
                | DatabaseType::Kyuubi
                | DatabaseType::Argo
                | DatabaseType::Kylin
                | DatabaseType::Questdb
                // StarRocks and Doris reject a WHERE-less DELETE (StarRocks analyzer:
                // "Where clause is not set"), and both officially support TRUNCATE TABLE
                // as the way to clear a whole table.
                | DatabaseType::Doris
                | DatabaseType::StarRocks,
        ) => {
            format!("TRUNCATE TABLE {table};")
        }
        Some(DatabaseType::Iotdb) => format!("DELETE FROM {};", iotdb_timeseries_pattern(&table)),
        _ => format!("DELETE FROM {table};"),
    }
}

pub fn build_truncate_table_sql(options: TableAdminSqlOptions) -> String {
    let table = qualified_name_with_quote(
        options.database_type,
        options.schema.as_deref(),
        &options.table_name,
        options.identifier_quote.as_deref(),
    );
    if matches!(options.database_type, Some(DatabaseType::Iotdb)) {
        format!("DELETE FROM {};", iotdb_timeseries_pattern(&table))
    } else if matches!(options.database_type, Some(DatabaseType::Spanner)) {
        // Spanner has no TRUNCATE statement (it reports `Unknown statement`), and its DML
        // requires a WHERE clause. Unlike BigQuery it cannot use the TRUNCATE fallback.
        format!("DELETE FROM {table} WHERE TRUE;")
    } else if matches!(options.database_type, Some(DatabaseType::Sqlite | DatabaseType::DuckDb)) {
        format!("DELETE FROM {table};")
    } else if options.database_type == Some(DatabaseType::Db2) {
        // Db2 requires IMMEDIATE for row-organized tables (the default); the bare form is a
        // syntax error (SQLSTATE 42601 / SQLCODE=-104). Column-organized tables make it
        // optional, and Db2 accepts it there too. Db2 has no TRUNCATE CASCADE variant.
        format!("TRUNCATE TABLE {table} IMMEDIATE;")
    } else {
        // TRUNCATE CASCADE is PostgreSQL-family syntax; other dialects keep their existing default.
        let cascade = if options.cascade.unwrap_or(false) && supports_truncate_table_cascade(options.database_type) {
            " CASCADE"
        } else {
            ""
        };
        format!("TRUNCATE TABLE {table}{cascade};")
    }
}

pub fn build_vacuum_table_sql(options: VacuumTableSqlOptions) -> Result<String, String> {
    if !supports_vacuum_table(options.database_type) {
        return Err(format!("VACUUM is not supported for {}.", database_label(options.database_type)));
    }
    let table = qualified_name_with_quote(
        options.database_type,
        options.schema.as_deref(),
        &options.table_name,
        options.identifier_quote.as_deref(),
    );
    let full = if options.full { " FULL" } else { "" };
    let analyze = if options.analyze { " ANALYZE" } else { "" };
    Ok(format!("VACUUM{full}{analyze} {table};"))
}

fn supports_vacuum_table(database_type: Option<DatabaseType>) -> bool {
    matches!(
        database_type,
        Some(
            DatabaseType::Postgres
                | DatabaseType::Gaussdb
                | DatabaseType::Kwdb
                | DatabaseType::Kingbase
                | DatabaseType::Highgo
                | DatabaseType::Uxdb
                | DatabaseType::Vastbase
                | DatabaseType::Gbase8c
                | DatabaseType::OpenGauss
        )
    )
}

pub(crate) fn validate_mysql_auto_increment_options(options: &MysqlAutoIncrementSqlOptions) -> Result<(), String> {
    if !supports_mysql_auto_increment(options.database_type, options.driver_profile.as_deref()) {
        return Err("Setting AUTO_INCREMENT is supported only for compatible MySQL-family connections.".to_string());
    }

    let value = options.value.as_str();
    if value.is_empty()
        || !value.bytes().all(|byte| byte.is_ascii_digit())
        || value.starts_with('0')
        || value.parse::<u64>().is_err()
    {
        return Err("AUTO_INCREMENT must be a decimal integer from 1 to 18446744073709551615.".to_string());
    }

    Ok(())
}

pub fn build_mysql_auto_increment_sql(options: MysqlAutoIncrementSqlOptions) -> Result<String, String> {
    validate_mysql_auto_increment_options(&options)?;
    let value = &options.value;

    let table = if options.schema.as_deref().is_some_and(|schema| !schema.is_empty()) {
        format!(
            "{}.{}",
            quote_rename_identifier(options.database_type, options.schema.as_deref().unwrap()),
            quote_rename_identifier(options.database_type, &options.table_name)
        )
    } else {
        quote_rename_identifier(options.database_type, &options.table_name)
    };
    Ok(format!("ALTER TABLE {table} AUTO_INCREMENT = {value};"))
}

fn supports_truncate_table_cascade(database_type: Option<DatabaseType>) -> bool {
    matches!(
        database_type,
        Some(
            DatabaseType::Postgres
                | DatabaseType::Gaussdb
                | DatabaseType::Kwdb
                | DatabaseType::Kingbase
                | DatabaseType::Highgo
                | DatabaseType::Uxdb
                | DatabaseType::Vastbase
                | DatabaseType::Gbase8c
                | DatabaseType::OpenGauss
        )
    )
}

pub fn build_drop_database_sql(options: DatabaseNameSqlOptions) -> String {
    let name =
        quote_rename_identifier_with_quote(options.database_type, &options.name, options.identifier_quote.as_deref());
    if options.database_type == Some(DatabaseType::Transwarp) {
        return format!("DROP DATABASE IF EXISTS {name};");
    }
    if options.close_existing_connections && options.database_type == Some(DatabaseType::SqlServer) {
        return build_sqlserver_drop_database_sql(&name);
    }
    format!("DROP DATABASE {name};")
}

/// SQL Server only drops a database that no session references; a single leftover connection
/// fails the drop with `Msg 3702: Cannot drop database "…" because it is currently in use.`
///
/// Taking the database single-user with `ROLLBACK IMMEDIATE` evicts every other session (and
/// rolls back their open transactions) so the following `DROP DATABASE` runs against an idle
/// database. `USE [master]` keeps the calling session out of the way too: a session whose own
/// context is the target database counts as "in use" just like any other.
fn build_sqlserver_drop_database_sql(quoted_name: &str) -> String {
    [
        "USE [master];".to_string(),
        format!("ALTER DATABASE {quoted_name} SET SINGLE_USER WITH ROLLBACK IMMEDIATE;"),
        format!("DROP DATABASE {quoted_name};"),
    ]
    .join("\n")
}

pub fn build_update_database_properties_sql(options: DatabasePropertyEditSqlOptions) -> Result<String, String> {
    match options.target {
        DatabasePropertyTarget::Database => {
            if options.comment.is_some() {
                return build_database_comment_sql(
                    options.database_type,
                    &options.name,
                    options.comment.as_deref(),
                    options.identifier_quote.as_deref(),
                );
            }
            build_database_charset_sql(&options)
        }
        DatabasePropertyTarget::Schema => build_schema_comment_sql(
            options.database_type,
            &options.name,
            options.comment.as_deref(),
            options.identifier_quote.as_deref(),
        ),
    }
}

fn build_database_charset_sql(options: &DatabasePropertyEditSqlOptions) -> Result<String, String> {
    if !supports_database_property_charset(options.database_type, options.driver_profile.as_deref()) {
        return Err(format!(
            "Editing database charset/collation is not supported for {}.",
            database_label(options.database_type)
        ));
    }
    let charset = clean_sql_option(options.charset.as_deref());
    let collation = clean_sql_option(options.collation.as_deref());
    if charset.is_empty() && collation.is_empty() {
        return Err("At least one charset or collation value is required.".to_string());
    }
    let mut sql = format!(
        "ALTER DATABASE {}",
        quote_rename_identifier_with_quote(options.database_type, &options.name, options.identifier_quote.as_deref(),)
    );
    if !charset.is_empty() {
        sql.push_str(&format!(" DEFAULT CHARACTER SET {charset}"));
    }
    if !collation.is_empty() {
        sql.push_str(&format!(" DEFAULT COLLATE {collation}"));
    }
    sql.push(';');
    Ok(sql)
}

fn build_database_comment_sql(
    database_type: Option<DatabaseType>,
    name: &str,
    comment: Option<&str>,
    identifier_quote: Option<&str>,
) -> Result<String, String> {
    if !supports_database_property_comment(database_type) {
        return Err(format!("Editing database comments is not supported for {}.", database_label(database_type)));
    }
    Ok(format!(
        "COMMENT ON DATABASE {} IS {};",
        quote_rename_identifier_with_quote(database_type, name, identifier_quote),
        comment_literal(comment)
    ))
}

fn build_schema_comment_sql(
    database_type: Option<DatabaseType>,
    name: &str,
    comment: Option<&str>,
    identifier_quote: Option<&str>,
) -> Result<String, String> {
    if !supports_database_property_comment(database_type) {
        return Err(format!("Editing schema comments is not supported for {}.", database_label(database_type)));
    }
    Ok(format!(
        "COMMENT ON SCHEMA {} IS {};",
        quote_rename_identifier_with_quote(database_type, name, identifier_quote),
        comment_literal(comment)
    ))
}

pub fn build_create_schema_sql(options: SchemaNameSqlOptions) -> Result<String, String> {
    if !supports_create_schema_target(options.database_type) {
        return Err(format!("Creating schemas is not supported for {}.", database_label(options.database_type)));
    }
    Ok(format!(
        "CREATE SCHEMA {};",
        quote_rename_identifier_with_quote(options.database_type, &options.name, options.identifier_quote.as_deref())
    ))
}

pub fn build_drop_schema_sql(options: SchemaNameSqlOptions) -> String {
    let schema =
        quote_rename_identifier_with_quote(options.database_type, &options.name, options.identifier_quote.as_deref());
    if options.database_type == Some(DatabaseType::OceanbaseOracle) {
        // OceanBase Oracle mode models schemas as users, so dropping one drops the user.
        format!("DROP USER {schema} CASCADE;")
    } else if matches!(
        options.database_type,
        Some(DatabaseType::Postgres | DatabaseType::Gaussdb | DatabaseType::Kwdb | DatabaseType::Dameng)
    ) {
        format!("DROP SCHEMA {schema} CASCADE;")
    } else {
        format!("DROP SCHEMA {schema};")
    }
}

pub fn build_duplicate_table_structure_sql(options: DuplicateTableStructureSqlOptions) -> String {
    let source = qualified_name_with_quote(
        options.database_type,
        options.schema.as_deref(),
        &options.source_name,
        options.identifier_quote.as_deref(),
    );
    let target = qualified_duplicate_target_name(
        options.database_type,
        options.schema.as_deref(),
        &options.target_name,
        options.identifier_quote.as_deref(),
    );
    let structure_sql = if matches!(
        options.database_type,
        Some(
            DatabaseType::Mysql
                | DatabaseType::Kyuubi
                | DatabaseType::Impala
                | DatabaseType::Argo
                | DatabaseType::SapHana
        )
    ) {
        format!("CREATE TABLE {target} LIKE {source};")
    } else if options.database_type == Some(DatabaseType::Questdb) {
        format!("CREATE TABLE {target} (LIKE {source});")
    } else if options.database_type.is_some_and(is_postgres_like_structure_copy) {
        format!("CREATE TABLE {target} (LIKE {source} INCLUDING ALL);")
    } else if options.database_type == Some(DatabaseType::SqlServer) {
        format!("SELECT TOP 0 * INTO {target} FROM {source};")
    } else if options.database_type == Some(DatabaseType::Db2) {
        format!("CREATE TABLE {target} AS (SELECT * FROM {source}) WITH NO DATA;")
    } else if options.database_type.is_some_and(uses_false_predicate_duplicate_structure) {
        format!("CREATE TABLE {target} AS SELECT * FROM {source} WHERE 1=0")
    } else {
        // `WHERE 1=0` rather than `WHERE 0`: PostgreSQL-family engines (HighGo, Kingbase,
        // ...) and DuckDB require a boolean in WHERE and reject a bare integer
        // with "argument of WHERE must be type boolean, not type integer" (#9950).
        // `1=0` is a valid false predicate in every dialect, including the permissive
        // MySQL/SQLite-style engines that also accepted `0`.
        format!("CREATE TABLE {target} AS SELECT * FROM {source} WHERE 1=0;")
    };

    let mut comment_sql = Vec::new();
    if let Some(database_type) =
        options.database_type.filter(|database_type| supports_duplicate_table_comment(*database_type))
    {
        if let Some(comment) = options.table_comment.as_deref().filter(|comment| !comment.trim().is_empty()) {
            comment_sql.push(format!(
                "COMMENT ON TABLE {target} IS {}",
                quote_duplicate_table_comment(database_type, comment)
            ));
        }
    }
    if let Some(
        database_type @ (DatabaseType::Dameng | DatabaseType::Vastbase | DatabaseType::Oscar | DatabaseType::Kingbase),
    ) = options.database_type
    {
        comment_sql.extend(options.column_comments.iter().filter_map(|column| {
            if column.comment.trim().is_empty() {
                return None;
            }
            let column_name =
                quote_table_data_identifier(options.database_type, &column.name, options.identifier_quote.as_deref());
            Some(format!(
                "COMMENT ON COLUMN {target}.{column_name} IS {}",
                quote_duplicate_table_comment(database_type, &column.comment)
            ))
        }));
    }

    // SELECT INTO does not copy MS_Description extended properties. The
    // target is newly created, so add each supplied comment without updating
    // or deleting any pre-existing object's properties.
    if options.database_type == Some(DatabaseType::SqlServer) {
        if let Some(comment) = options.table_comment.as_deref().filter(|comment| !comment.trim().is_empty()) {
            comment_sql.push(sqlserver_clone_comment_sql(
                options.schema.as_deref(),
                &options.target_name,
                None,
                comment,
            ));
        }
        for column in &options.column_comments {
            if !column.comment.trim().is_empty() {
                comment_sql.push(sqlserver_clone_comment_sql(
                    options.schema.as_deref(),
                    &options.target_name,
                    Some(&column.name),
                    &column.comment,
                ));
            }
        }
    }

    // `SELECT ... INTO` copies the IDENTITY property but not constraints, so the cloned table
    // would silently lose its primary key (t8y2/dbx#8931). Recreate it from the source metadata.
    let mut constraint_sql = Vec::new();
    if options.database_type == Some(DatabaseType::SqlServer) && !options.primary_key_columns.is_empty() {
        let raw_constraint_name: String = match options.primary_key_constraint_name.as_deref() {
            Some(name) => name.to_string(),
            None => format!("PK_{}", options.target_name),
        };
        let constraint_name = quote_table_identifier(options.database_type, &raw_constraint_name);
        let key_columns = options
            .primary_key_columns
            .iter()
            .map(|column| quote_table_identifier(options.database_type, column))
            .collect::<Vec<_>>()
            .join(", ");
        constraint_sql
            .push(format!("ALTER TABLE {target} ADD CONSTRAINT {constraint_name} PRIMARY KEY ({key_columns})"));
    }

    let mut trailing_sql = constraint_sql;
    trailing_sql.extend(comment_sql);
    if trailing_sql.is_empty() {
        return structure_sql;
    }
    format!("{};\n{};", structure_sql.trim_end_matches(';'), trailing_sql.join(";\n"))
}

fn sqlserver_clone_comment_sql(schema: Option<&str>, table: &str, column: Option<&str>, comment: &str) -> String {
    let schema = schema.filter(|value| !value.trim().is_empty()).unwrap_or("dbo").replace('\'', "''");
    let table = table.replace('\'', "''");
    let comment = comment.replace('\'', "''");
    let mut sql = format!(
        "EXEC sys.sp_addextendedproperty @name=N'MS_Description', @value=N'{comment}', @level0type=N'SCHEMA', @level0name=N'{schema}', @level1type=N'TABLE', @level1name=N'{table}'"
    );
    if let Some(column) = column {
        sql.push_str(&format!(", @level2type=N'COLUMN', @level2name=N'{}'", column.replace('\'', "''")));
    }
    sql
}

pub fn build_copy_table_data_sql(options: CopyTableDataSqlOptions) -> String {
    let source = qualified_name_with_quote(
        options.database_type,
        options.schema.as_deref(),
        &options.source_name,
        options.identifier_quote.as_deref(),
    );
    let target = if options.normalize_new_target_name {
        qualified_duplicate_target_name(
            options.database_type,
            options.schema.as_deref(),
            &options.target_name,
            options.identifier_quote.as_deref(),
        )
    } else {
        qualified_name_with_quote(
            options.database_type,
            options.schema.as_deref(),
            &options.target_name,
            options.identifier_quote.as_deref(),
        )
    };
    let Some(columns) = options.columns.filter(|columns| !columns.is_empty()) else {
        return format!("INSERT INTO {target} SELECT * FROM {source};");
    };
    let source_column_list = columns
        .iter()
        .map(|column| quote_table_data_identifier(options.database_type, column, options.identifier_quote.as_deref()))
        .collect::<Vec<_>>()
        .join(", ");
    // The unquoted Oracle clone DDL creates the target columns case-folded while the source
    // keeps its exact stored spelling, so the INSERT target list must reference the folded
    // forms and the SELECT list keeps reading the source exactly.
    let target_column_list = if options.normalize_new_target_name && options.database_type == Some(DatabaseType::Oracle)
    {
        columns
            .iter()
            .map(|column| crate::table_structure_sql::oracle_new_object_reference(column))
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        source_column_list.clone()
    };
    let postgres_override = if options.postgres_overriding_system_value
        && matches!(options.database_type, Some(DatabaseType::Postgres | DatabaseType::Gaussdb | DatabaseType::Kwdb))
    {
        " OVERRIDING SYSTEM VALUE"
    } else {
        ""
    };
    let insert_sql = format!(
        "INSERT INTO {target} ({target_column_list}){postgres_override} SELECT {source_column_list} FROM {source};"
    );
    let needs_identity_insert = (options.sqlserver_identity_insert
        && options.database_type == Some(DatabaseType::SqlServer))
        || (options.dameng_identity_insert && options.database_type == Some(DatabaseType::Dameng));
    if needs_identity_insert {
        return format!("SET IDENTITY_INSERT {target} ON;\n{insert_sql}\nSET IDENTITY_INSERT {target} OFF;");
    }
    insert_sql
}

pub fn supports_object_rename(database_type: Option<DatabaseType>, object_type: DatabaseObjectType) -> bool {
    if matches!(
        object_type,
        DatabaseObjectType::Trigger
            | DatabaseObjectType::Sequence
            | DatabaseObjectType::Package
            | DatabaseObjectType::PackageBody
    ) {
        return false;
    }
    let Some(database_type) = database_type else {
        return false;
    };
    if database_type == DatabaseType::SqlServer {
        return true;
    }
    if matches!(database_type, DatabaseType::Transwarp | DatabaseType::StarRocks | DatabaseType::Spark) {
        return object_type == DatabaseObjectType::Table;
    }
    if database_type == DatabaseType::SapHana {
        return object_type == DatabaseObjectType::Table;
    }
    if matches!(object_type, DatabaseObjectType::Procedure | DatabaseObjectType::Function) {
        return false;
    }
    if matches!(
        database_type,
        DatabaseType::Sqlite
            | DatabaseType::Rqlite
            | DatabaseType::Turso
            | DatabaseType::CloudflareD1
            | DatabaseType::DuckDb
    ) {
        return object_type == DatabaseObjectType::Table;
    }
    if matches!(database_type, DatabaseType::Mysql | DatabaseType::Goldendb) {
        return matches!(object_type, DatabaseObjectType::Table | DatabaseObjectType::View);
    }
    if is_postgres_like_rename(database_type) || is_oracle_like_rename(database_type) {
        return matches!(
            object_type,
            DatabaseObjectType::Table | DatabaseObjectType::View | DatabaseObjectType::MaterializedView
        );
    }
    false
}

pub fn build_rename_object_sql(options: RenameObjectSqlOptions) -> Result<String, String> {
    let database_type = options.database_type;
    if !supports_object_rename(database_type, options.object_type) {
        return Err(format!(
            "Renaming {} is not supported for {}.",
            object_type_keyword(options.object_type),
            database_label(database_type)
        ));
    }

    if database_type == Some(DatabaseType::SqlServer) {
        return Ok(format!(
            "EXEC sp_rename {}, {}, N'OBJECT';",
            sqlserver_string(&sqlserver_object_name(options.schema.as_deref(), &options.old_name)),
            sqlserver_string(&options.new_name)
        ));
    }

    if database_type == Some(DatabaseType::StarRocks) {
        return Ok(format!(
            "ALTER TABLE {} RENAME {};",
            qualified_name(database_type, options.schema.as_deref(), &options.old_name),
            quote_rename_identifier(database_type, &options.new_name)
        ));
    }

    if database_type == Some(DatabaseType::SapHana) {
        return Ok(format!(
            "RENAME TABLE {} TO {};",
            qualified_name(database_type, options.schema.as_deref(), &options.old_name),
            qualified_name(database_type, options.schema.as_deref(), &options.new_name)
        ));
    }

    if matches!(database_type, Some(DatabaseType::Transwarp | DatabaseType::Spark)) {
        return Ok(format!(
            "ALTER TABLE {} RENAME TO {};",
            qualified_name(database_type, options.schema.as_deref(), &options.old_name),
            qualified_name(database_type, options.schema.as_deref(), &options.new_name)
        ));
    }

    if matches!(database_type, Some(DatabaseType::Mysql | DatabaseType::Goldendb)) {
        return Ok(format!(
            "RENAME TABLE {} TO {};",
            qualified_name(database_type, options.schema.as_deref(), &options.old_name),
            qualified_name(database_type, options.schema.as_deref(), &options.new_name)
        ));
    }

    if matches!(
        database_type,
        Some(
            DatabaseType::Sqlite
                | DatabaseType::Rqlite
                | DatabaseType::Turso
                | DatabaseType::CloudflareD1
                | DatabaseType::DuckDb
        )
    ) {
        return Ok(format!(
            "ALTER TABLE {} RENAME TO {};",
            qualified_name(database_type, options.schema.as_deref(), &options.old_name),
            quote_rename_identifier(database_type, &options.new_name)
        ));
    }

    if database_type
        .is_some_and(|database_type| is_postgres_like_rename(database_type) || is_oracle_like_rename(database_type))
    {
        return Ok(format!(
            "ALTER {} {} RENAME TO {};",
            object_type_keyword(options.object_type),
            qualified_name_with_quote(
                database_type,
                options.schema.as_deref(),
                &options.old_name,
                options.identifier_quote.as_deref(),
            ),
            quote_rename_identifier_with_quote(database_type, &options.new_name, options.identifier_quote.as_deref(),)
        ));
    }

    Err(format!(
        "Renaming {} is not supported for {}.",
        object_type_keyword(options.object_type),
        database_label(database_type)
    ))
}

pub fn supports_database_rename(database_type: Option<DatabaseType>) -> bool {
    matches!(
        database_type,
        Some(
            DatabaseType::Postgres
                | DatabaseType::Redshift
                | DatabaseType::Gaussdb
                | DatabaseType::Kwdb
                | DatabaseType::Kingbase
                | DatabaseType::Highgo
                | DatabaseType::Uxdb
                | DatabaseType::Vastbase
                | DatabaseType::OpenGauss
        )
    )
}

pub fn build_rename_database_sql(
    database_type: Option<DatabaseType>,
    old_name: &str,
    new_name: &str,
    terminate_connections: bool,
    identifier_quote: Option<&str>,
) -> Result<String, String> {
    if !supports_database_rename(database_type) {
        return Err(format!("Renaming databases is not supported for {}.", database_label(database_type)));
    }
    let mut parts = Vec::new();
    if terminate_connections {
        let escaped = old_name.replace('\'', "''");
        parts.push(format!(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '{escaped}' AND pid <> pg_backend_pid();"
        ));
    }
    parts.push(format!(
        "ALTER DATABASE {} RENAME TO {};",
        quote_rename_identifier_with_quote(database_type, old_name, identifier_quote),
        quote_rename_identifier_with_quote(database_type, new_name, identifier_quote)
    ));
    Ok(parts.join("\n"))
}

/// Generates a preflight SQL query that checks whether the database can be renamed.
/// Returns a single-row result with:
///   - active_connections: number of connections to the database (excluding self)
///   - prepared_transactions: number of prepared transactions in the database
///   - is_owner: whether the current user owns the database
pub fn build_rename_database_preflight_sql(
    database_type: Option<DatabaseType>,
    database_name: &str,
) -> Result<String, String> {
    if database_type == Some(DatabaseType::Mysql) {
        return Ok(build_mysql_rename_database_preflight_sql(database_name));
    }
    if !supports_database_rename(database_type) {
        return Err(format!("Renaming databases is not supported for {}.", database_label(database_type)));
    }
    let escaped = database_name.replace('\'', "''");
    Ok(format!(
        "SELECT (SELECT count(*) FROM pg_stat_activity WHERE datname = '{escaped}' AND pid <> pg_backend_pid()) AS active_connections, (SELECT count(*) FROM pg_prepared_xacts WHERE database = '{escaped}') AS prepared_transactions, (SELECT pg_catalog.pg_get_userbyid(datdba) = current_user AS is_owner FROM pg_database WHERE datname = '{escaped}') AS is_owner;"
    ))
}

/// MySQL/MariaDB have no `RENAME DATABASE` (removed in 5.1.23). A database is renamed by creating
/// the target database and moving every base table with one `RENAME TABLE` statement, which keeps
/// data in place and rewrites foreign keys (including ones from other databases) to the new name.
/// `RENAME TABLE` cannot move views (ER 1450) or tables with triggers (ER 1435), and routines and
/// events are not tables at all, so the preflight lists every schema object and the caller only
/// proceeds when the database holds nothing but tables.
///
/// Privileges granted on the database, its tables or columns stay bound to the old names (the
/// server never migrates them), so they are listed as `GRANT` rows for the caller to warn about.
/// Only grants visible to the current account are reported.
///
/// Columns: `object_kind` (`SCHEMA` | `TABLE` | `TRIGGER` | `ROUTINE` | `EVENT` | `GRANT`),
/// `object_name`, `object_detail`. The `SCHEMA` row carries the default charset in `object_name`
/// and the default collation in `object_detail`; `TABLE` rows carry `TABLE_TYPE`, `ROUTINE` rows
/// `ROUTINE_TYPE`, and `GRANT` rows the grantee and grant level (`DATABASE` | `TABLE` | `COLUMN`).
fn build_mysql_rename_database_preflight_sql(database_name: &str) -> String {
    let name = mysql_metadata_string_literal(database_name);
    format!(
        "SELECT 'SCHEMA' AS object_kind, DEFAULT_CHARACTER_SET_NAME AS object_name, DEFAULT_COLLATION_NAME AS object_detail FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = {name} \
         UNION ALL SELECT 'TABLE', TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = {name} \
         UNION ALL SELECT 'TRIGGER', TRIGGER_NAME, NULL FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = {name} \
         UNION ALL SELECT 'ROUTINE', ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = {name} \
         UNION ALL SELECT 'EVENT', EVENT_NAME, NULL FROM information_schema.EVENTS WHERE EVENT_SCHEMA = {name} \
         UNION ALL SELECT DISTINCT 'GRANT', GRANTEE, 'DATABASE' FROM information_schema.SCHEMA_PRIVILEGES WHERE TABLE_SCHEMA = {name} \
         UNION ALL SELECT DISTINCT 'GRANT', GRANTEE, 'TABLE' FROM information_schema.TABLE_PRIVILEGES WHERE TABLE_SCHEMA = {name} \
         UNION ALL SELECT DISTINCT 'GRANT', GRANTEE, 'COLUMN' FROM information_schema.COLUMN_PRIVILEGES WHERE TABLE_SCHEMA = {name}"
    )
}

/// Hex literal so the value is identical with and without `NO_BACKSLASH_ESCAPES`.
fn mysql_metadata_string_literal(value: &str) -> String {
    let hex: String = value.bytes().map(|byte| format!("{byte:02x}")).collect();
    format!("CONVERT(X'{hex}' USING utf8mb4)")
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MysqlRenameDatabaseSqlOptions {
    pub old_name: String,
    pub new_name: String,
    /// Base tables to move, as reported by the preflight.
    #[serde(default)]
    pub table_names: Vec<String>,
    /// Default charset/collation of the source database, carried over to the target.
    #[serde(default)]
    pub charset: Option<String>,
    #[serde(default)]
    pub collation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MysqlRenameDatabaseStatements {
    pub create_database: String,
    /// `None` when the source database has no tables.
    pub move_tables: Option<String>,
    pub drop_old_database: String,
    /// Rollback for a failed move: the target was just created and `RENAME TABLE` is atomic.
    pub drop_new_database: String,
}

/// Statements for the MySQL/MariaDB database rename described on
/// [`build_mysql_rename_database_preflight_sql`]. The caller runs them one by one and must confirm
/// the source database is empty again before running `drop_old_database`.
pub fn build_mysql_rename_database_sql(
    options: MysqlRenameDatabaseSqlOptions,
) -> Result<MysqlRenameDatabaseStatements, String> {
    let old_name = options.old_name.as_str();
    let new_name = options.new_name.as_str();
    if old_name.is_empty() || new_name.is_empty() {
        return Err("Database name cannot be empty.".to_string());
    }
    if old_name == new_name {
        return Err("The new database name must differ from the current name.".to_string());
    }
    let mysql = Some(DatabaseType::Mysql);
    let old_db = quote_rename_identifier(mysql, old_name);
    let new_db = quote_rename_identifier(mysql, new_name);
    let charset = mysql_charset_option("charset", options.charset.as_deref())?;
    let collation = mysql_charset_option("collation", options.collation.as_deref())?;
    let mut create_database = format!("CREATE DATABASE {new_db}");
    if let Some(charset) = charset {
        create_database.push_str(&format!(" CHARACTER SET {charset}"));
    }
    if let Some(collation) = collation {
        create_database.push_str(&format!(" COLLATE {collation}"));
    }
    create_database.push(';');
    let mut moves = Vec::with_capacity(options.table_names.len());
    for table in &options.table_names {
        if table.is_empty() {
            return Err("Table name cannot be empty.".to_string());
        }
        let table = quote_rename_identifier(mysql, table);
        moves.push(format!("{old_db}.{table} TO {new_db}.{table}"));
    }
    let move_tables = (!moves.is_empty()).then(|| format!("RENAME TABLE {};", moves.join(", ")));
    Ok(MysqlRenameDatabaseStatements {
        create_database,
        move_tables,
        drop_old_database: format!("DROP DATABASE {old_db};"),
        drop_new_database: format!("DROP DATABASE {new_db};"),
    })
}

/// Charset and collation names are bare identifiers (`utf8mb4`, `utf8mb4_0900_ai_ci`); reject
/// anything else instead of interpolating it into DDL.
fn mysql_charset_option<'a>(label: &str, value: Option<&'a str>) -> Result<Option<&'a str>, String> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if value.chars().all(|character| character.is_ascii_alphanumeric() || character == '_') {
        Ok(Some(value))
    } else {
        Err(format!("Invalid MySQL {label}: {value}"))
    }
}

fn is_postgres_like_rename(database_type: DatabaseType) -> bool {
    // openGauss 兼容 PG 的 ALTER TABLE/VIEW ... RENAME TO 语法，与 gaussdb 等同开放重命名能力。
    matches!(
        database_type,
        DatabaseType::Postgres
            | DatabaseType::Redshift
            | DatabaseType::Gaussdb
            | DatabaseType::Kwdb
            | DatabaseType::OpenGauss
            | DatabaseType::Kingbase
            | DatabaseType::Highgo
            | DatabaseType::Uxdb
            | DatabaseType::Vastbase
    )
}

fn is_oracle_like_rename(database_type: DatabaseType) -> bool {
    // 神通 Oscar 实测支持 `ALTER TABLE old RENAME TO new`（PG 风格，与 Dameng/Oracle 一致）。
    // OceanBase Oracle 模式同样接受该语法。
    matches!(
        database_type,
        DatabaseType::Oracle | DatabaseType::Dameng | DatabaseType::OceanbaseOracle | DatabaseType::Oscar
    )
}

fn is_postgres_like_structure_copy(database_type: DatabaseType) -> bool {
    matches!(
        database_type,
        DatabaseType::Postgres
            | DatabaseType::Redshift
            | DatabaseType::Gaussdb
            | DatabaseType::Kwdb
            | DatabaseType::OpenGauss
            | DatabaseType::Vastbase
            | DatabaseType::Questdb
    )
}

fn supports_duplicate_table_comment(database_type: DatabaseType) -> bool {
    matches!(
        database_type,
        DatabaseType::Postgres
            | DatabaseType::Redshift
            | DatabaseType::Gaussdb
            | DatabaseType::Kwdb
            | DatabaseType::OpenGauss
            | DatabaseType::Dameng
            | DatabaseType::Vastbase
            | DatabaseType::Oscar
            | DatabaseType::Kingbase
    )
}

fn uses_false_predicate_duplicate_structure(database_type: DatabaseType) -> bool {
    matches!(database_type, DatabaseType::Oracle | DatabaseType::Dameng | DatabaseType::Iris)
}

fn sqlserver_string(value: &str) -> String {
    format!("N'{}'", value.replace('\'', "''"))
}

fn quote_rename_identifier(database_type: Option<DatabaseType>, name: &str) -> String {
    if matches!(database_type, Some(DatabaseType::Mysql | DatabaseType::Goldendb)) {
        format!("`{}`", name.replace('`', "``"))
    } else {
        quote_table_identifier(database_type, name)
    }
}

fn quote_rename_identifier_with_quote(
    database_type: Option<DatabaseType>,
    name: &str,
    identifier_quote: Option<&str>,
) -> String {
    if uses_connection_identifier_quote(database_type, identifier_quote) {
        quote_table_data_identifier(database_type, name, identifier_quote)
    } else {
        quote_rename_identifier(database_type, name)
    }
}

fn qualified_name(database_type: Option<DatabaseType>, schema: Option<&str>, name: &str) -> String {
    if matches!(database_type, Some(DatabaseType::Iotdb)) {
        return qualified_table_name(database_type, schema, name);
    }
    if database_type.is_some_and(is_schema_aware) && schema.is_some_and(|schema| !schema.is_empty()) {
        format!(
            "{}.{}",
            quote_rename_identifier(database_type, schema.unwrap()),
            quote_rename_identifier(database_type, name)
        )
    } else {
        quote_rename_identifier(database_type, name)
    }
}

/// Same as [`qualified_name`], but honours the quote character the connected server reported.
///
/// The static per-type mapping cannot describe a database whose quote depends on the connection.
/// Cloud Spanner is the case that forces this: GoogleSQL quotes with backticks while its PostgreSQL
/// dialect quotes with double quotes, the dialect is fixed when the database is created, and only
/// the connected agent knows which one applies. Emitting the static answer produces admin SQL that
/// is a syntax error for every PostgreSQL-dialect Spanner database.
///
/// Falls back to [`qualified_name`] whenever no connection quote applies, so every other database
/// type — and Spanner itself before the agent has reported a quote — keeps its existing output.
fn qualified_name_with_quote(
    database_type: Option<DatabaseType>,
    schema: Option<&str>,
    name: &str,
    identifier_quote: Option<&str>,
) -> String {
    if !uses_connection_identifier_quote(database_type, identifier_quote) {
        return qualified_name(database_type, schema, name);
    }
    let quoted = |value: &str| quote_table_data_identifier(database_type, value, identifier_quote);
    if database_type.is_some_and(is_schema_aware) && schema.is_some_and(|schema| !schema.is_empty()) {
        format!("{}.{}", quoted(schema.unwrap()), quoted(name))
    } else {
        quoted(name)
    }
}

fn qualified_duplicate_target_name(
    database_type: Option<DatabaseType>,
    schema: Option<&str>,
    name: &str,
    identifier_quote: Option<&str>,
) -> String {
    // Oracle's clone DDL creates plain identifiers unquoted (uppercase fold). Other types,
    // including Dameng's quoted structured CREATE TABLE, preserve the requested spelling.
    let target = match database_type {
        Some(DatabaseType::Oracle) => crate::table_structure_sql::oracle_new_object_reference(name),
        _ => return qualified_name_with_quote(database_type, schema, name, identifier_quote),
    };
    if schema.is_some_and(|schema| !schema.is_empty()) {
        format!("{}.{}", quote_rename_identifier(database_type, schema.unwrap()), target)
    } else {
        target
    }
}

fn iotdb_timeseries_pattern(path: &str) -> String {
    let path = path.trim().trim_end_matches(';');
    if path.ends_with(".*") || path.ends_with(".**") {
        path.to_string()
    } else {
        format!("{path}.*")
    }
}

fn sqlserver_object_name(schema: Option<&str>, name: &str) -> String {
    schema
        .filter(|schema| !schema.is_empty())
        .map(|schema| format!("{schema}.{name}"))
        .unwrap_or_else(|| name.to_string())
}

fn object_type_keyword(object_type: DatabaseObjectType) -> &'static str {
    match object_type {
        DatabaseObjectType::Table => "TABLE",
        DatabaseObjectType::View => "VIEW",
        DatabaseObjectType::MaterializedView => "MATERIALIZED VIEW",
        DatabaseObjectType::Procedure => "PROCEDURE",
        DatabaseObjectType::Function => "FUNCTION",
        DatabaseObjectType::Event => "EVENT",
        DatabaseObjectType::Trigger => "TRIGGER",
        DatabaseObjectType::Sequence => "SEQUENCE",
        DatabaseObjectType::Package => "PACKAGE",
        DatabaseObjectType::PackageBody => "PACKAGE BODY",
        DatabaseObjectType::Type => "TYPE",
        DatabaseObjectType::TypeBody => "TYPE BODY",
    }
}

fn clean_sql_option(value: Option<&str>) -> String {
    value.unwrap_or("").trim().replace([';', ' ', '\n', '\r', '\t'], "")
}

fn quote_sql_string(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn quote_duplicate_table_comment(database_type: DatabaseType, value: &str) -> String {
    // Dameng and Oscar reject Postgres E'...' escape strings; keep standard '' escaping
    // (same as DamengAgent/Oscar COMMENT ON / COMMENT ON COLUMN generation).
    if matches!(database_type, DatabaseType::Dameng | DatabaseType::Oscar) {
        return quote_sql_string(value);
    }
    if !value.contains('\\') && !value.chars().any(|character| character.is_ascii_control()) {
        return quote_sql_string(value);
    }

    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '\\' => escaped.push_str("\\\\"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            '\x08' => escaped.push_str("\\b"),
            '\x0c' => escaped.push_str("\\f"),
            '\'' => escaped.push_str("\\'"),
            character if character.is_ascii_control() => {
                const HEX: &[u8; 16] = b"0123456789ABCDEF";
                let byte = character as u8;
                escaped.push_str("\\x");
                escaped.push(HEX[(byte >> 4) as usize] as char);
                escaped.push(HEX[(byte & 0x0F) as usize] as char);
            }
            character => escaped.push(character),
        }
    }

    let prefix = if database_type == DatabaseType::Redshift { "" } else { "E" };
    format!("{prefix}'{escaped}'")
}

fn comment_literal(value: Option<&str>) -> String {
    match value.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => quote_sql_string(value),
        None => "NULL".to_string(),
    }
}

fn database_label(database_type: Option<DatabaseType>) -> String {
    database_type
        .and_then(|database_type| serde_json::to_value(database_type).ok())
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_else(|| "this database".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_mysql_create_database_sql_with_charset_and_collation() {
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Mysql),
                driver_profile: Some("mysql".to_string()),
                target: None,
                parent: None,
                name: "app db".to_string(),
                charset: Some("utf8mb4".to_string()),
                collation: Some("utf8mb4_unicode_ci".to_string()),
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE `app db` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
        );
    }

    #[test]
    fn builds_goldendb_create_database_sql_with_mysql_charset_options() {
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Goldendb),
                driver_profile: Some("goldendb".to_string()),
                target: None,
                parent: None,
                name: "app_db".to_string(),
                charset: Some("utf8mb4".to_string()),
                collation: Some("utf8mb4_unicode_ci".to_string()),
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE `app_db` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
        );
    }

    #[test]
    fn omits_create_database_charset_for_doris_family() {
        for (database_type, driver_profile) in [
            (DatabaseType::Doris, None),
            (DatabaseType::StarRocks, None),
            (DatabaseType::Mysql, Some("doris")),
            (DatabaseType::Mysql, Some("selectdb")),
            (DatabaseType::Mysql, Some("starrocks")),
        ] {
            assert_eq!(
                build_create_database_sql(CreateDatabaseSqlOptions {
                    database_type: Some(database_type),
                    driver_profile: driver_profile.map(str::to_string),
                    target: None,
                    parent: None,
                    name: "analytics".to_string(),
                    charset: Some("utf8mb4".to_string()),
                    collation: Some("utf8mb4_unicode_ci".to_string()),
                    identifier_quote: None,
                })
                .unwrap(),
                "CREATE DATABASE `analytics`;"
            );
        }
    }

    #[test]
    fn omits_create_database_charset_for_non_mysql_types() {
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                driver_profile: None,
                target: None,
                parent: None,
                name: "analytics".to_string(),
                charset: Some("utf8mb4".to_string()),
                collation: Some("utf8mb4_unicode_ci".to_string()),
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE \"analytics\";"
        );
    }

    #[test]
    fn builds_postgres_create_database_sql_with_encoding_from_template0() {
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                driver_profile: None,
                target: None,
                parent: None,
                name: "app_db".to_string(),
                charset: Some("UTF8".to_string()),
                collation: None,
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE \"app_db\" TEMPLATE template0 ENCODING 'UTF8';"
        );
    }

    #[test]
    fn preserves_postgres_default_database_creation_without_encoding() {
        for charset in [None, Some("utf8mb4")] {
            assert_eq!(
                build_create_database_sql(CreateDatabaseSqlOptions {
                    database_type: Some(DatabaseType::Postgres),
                    driver_profile: None,
                    target: None,
                    parent: None,
                    name: "app_db".to_string(),
                    charset: charset.map(str::to_string),
                    collation: None,
                    identifier_quote: None,
                })
                .unwrap(),
                "CREATE DATABASE \"app_db\";"
            );
        }
    }

    #[test]
    fn rejects_invalid_postgres_database_encoding() {
        let error = build_create_database_sql(CreateDatabaseSqlOptions {
            database_type: Some(DatabaseType::Postgres),
            driver_profile: None,
            target: None,
            parent: None,
            name: "app_db".to_string(),
            charset: Some("UTF8'; DROP DATABASE other; --".to_string()),
            collation: None,
            identifier_quote: None,
        })
        .unwrap_err();

        assert_eq!(error, "Invalid PostgreSQL database encoding.");
    }

    #[test]
    fn builds_vastbase_create_database_sql_without_mysql_charset_options() {
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Vastbase),
                driver_profile: Some("vastbase".to_string()),
                target: None,
                parent: None,
                name: "app_db".to_string(),
                charset: Some("utf8mb4".to_string()),
                collation: Some("utf8mb4_unicode_ci".to_string()),
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE \"app_db\";"
        );
    }

    #[test]
    fn builds_additional_verified_create_database_targets() {
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::SqlServer),
                driver_profile: None,
                target: None,
                parent: None,
                name: "analytics db".to_string(),
                charset: None,
                collation: None,
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE [analytics db];"
        );
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Snowflake),
                driver_profile: None,
                target: None,
                parent: None,
                name: "analytics db".to_string(),
                charset: None,
                collation: None,
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE \"analytics db\";"
        );
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Databend),
                driver_profile: None,
                target: None,
                parent: None,
                name: "analytics db".to_string(),
                charset: None,
                collation: None,
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE `analytics db`;"
        );
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Tdengine),
                driver_profile: None,
                target: None,
                parent: None,
                name: "analytics db".to_string(),
                charset: None,
                collation: None,
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE `analytics db`;"
        );
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Cnosdb),
                driver_profile: None,
                target: None,
                parent: None,
                name: "analytics db".to_string(),
                charset: None,
                collation: None,
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE \"analytics db\";"
        );
    }

    #[test]
    fn rejects_unsupported_create_database_targets() {
        assert!(build_create_database_sql(CreateDatabaseSqlOptions {
            database_type: Some(DatabaseType::Oracle),
            driver_profile: None,
            target: None,
            parent: None,
            name: "analytics".to_string(),
            charset: None,
            collation: None,
            identifier_quote: None,
        })
        .unwrap_err()
        .contains("Creating databases is not supported"));
        assert!(build_create_database_sql(CreateDatabaseSqlOptions {
            database_type: Some(DatabaseType::Jdbc),
            driver_profile: None,
            target: None,
            parent: None,
            name: "analytics".to_string(),
            charset: None,
            collation: None,
            identifier_quote: None,
        })
        .unwrap_err()
        .contains("Creating databases is not supported"));
    }

    #[test]
    fn builds_informix_family_create_database_without_mysql_clause() {
        // With no locale chosen, GBase 8s emits a bare, unquoted CREATE DATABASE.
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Gbase8s),
                driver_profile: None,
                target: None,
                parent: None,
                name: "app_db".to_string(),
                charset: None,
                collation: None,
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE app_db;"
        );
        // Standalone Informix behaves the same.
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Informix),
                driver_profile: None,
                target: None,
                parent: None,
                name: "app_db".to_string(),
                charset: None,
                collation: None,
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE app_db;"
        );
    }

    #[test]
    fn informix_family_create_database_carries_locale_directive() {
        // A chosen charset becomes the new database's DB_LOCALE via a directive the agent honors,
        // because Informix cannot express a codeset in CREATE DATABASE.
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Gbase8s),
                driver_profile: None,
                target: None,
                parent: None,
                name: "app_db".to_string(),
                charset: Some("zh_CN.utf8".to_string()),
                collation: None,
                identifier_quote: None,
            })
            .unwrap(),
            "-- DBX_DB_LOCALE=zh_CN.utf8\nCREATE DATABASE app_db;"
        );
    }

    #[test]
    fn gbase8a_is_not_a_create_database_target() {
        assert!(build_create_database_sql(CreateDatabaseSqlOptions {
            database_type: Some(DatabaseType::Gbase),
            driver_profile: Some("gbase8a".to_string()),
            target: None,
            parent: None,
            name: "app_db".to_string(),
            charset: None,
            collation: None,
            identifier_quote: None,
        })
        .unwrap_err()
        .contains("Creating databases is not supported"));
    }

    #[test]
    fn rejects_create_schema_for_informix_effective_dialect() {
        // The frontend collapses GBase 8s to the Informix dialect for schema DDL; Informix has no
        // CREATE SCHEMA <name>, so it must be rejected rather than emitting invalid SQL.
        assert!(build_create_schema_sql(SchemaNameSqlOptions {
            database_type: Some(DatabaseType::Informix),
            name: "app".to_string(),
            identifier_quote: None,
        })
        .unwrap_err()
        .contains("Creating schemas is not supported"));
    }

    #[test]
    fn create_database_target_distinguishes_gbase_types() {
        assert!(supports_create_database_target(Some(DatabaseType::Gbase8s), None));
        assert!(!supports_create_database_target(Some(DatabaseType::Gbase), Some("gbase8a")));
        assert!(!supports_create_database_target(Some(DatabaseType::Gbase), None));
        assert!(supports_create_database_target(Some(DatabaseType::Informix), None));
        assert!(supports_create_database_target(Some(DatabaseType::Transwarp), Some("transwarp-inceptor")));
    }

    #[test]
    fn transwarp_database_actions_match_waterdrop_ddl() {
        assert!(!supports_create_schema_target(Some(DatabaseType::Transwarp)));
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Transwarp),
                driver_profile: Some("transwarp-inceptor".to_string()),
                target: None,
                parent: None,
                name: "analytics db".to_string(),
                charset: None,
                collation: None,
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE DATABASE IF NOT EXISTS `analytics db`;"
        );
        assert_eq!(
            build_drop_database_sql(DatabaseNameSqlOptions {
                database_type: Some(DatabaseType::Transwarp),
                name: "analytics db".to_string(),
                identifier_quote: None,
                close_existing_connections: false,
            }),
            "DROP DATABASE IF EXISTS `analytics db`;"
        );
    }

    #[test]
    fn transwarp_table_rename_matches_waterdrop_ddl() {
        assert!(supports_object_rename(Some(DatabaseType::Transwarp), DatabaseObjectType::Table));
        assert!(!supports_object_rename(Some(DatabaseType::Transwarp), DatabaseObjectType::View));
        assert!(!supports_database_rename(Some(DatabaseType::Transwarp)));
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::Transwarp),
                object_type: DatabaseObjectType::Table,
                schema: Some("analytics".to_string()),
                old_name: "old table".to_string(),
                new_name: "new table".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER TABLE `analytics`.`old table` RENAME TO `analytics`.`new table`;"
        );
    }

    #[test]
    fn builds_mysql_database_property_charset_sql() {
        assert_eq!(
            build_update_database_properties_sql(DatabasePropertyEditSqlOptions {
                database_type: Some(DatabaseType::Mysql),
                driver_profile: Some("mysql".to_string()),
                target: DatabasePropertyTarget::Database,
                name: "app db".to_string(),
                charset: Some("utf8mb4".to_string()),
                collation: Some("utf8mb4_unicode_ci".to_string()),
                comment: None,
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER DATABASE `app db` DEFAULT CHARACTER SET utf8mb4 DEFAULT COLLATE utf8mb4_unicode_ci;"
        );
        assert_eq!(
            build_update_database_properties_sql(DatabasePropertyEditSqlOptions {
                database_type: Some(DatabaseType::Goldendb),
                driver_profile: None,
                target: DatabasePropertyTarget::Database,
                name: "app".to_string(),
                charset: Some("utf8mb4".to_string()),
                collation: None,
                comment: None,
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER DATABASE `app` DEFAULT CHARACTER SET utf8mb4;"
        );
    }

    #[test]
    fn builds_postgres_style_database_and_schema_comment_sql() {
        assert_eq!(
            build_update_database_properties_sql(DatabasePropertyEditSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                driver_profile: None,
                target: DatabasePropertyTarget::Database,
                name: "app db".to_string(),
                charset: None,
                collation: None,
                comment: Some("owner's app".to_string()),
                identifier_quote: None,
            })
            .unwrap(),
            "COMMENT ON DATABASE \"app db\" IS 'owner''s app';"
        );
        assert_eq!(
            build_update_database_properties_sql(DatabasePropertyEditSqlOptions {
                database_type: Some(DatabaseType::Kingbase),
                driver_profile: None,
                target: DatabasePropertyTarget::Schema,
                name: "public".to_string(),
                charset: None,
                collation: None,
                comment: Some("".to_string()),
                identifier_quote: None,
            })
            .unwrap(),
            "COMMENT ON SCHEMA \"public\" IS NULL;"
        );
    }

    #[test]
    fn rejects_unsupported_database_property_sql() {
        assert!(build_update_database_properties_sql(DatabasePropertyEditSqlOptions {
            database_type: Some(DatabaseType::SqlServer),
            driver_profile: None,
            target: DatabasePropertyTarget::Database,
            name: "master".to_string(),
            charset: Some("utf8mb4".to_string()),
            collation: None,
            comment: None,
            identifier_quote: None,
        })
        .unwrap_err()
        .contains("charset/collation is not supported"));
        assert!(build_update_database_properties_sql(DatabasePropertyEditSqlOptions {
            database_type: Some(DatabaseType::Mysql),
            driver_profile: None,
            target: DatabasePropertyTarget::Database,
            name: "app".to_string(),
            charset: None,
            collation: None,
            comment: Some("comment".to_string()),
            identifier_quote: None,
        })
        .unwrap_err()
        .contains("database comments is not supported"));
        assert!(build_update_database_properties_sql(DatabasePropertyEditSqlOptions {
            database_type: Some(DatabaseType::DuckDb),
            driver_profile: None,
            target: DatabasePropertyTarget::Schema,
            name: "main".to_string(),
            charset: None,
            collation: None,
            comment: Some("comment".to_string()),
            identifier_quote: None,
        })
        .unwrap_err()
        .contains("schema comments is not supported"));
    }

    #[test]
    fn recognizes_mysql_compatible_create_database_profiles() {
        assert!(supports_create_database_charset(Some(DatabaseType::Mysql), Some("oceanbase")));
        assert!(supports_create_database_charset(Some(DatabaseType::Goldendb), Some("goldendb")));
        assert!(!supports_create_database_charset(Some(DatabaseType::Mysql), Some("doris")));
        assert!(!supports_create_database_charset(Some(DatabaseType::Doris), None));
        assert!(!supports_create_database_charset(Some(DatabaseType::StarRocks), None));
        assert!(!supports_create_database_charset(Some(DatabaseType::Postgres), None));
    }

    #[cfg(feature = "duckdb-sidecar")]
    #[test]
    fn builds_duckdb_attach_sql() {
        assert_eq!(
            build_duckdb_attach_database_sql(DuckDbAttachDatabaseSqlOptions {
                path: "/Users/me/O'Reilly analytics.duckdb".to_string(),
                name: "report db".to_string(),
            }),
            "ATTACH '/Users/me/O''Reilly analytics.duckdb' AS \"report db\";"
        );
    }

    #[test]
    fn builds_sqlite_attach_sql() {
        assert_eq!(
            build_sqlite_attach_database_sql(SqliteAttachDatabaseSqlOptions {
                path: "/Users/me/O'Reilly data.sqlite".to_string(),
                name: "report db".to_string(),
            }),
            "ATTACH DATABASE '/Users/me/O''Reilly data.sqlite' AS \"report db\";"
        );
    }

    #[test]
    fn builds_dameng_create_user_sql_with_escaped_values() {
        assert_eq!(
            build_create_user_sql("app\"user", "pa'ss", "main\"space"),
            "CREATE USER \"app\"\"user\" IDENTIFIED BY 'pa''ss' DEFAULT TABLESPACE \"main\"\"space\";"
        );
    }

    #[test]
    fn builds_vacuum_table_sql_for_all_options() {
        let base = VacuumTableSqlOptions {
            database_type: Some(DatabaseType::Postgres),
            schema: Some("public".to_string()),
            table_name: "events".to_string(),
            full: false,
            analyze: false,
            identifier_quote: None,
        };
        assert_eq!(build_vacuum_table_sql(base.clone()).unwrap(), "VACUUM \"public\".\"events\";");
        assert_eq!(
            build_vacuum_table_sql(VacuumTableSqlOptions { analyze: true, ..base.clone() }).unwrap(),
            "VACUUM ANALYZE \"public\".\"events\";"
        );
        assert_eq!(
            build_vacuum_table_sql(VacuumTableSqlOptions { full: true, ..base.clone() }).unwrap(),
            "VACUUM FULL \"public\".\"events\";"
        );
        assert_eq!(
            build_vacuum_table_sql(VacuumTableSqlOptions { full: true, analyze: true, ..base }).unwrap(),
            "VACUUM FULL ANALYZE \"public\".\"events\";"
        );
    }

    #[test]
    fn vacuum_is_restricted_to_supported_postgres_family_types() {
        for database_type in [
            DatabaseType::Postgres,
            DatabaseType::Gaussdb,
            DatabaseType::OpenGauss,
            DatabaseType::Kingbase,
            DatabaseType::Vastbase,
        ] {
            assert!(build_vacuum_table_sql(VacuumTableSqlOptions {
                database_type: Some(database_type),
                schema: None,
                table_name: "events".to_string(),
                full: false,
                analyze: false,
                identifier_quote: None,
            })
            .is_ok());
        }
        assert!(build_vacuum_table_sql(VacuumTableSqlOptions {
            database_type: Some(DatabaseType::Mysql),
            schema: None,
            table_name: "events".to_string(),
            full: false,
            analyze: false,
            identifier_quote: None,
        })
        .is_err());
    }

    #[test]
    fn builds_drop_and_clear_table_sql() {
        let options = TableAdminSqlOptions {
            foreign_table: false,
            database_type: Some(DatabaseType::Postgres),
            schema: Some("public".to_string()),
            table_name: "events".to_string(),
            cascade: None,
            identifier_quote: None,
        };
        assert_eq!(build_drop_table_sql(options.clone()), "DROP TABLE \"public\".\"events\";");
        assert_eq!(
            build_drop_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Postgres),
                schema: Some("public".to_string()),
                table_name: "events".to_string(),
                cascade: Some(true),
                identifier_quote: None,
            }),
            "DROP TABLE \"public\".\"events\" CASCADE;"
        );
        assert_eq!(
            build_drop_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Mysql),
                schema: None,
                table_name: "events".to_string(),
                cascade: Some(true),
                identifier_quote: None,
            }),
            "DROP TABLE `events`;"
        );
        assert_eq!(build_empty_table_sql(options.clone()), "DELETE FROM \"public\".\"events\";");
        assert_eq!(build_truncate_table_sql(options.clone()), "TRUNCATE TABLE \"public\".\"events\";");
        assert_eq!(
            build_truncate_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Postgres),
                schema: Some("public".to_string()),
                table_name: "events".to_string(),
                cascade: Some(true),
                identifier_quote: None,
            }),
            "TRUNCATE TABLE \"public\".\"events\" CASCADE;"
        );
        assert_eq!(
            build_truncate_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Mysql),
                schema: None,
                table_name: "events".to_string(),
                cascade: Some(true),
                identifier_quote: None,
            }),
            "TRUNCATE TABLE `events`;"
        );
        // Db2 requires IMMEDIATE and has no CASCADE variant; a bare statement fails with
        // SQLCODE=-104 (#16239).
        assert_eq!(
            build_truncate_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Db2),
                schema: Some("DB2INST1".to_string()),
                table_name: "WORKFLOW_MATCH_LIST".to_string(),
                cascade: Some(true),
                identifier_quote: None,
            }),
            "TRUNCATE TABLE \"DB2INST1\".\"WORKFLOW_MATCH_LIST\" IMMEDIATE;"
        );
        assert_eq!(
            build_empty_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::ClickHouse),
                schema: None,
                table_name: "PresetSubjectInfo".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "ALTER TABLE `PresetSubjectInfo` DELETE WHERE 1 = 1;"
        );
        assert_eq!(
            build_truncate_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::ClickHouse),
                schema: None,
                table_name: "PresetSubjectInfo".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "TRUNCATE TABLE `PresetSubjectInfo`;"
        );
        assert_eq!(
            build_empty_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Bigquery),
                schema: None,
                table_name: "events".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "DELETE FROM `events` WHERE TRUE;"
        );
        // Spanner rejects both a WHERE-less DELETE and TRUNCATE TABLE (`Unknown statement`),
        // so unlike BigQuery it must not fall through to the TRUNCATE default.
        assert_eq!(
            build_empty_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Spanner),
                schema: None,
                table_name: "events".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "DELETE FROM `events` WHERE TRUE;"
        );
        assert_eq!(
            build_truncate_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Spanner),
                schema: None,
                table_name: "events".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "DELETE FROM `events` WHERE TRUE;"
        );
        // A `public` schema means the PostgreSQL dialect, where backticks are a syntax error, so the
        // quote has to come from the connection rather than from the static per-type mapping.
        assert_eq!(
            build_truncate_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Spanner),
                schema: Some("public".to_string()),
                table_name: "events".to_string(),
                cascade: Some(true),
                identifier_quote: Some("\"".to_string()),
            }),
            "DELETE FROM \"public\".\"events\" WHERE TRUE;"
        );
        assert_eq!(
            build_empty_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Spanner),
                schema: Some("public".to_string()),
                table_name: "events".to_string(),
                cascade: None,
                identifier_quote: Some("\"".to_string()),
            }),
            "DELETE FROM \"public\".\"events\" WHERE TRUE;"
        );
        // GoogleSQL reports a backtick, which matches the static mapping.
        assert_eq!(
            build_truncate_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Spanner),
                schema: None,
                table_name: "OrderItems".to_string(),
                cascade: None,
                identifier_quote: Some("`".to_string()),
            }),
            "DELETE FROM `OrderItems` WHERE TRUE;"
        );
        // Before the agent has reported a quote the static GoogleSQL answer is the only one
        // available; this documents the fallback rather than a PostgreSQL-dialect expectation.
        assert_eq!(
            build_truncate_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Spanner),
                schema: Some("public".to_string()),
                table_name: "events".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "DELETE FROM `public`.`events` WHERE TRUE;"
        );
        assert_eq!(
            build_empty_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Cassandra),
                schema: None,
                table_name: "events".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "TRUNCATE TABLE \"events\";"
        );
        assert_eq!(
            build_truncate_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::DuckDb),
                schema: None,
                table_name: "events".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "DELETE FROM \"events\";"
        );
        assert_eq!(
            build_drop_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Iotdb),
                schema: Some("root.test".to_string()),
                table_name: "DCU_101".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "DELETE TIMESERIES root.test.DCU_101.*;"
        );
        assert_eq!(
            build_empty_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Iotdb),
                schema: Some("root.test".to_string()),
                table_name: "root.test.DCU_101".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "DELETE FROM root.test.DCU_101.*;"
        );
        assert_eq!(
            build_truncate_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Iotdb),
                schema: Some("root.test".to_string()),
                table_name: "DCU_101".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "DELETE FROM root.test.DCU_101.*;"
        );

        assert_eq!(
            build_empty_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Questdb),
                schema: None,
                table_name: "table_sample".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "TRUNCATE TABLE `table_sample`;"
        );
        assert_eq!(
            build_truncate_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Questdb),
                schema: None,
                table_name: "table_sample".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "TRUNCATE TABLE `table_sample`;"
        );
        // StarRocks and Doris require a WHERE clause on DELETE (StarRocks analyzer:
        // "Where clause is not set"), so clearing a table must emit the same
        // TRUNCATE TABLE statement the truncate action already produces.
        for database_type in [DatabaseType::Doris, DatabaseType::StarRocks] {
            assert_eq!(
                build_empty_table_sql(TableAdminSqlOptions {
                    foreign_table: false,
                    database_type: Some(database_type),
                    schema: None,
                    table_name: "events".to_string(),
                    cascade: None,
                    identifier_quote: None,
                }),
                "TRUNCATE TABLE `events`;"
            );
        }
    }

    /// `build_drop_table_sql` renders `DdlDialectProfile::drop_table_template`, so the six
    /// profile families plus DuckDB (which resolves to `conservative_ansi`, not the SQLite
    /// family) must all produce a valid statement.
    #[test]
    fn builds_drop_foreign_table_sql_for_postgres_relations() {
        let drop_sql = |cascade: Option<bool>| {
            build_drop_table_sql(TableAdminSqlOptions {
                foreign_table: true,
                database_type: Some(DatabaseType::Postgres),
                schema: Some("de_dd".to_string()),
                table_name: "vmes_bfl_last".to_string(),
                cascade,
                identifier_quote: None,
            })
        };

        // PostgreSQL rejects `DROP TABLE` for relkind = 'f' with "is not a table",
        // so the keyword has to follow the relation kind (#14717).
        assert_eq!(drop_sql(None), "DROP FOREIGN TABLE \"de_dd\".\"vmes_bfl_last\";");
        assert_eq!(drop_sql(Some(true)), "DROP FOREIGN TABLE \"de_dd\".\"vmes_bfl_last\" CASCADE;");

        // A plain relation keeps the ordinary statement.
        assert_eq!(
            build_drop_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(DatabaseType::Postgres),
                schema: Some("de_dd".to_string()),
                table_name: "vmes_bfl_last".to_string(),
                cascade: None,
                identifier_quote: None,
            }),
            "DROP TABLE \"de_dd\".\"vmes_bfl_last\";"
        );
    }

    #[test]
    fn builds_drop_table_sql_per_profile_family() {
        let drop_sql = |database_type: DatabaseType, schema: Option<&str>, cascade: Option<bool>| {
            build_drop_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: Some(database_type),
                schema: schema.map(str::to_string),
                table_name: "events".to_string(),
                cascade,
                identifier_quote: None,
            })
        };

        assert_eq!(drop_sql(DatabaseType::Mysql, None, None), "DROP TABLE `events`;");
        assert_eq!(drop_sql(DatabaseType::Postgres, Some("public"), None), "DROP TABLE \"public\".\"events\";");
        assert_eq!(drop_sql(DatabaseType::Oracle, Some("APP"), None), "DROP TABLE \"APP\".\"events\";");
        assert_eq!(drop_sql(DatabaseType::SqlServer, Some("dbo"), None), "DROP TABLE [dbo].[events];");
        assert_eq!(drop_sql(DatabaseType::Sqlite, None, None), "DROP TABLE \"events\";");
        assert_eq!(drop_sql(DatabaseType::DuckDb, None, None), "DROP TABLE \"events\";");
        // No database type: the ANSI shape, with the default double-quote from
        // `qualified_name_with_quote`, and no CASCADE.
        assert_eq!(
            build_drop_table_sql(TableAdminSqlOptions {
                foreign_table: false,
                database_type: None,
                schema: None,
                table_name: "events".to_string(),
                cascade: Some(true),
                identifier_quote: None,
            }),
            "DROP TABLE \"events\";"
        );

        // CASCADE stays limited to the PostgreSQL-family profiles. Oracle spells it
        // `CASCADE CONSTRAINTS` and is deliberately excluded; Firebird, Vertica and Exasol
        // share the PostgreSQL profile but opt out.
        assert_eq!(
            drop_sql(DatabaseType::Postgres, Some("public"), Some(true)),
            "DROP TABLE \"public\".\"events\" CASCADE;"
        );
        assert_eq!(drop_sql(DatabaseType::OpenGauss, None, Some(true)), "DROP TABLE \"events\" CASCADE;");
        assert_eq!(drop_sql(DatabaseType::Firebird, None, Some(true)), "DROP TABLE \"events\";");
        assert_eq!(drop_sql(DatabaseType::Vertica, None, Some(true)), "DROP TABLE \"events\";");
        assert_eq!(drop_sql(DatabaseType::Oracle, None, Some(true)), "DROP TABLE \"events\";");
        assert_eq!(drop_sql(DatabaseType::DuckDb, None, Some(true)), "DROP TABLE \"events\";");

        // InfluxDB drops a measurement; the profile template carries the whole shape.
        assert_eq!(drop_sql(DatabaseType::InfluxDb, None, None), "DROP MEASUREMENT \"events\";");
    }

    #[test]
    fn builds_mysql_auto_increment_sql_and_rejects_invalid_values() {
        for value in ["1", "9007199254740993", "18446744073709551615"] {
            assert_eq!(
                build_mysql_auto_increment_sql(MysqlAutoIncrementSqlOptions {
                    database_type: Some(DatabaseType::Mysql),
                    driver_profile: Some("mysql".to_string()),
                    schema: Some("sales`archive".to_string()),
                    table_name: "order`items".to_string(),
                    value: value.to_string(),
                }),
                Ok(format!("ALTER TABLE `sales``archive`.`order``items` AUTO_INCREMENT = {value};"))
            );
        }

        for (database_type, driver_profile) in [
            (Some(DatabaseType::Mysql), None),
            (Some(DatabaseType::Mysql), Some("mariadb".to_string())),
            (Some(DatabaseType::Mysql), Some("tidb".to_string())),
            (Some(DatabaseType::Mysql), Some("oceanbase".to_string())),
            (Some(DatabaseType::Mysql), Some("tdsql".to_string())),
            (Some(DatabaseType::Mysql), Some("polardb".to_string())),
            (Some(DatabaseType::Mysql), Some("greatsql".to_string())),
            (Some(DatabaseType::Mysql), Some("custom_mysql".to_string())),
            (Some(DatabaseType::Mysql), Some("dolt".to_string())),
            (Some(DatabaseType::Mysql), Some("goldendb".to_string())),
            (Some(DatabaseType::Goldendb), Some("goldendb".to_string())),
        ] {
            assert_eq!(
                build_mysql_auto_increment_sql(MysqlAutoIncrementSqlOptions {
                    database_type,
                    driver_profile,
                    schema: Some("sales".to_string()),
                    table_name: "events".to_string(),
                    value: "42".to_string(),
                }),
                Ok("ALTER TABLE `sales`.`events` AUTO_INCREMENT = 42;".to_string())
            );
        }

        for value in
            ["", "0", "01", " 1", "1 ", "+1", "-1", "1.0", "1e3", "1; DROP TABLE users", "18446744073709551616"]
        {
            assert!(
                build_mysql_auto_increment_sql(MysqlAutoIncrementSqlOptions {
                    database_type: Some(DatabaseType::Mysql),
                    driver_profile: None,
                    schema: None,
                    table_name: "events".to_string(),
                    value: value.to_string(),
                })
                .is_err(),
                "value {value:?} should be rejected"
            );
        }

        for (database_type, driver_profile) in [
            (Some(DatabaseType::Postgres), None),
            (Some(DatabaseType::Jdbc), Some("mysql".to_string())),
            (Some(DatabaseType::Mysql), Some("unknown".to_string())),
            (Some(DatabaseType::Mysql), Some("doris".to_string())),
            (Some(DatabaseType::Mysql), Some("selectdb".to_string())),
            (Some(DatabaseType::Mysql), Some("starrocks".to_string())),
            (Some(DatabaseType::Mysql), Some("manticoresearch".to_string())),
            (Some(DatabaseType::Doris), Some("doris".to_string())),
            (Some(DatabaseType::StarRocks), Some("starrocks".to_string())),
        ] {
            assert!(build_mysql_auto_increment_sql(MysqlAutoIncrementSqlOptions {
                database_type,
                driver_profile,
                schema: None,
                table_name: "events".to_string(),
                value: "1".to_string(),
            })
            .is_err());
        }
    }

    #[test]
    fn drop_transport_supports_sequences_packages_and_package_bodies() {
        for (database, object_type, expected) in [
            ("oracle", "SEQUENCE", r#"DROP SEQUENCE "Mixed Owner"."My""Object";"#),
            ("oceanbase-oracle", "SEQUENCE", r#"DROP SEQUENCE "Mixed Owner"."My""Object";"#),
            ("dameng", "SEQUENCE", r#"DROP SEQUENCE "Mixed Owner"."My""Object";"#),
            ("postgres", "SEQUENCE", r#"DROP SEQUENCE "Mixed Owner"."My""Object";"#),
            ("kingbase", "SEQUENCE", r#"DROP SEQUENCE "Mixed Owner"."My""Object";"#),
            ("oracle", "PACKAGE", r#"DROP PACKAGE "Mixed Owner"."My""Object";"#),
            ("oracle", "PACKAGE_BODY", r#"DROP PACKAGE BODY "Mixed Owner"."My""Object";"#),
            ("oceanbase-oracle", "PACKAGE_BODY", r#"DROP PACKAGE BODY "Mixed Owner"."My""Object";"#),
            ("dameng", "PACKAGE", r#"DROP PACKAGE "Mixed Owner"."My""Object";"#),
            ("opengauss", "PACKAGE_BODY", r#"DROP PACKAGE BODY "Mixed Owner"."My""Object";"#),
            ("firebird", "PACKAGE_BODY", r#"DROP PACKAGE BODY "My""Object";"#),
        ] {
            let options: DropObjectSqlOptions = serde_json::from_value(serde_json::json!({
                "databaseType": database,
                "objectType": object_type,
                "schema": "Mixed Owner",
                "name": "My\"Object",
                "signature": "integer"
            }))
            .unwrap();
            assert!(!supports_object_rename(Some(DatabaseType::SqlServer), options.object_type));
            assert_eq!(build_drop_object_sql(options), expected, "{database} {object_type}");
        }
    }

    #[test]
    fn trigger_drop_transport_preserves_exact_identity_without_enabling_rename() {
        for database_type in ["oracle", "oceanbase-oracle", "dameng"] {
            let options: DropObjectSqlOptions = serde_json::from_value(serde_json::json!({
                "databaseType": database_type,
                "objectType": "TRIGGER",
                "schema": " Owner ",
                "name": " Tr\"igger ",
                "signature": "must_not_be_appended"
            }))
            .unwrap();
            let object_type = options.object_type;
            assert_eq!(build_drop_object_sql(options), "DROP TRIGGER \" Owner \".\" Tr\"\"igger \";");
            for rename_database in
                [DatabaseType::Oracle, DatabaseType::OceanbaseOracle, DatabaseType::Dameng, DatabaseType::SqlServer]
            {
                assert!(!supports_object_rename(Some(rename_database), object_type));
            }
        }
    }

    #[test]
    fn kingbase_drop_object_sql_preserves_routine_signature() {
        for (object_type, keyword) in
            [(DatabaseObjectType::Procedure, "PROCEDURE"), (DatabaseObjectType::Function, "FUNCTION")]
        {
            for signature in ["", "v integer", "v INOUT integer"] {
                assert_eq!(
                    build_drop_object_sql(DropObjectSqlOptions {
                        database_type: Some(DatabaseType::Kingbase),
                        object_type,
                        schema: Some("app".to_string()),
                        name: "run".to_string(),
                        signature: Some(signature.to_string()),
                        identifier_quote: None,
                    }),
                    format!("DROP {keyword} \"app\".\"run\"({signature});")
                );
            }
        }
    }

    #[test]
    fn db2_drop_function_sql_preserves_overload_signature_when_present() {
        assert_eq!(
            build_drop_object_sql(DropObjectSqlOptions {
                database_type: Some(DatabaseType::Db2),
                object_type: DatabaseObjectType::Function,
                schema: Some("APP".to_string()),
                name: "CALC_BONUS".to_string(),
                signature: None,
                identifier_quote: None,
            }),
            "DROP FUNCTION \"APP\".\"CALC_BONUS\";"
        );
        for (signature, expected) in [
            ("SPECIFIC:CALC_TAX_INT", "DROP SPECIFIC FUNCTION \"APP\".\"CALC_TAX_INT\";"),
            ("SPECIFIC:A\"B", "DROP SPECIFIC FUNCTION \"APP\".\"A\"\"B\";"),
            ("", "DROP FUNCTION \"APP\".\"CALC_TAX\"();"),
            ("INTEGER, VARCHAR", "DROP FUNCTION \"APP\".\"CALC_TAX\"(INTEGER, VARCHAR);"),
        ] {
            assert_eq!(
                build_drop_object_sql(DropObjectSqlOptions {
                    database_type: Some(DatabaseType::Db2),
                    object_type: DatabaseObjectType::Function,
                    schema: Some("APP".to_string()),
                    name: "CALC_TAX".to_string(),
                    signature: Some(signature.to_string()),
                    identifier_quote: None,
                }),
                expected
            );
        }
    }

    #[test]
    fn builds_drop_object_database_and_schema_sql() {
        assert_eq!(
            build_drop_object_sql(DropObjectSqlOptions {
                database_type: Some(DatabaseType::SqlServer),
                object_type: DatabaseObjectType::Procedure,
                schema: Some("dbo".to_string()),
                name: "refresh_cache".to_string(),
                signature: None,
                identifier_quote: None,
            }),
            "DROP PROCEDURE [dbo].[refresh_cache];"
        );
        assert_eq!(
            build_drop_object_sql(DropObjectSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                object_type: DatabaseObjectType::Function,
                schema: Some("public".to_string()),
                name: "calc".to_string(),
                signature: Some("integer, integer".to_string()),
                identifier_quote: None,
            }),
            "DROP FUNCTION \"public\".\"calc\"(integer, integer);"
        );
        for (database_type, object_type, expected) in [
            (DatabaseType::Oracle, DatabaseObjectType::Type, "DROP TYPE \"APP\".\"Mixed Type\";"),
            (DatabaseType::OceanbaseOracle, DatabaseObjectType::TypeBody, "DROP TYPE BODY \"APP\".\"Mixed Type\";"),
            (DatabaseType::Dameng, DatabaseObjectType::Type, "DROP TYPE \"APP\".\"Mixed Type\" RESTRICT;"),
            (DatabaseType::Dameng, DatabaseObjectType::TypeBody, "DROP TYPE BODY \"APP\".\"Mixed Type\" RESTRICT;"),
        ] {
            assert_eq!(
                build_drop_object_sql(DropObjectSqlOptions {
                    database_type: Some(database_type),
                    object_type,
                    schema: Some("APP".to_string()),
                    name: "Mixed Type".to_string(),
                    signature: None,
                    identifier_quote: None,
                }),
                expected,
            );
        }
        assert_eq!(
            build_drop_database_sql(DatabaseNameSqlOptions {
                database_type: Some(DatabaseType::Mysql),
                name: "app db".to_string(),
                identifier_quote: None,
                close_existing_connections: false,
            }),
            "DROP DATABASE `app db`;"
        );
        assert_eq!(
            build_create_schema_sql(SchemaNameSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                name: "analytics".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE SCHEMA \"analytics\";"
        );
        assert_eq!(
            build_create_schema_sql(SchemaNameSqlOptions {
                database_type: Some(DatabaseType::SqlServer),
                name: "analytics".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE SCHEMA [analytics];"
        );
        assert_eq!(
            build_create_schema_sql(SchemaNameSqlOptions {
                database_type: Some(DatabaseType::Dameng),
                name: "analytics".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE SCHEMA \"analytics\";"
        );
        assert_eq!(
            build_create_schema_sql(SchemaNameSqlOptions {
                database_type: Some(DatabaseType::Db2),
                name: "analytics".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "CREATE SCHEMA \"analytics\";"
        );
        assert!(build_create_schema_sql(SchemaNameSqlOptions {
            database_type: Some(DatabaseType::DuckDb),
            name: "analytics".to_string(),
            identifier_quote: None,
        })
        .unwrap_err()
        .contains("Creating schemas is not supported"));
        assert_eq!(
            build_drop_schema_sql(SchemaNameSqlOptions {
                database_type: Some(DatabaseType::Kwdb),
                name: "analytics".to_string(),
                identifier_quote: None,
            }),
            "DROP SCHEMA \"analytics\" CASCADE;"
        );
        assert_eq!(
            build_drop_schema_sql(SchemaNameSqlOptions {
                database_type: Some(DatabaseType::Dameng),
                name: "analytics".to_string(),
                identifier_quote: None,
            }),
            "DROP SCHEMA \"analytics\" CASCADE;"
        );
        assert_eq!(
            build_drop_schema_sql(SchemaNameSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                name: "analytics".to_string(),
                identifier_quote: None,
            }),
            "DROP SCHEMA \"analytics\" CASCADE;"
        );
        assert_eq!(
            build_drop_schema_sql(SchemaNameSqlOptions {
                database_type: Some(DatabaseType::Mysql),
                name: "analytics".to_string(),
                identifier_quote: None,
            }),
            "DROP SCHEMA `analytics`;"
        );
        assert_eq!(
            build_drop_schema_sql(SchemaNameSqlOptions {
                database_type: Some(DatabaseType::OceanbaseOracle),
                name: "analytics".to_string(),
                identifier_quote: None,
            }),
            "DROP USER \"analytics\" CASCADE;"
        );
        assert_eq!(
            build_drop_schema_sql(SchemaNameSqlOptions {
                database_type: Some(DatabaseType::OceanbaseOracle),
                name: "ana\"lytics".to_string(),
                identifier_quote: None,
            }),
            "DROP USER \"ana\"\"lytics\" CASCADE;"
        );
    }

    #[test]
    fn sqlserver_drop_database_evicts_other_sessions_only_when_asked() {
        assert_eq!(
            build_drop_database_sql(DatabaseNameSqlOptions {
                database_type: Some(DatabaseType::SqlServer),
                name: "app db".to_string(),
                identifier_quote: None,
                close_existing_connections: false,
            }),
            "DROP DATABASE [app db];"
        );
        assert_eq!(
            build_drop_database_sql(DatabaseNameSqlOptions {
                database_type: Some(DatabaseType::SqlServer),
                name: "app db".to_string(),
                identifier_quote: None,
                close_existing_connections: true,
            }),
            "USE [master];\n\
             ALTER DATABASE [app db] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n\
             DROP DATABASE [app db];"
        );
    }

    #[test]
    fn close_existing_connections_is_a_sqlserver_only_switch() {
        for database_type in [DatabaseType::Mysql, DatabaseType::Postgres, DatabaseType::Gaussdb] {
            let sql = build_drop_database_sql(DatabaseNameSqlOptions {
                database_type: Some(database_type),
                name: "app db".to_string(),
                identifier_quote: None,
                close_existing_connections: true,
            });
            assert!(!sql.contains("SINGLE_USER"), "{database_type:?} has no session eviction step: {sql}");
            assert!(!sql.contains("USE [master]"), "{database_type:?} keeps its plain statement: {sql}");
            assert_eq!(sql.lines().count(), 1, "{database_type:?} stays a single statement: {sql}");
        }
    }

    #[test]
    fn builds_type_execute_grants_with_database_native_identifier_quotes() {
        for database_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle, DatabaseType::Dameng] {
            assert_eq!(
                build_oracle_type_grant_sql(OracleTypeGrantSqlOptions {
                    database_type,
                    owner: "APP".into(),
                    type_name: "Mixed Type".into(),
                    grantee: "MIG_OTHER".into(),
                    privilege: "EXECUTE".into(),
                    grantable: true,
                })
                .unwrap(),
                "GRANT EXECUTE ON \"APP\".\"Mixed Type\" TO \"MIG_OTHER\" WITH GRANT OPTION;"
            );
        }
        assert!(build_oracle_type_grant_sql(OracleTypeGrantSqlOptions {
            database_type: DatabaseType::Mysql,
            owner: "APP".into(),
            type_name: "T".into(),
            grantee: "U".into(),
            privilege: "EXECUTE".into(),
            grantable: false,
        })
        .is_err());
        for privilege in ["DEBUG", "UNDER"] {
            let input = OracleTypeGrantSqlOptions {
                database_type: DatabaseType::Oracle,
                owner: "APP".into(),
                type_name: "T".into(),
                grantee: "PUBLIC".into(),
                privilege: privilege.into(),
                grantable: false,
            };
            assert_eq!(
                build_oracle_type_grant_sql(input.clone()).unwrap(),
                format!("GRANT {privilege} ON \"APP\".\"T\" TO PUBLIC;")
            );
            assert!(build_oracle_type_grant_sql(OracleTypeGrantSqlOptions {
                database_type: DatabaseType::Dameng,
                ..input
            })
            .is_err());
        }
        assert!(build_oracle_type_grant_sql(OracleTypeGrantSqlOptions {
            database_type: DatabaseType::Oracle,
            owner: "APP".into(),
            type_name: "T".into(),
            grantee: "USER".into(),
            privilege: "EXECUTE; DROP USER X".into(),
            grantable: false
        })
        .is_err());
    }

    #[test]
    fn builds_drop_table_child_object_sql() {
        assert_eq!(
            build_drop_table_child_object_sql(DropTableChildObjectSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                object_type: TableChildObjectType::Column,
                schema: Some("public".to_string()),
                table_name: "orders".to_string(),
                name: "status".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER TABLE \"public\".\"orders\" DROP COLUMN \"status\";"
        );
        assert_eq!(
            build_drop_table_child_object_sql(DropTableChildObjectSqlOptions {
                database_type: Some(DatabaseType::Mysql),
                object_type: TableChildObjectType::Index,
                schema: None,
                table_name: "orders".to_string(),
                name: "idx_orders_status".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "DROP INDEX `idx_orders_status` ON `orders`;"
        );
        assert_eq!(
            build_drop_table_child_object_sql(DropTableChildObjectSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                object_type: TableChildObjectType::Index,
                schema: Some("public".to_string()),
                table_name: "orders".to_string(),
                name: "idx_orders_status".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "DROP INDEX \"public\".\"idx_orders_status\";"
        );
        // Doris follows MySQL for index DDL: the index name must be paired with
        // its table, a bare `DROP INDEX <name>;` is rejected by the server.
        assert_eq!(
            build_drop_table_child_object_sql(DropTableChildObjectSqlOptions {
                database_type: Some(DatabaseType::Doris),
                object_type: TableChildObjectType::Index,
                schema: None,
                table_name: "orders".to_string(),
                name: "idx_orders_status".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "DROP INDEX `idx_orders_status` ON `orders`;"
        );
        assert_eq!(
            build_drop_table_child_object_sql(DropTableChildObjectSqlOptions {
                database_type: Some(DatabaseType::Sqlite),
                object_type: TableChildObjectType::Index,
                schema: Some("analytics".to_string()),
                table_name: "orders".to_string(),
                name: "idx_orders_status".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "DROP INDEX \"analytics\".\"idx_orders_status\";"
        );
        assert_eq!(
            build_drop_table_child_object_sql(DropTableChildObjectSqlOptions {
                database_type: Some(DatabaseType::Mysql),
                object_type: TableChildObjectType::ForeignKey,
                schema: None,
                table_name: "orders".to_string(),
                name: "fk_orders_user".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER TABLE `orders` DROP FOREIGN KEY `fk_orders_user`;"
        );
        assert_eq!(
            build_drop_table_child_object_sql(DropTableChildObjectSqlOptions {
                database_type: Some(DatabaseType::SqlServer),
                object_type: TableChildObjectType::ForeignKey,
                schema: Some("dbo".to_string()),
                table_name: "orders".to_string(),
                name: "fk_orders_user".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER TABLE [dbo].[orders] DROP CONSTRAINT [fk_orders_user];"
        );
        assert_eq!(
            build_drop_table_child_object_sql(DropTableChildObjectSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                object_type: TableChildObjectType::Trigger,
                schema: Some("public".to_string()),
                table_name: "orders".to_string(),
                name: "orders_audit".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "DROP TRIGGER \"orders_audit\" ON \"public\".\"orders\";"
        );

        assert_eq!(
            build_drop_table_child_object_sql(DropTableChildObjectSqlOptions {
                database_type: Some(DatabaseType::Questdb),
                object_type: TableChildObjectType::Column,
                schema: Some("public".to_string()),
                table_name: "orders".to_string(),
                name: "status".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER TABLE `orders` DROP COLUMN `status`;"
        );
    }

    #[test]
    fn sqlserver_clone_preserves_unicode_comments_with_quoted_object_names() {
        let sql = build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
            database_type: Some(DatabaseType::SqlServer),
            schema: Some("业务]".to_string()),
            source_name: "source".to_string(),
            target_name: "副本]".to_string(),
            table_comment: Some("  表 O'Brien;\n注释  ".to_string()),
            column_comments: vec![
                DuplicateTableColumnComment {
                    name: "value' field]".to_string(),
                    comment: "  字段 O'Brien  ".to_string(),
                },
                DuplicateTableColumnComment { name: "empty".to_string(), comment: " \t\n ".to_string() },
            ],
            primary_key_columns: vec!["id".to_string()],
            primary_key_constraint_name: Some("PK_copy".to_string()),
            identifier_quote: None,
        });
        let statements = crate::sql::split_sql_statements_for_database(&sql, DatabaseType::SqlServer);
        assert_eq!(statements.len(), 4);
        assert_eq!(statements[0], "SELECT TOP 0 * INTO [业务]]].[副本]]] FROM [业务]]].[source]");
        assert!(statements[1].contains("PRIMARY KEY ([id])"));
        assert!(statements[2].contains("@value=N'  表 O''Brien;\n注释  '"));
        assert!(statements[2].contains("@level0name=N'业务]'"));
        assert!(statements[2].contains("@level1name=N'副本]'"));
        assert!(statements[3].contains("@level2name=N'value'' field]'"));
        assert!(statements[3].contains("@value=N'  字段 O''Brien  '"));
        assert!(statements[2..].iter().all(|statement| statement.starts_with("EXEC sys.sp_addextendedproperty")));
    }

    #[test]
    fn sqlserver_clone_column_only_comments_use_default_schema() {
        let sql = build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
            database_type: Some(DatabaseType::SqlServer),
            schema: None,
            source_name: "source".to_string(),
            target_name: "copy".to_string(),
            table_comment: None,
            column_comments: vec![DuplicateTableColumnComment {
                name: "id".to_string(), comment: "编号".to_string()
            }],
            primary_key_columns: vec![],
            primary_key_constraint_name: None,
            identifier_quote: None,
        });
        assert_eq!(crate::sql::split_sql_statements_for_database(&sql, DatabaseType::SqlServer).len(), 2);
        assert!(sql.contains("@level0name=N'dbo'"));
        assert!(sql.contains("@level2name=N'id'"));
    }

    #[test]
    fn duplicate_table_structure_vastbase_preserves_table_and_column_comments() {
        let sql = build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
            database_type: Some(DatabaseType::Vastbase),
            schema: Some("业\"务".to_string()),
            source_name: "订\"单".to_string(),
            target_name: "订\"单_副本".to_string(),
            table_comment: Some("  客户's;订单  ".to_string()),
            column_comments: vec![
                DuplicateTableColumnComment { name: "备\"注".to_string(), comment: "用户's;备注".to_string() },
                DuplicateTableColumnComment {
                    name: "路径".to_string(), comment: "C:\\订单\n明细\t'".to_string()
                },
                DuplicateTableColumnComment { name: "空".to_string(), comment: String::new() },
                DuplicateTableColumnComment { name: "空白".to_string(), comment: " \t\n ".to_string() },
            ],
            primary_key_columns: vec!["编号".to_string()],
            primary_key_constraint_name: Some("PK_副本".to_string()),
            identifier_quote: Some("\"".to_string()),
        });
        let expected_statements = vec![
            "CREATE TABLE \"业\"\"务\".\"订\"\"单_副本\" (LIKE \"业\"\"务\".\"订\"\"单\" INCLUDING ALL)",
            "COMMENT ON TABLE \"业\"\"务\".\"订\"\"单_副本\" IS '  客户''s;订单  '",
            "COMMENT ON COLUMN \"业\"\"务\".\"订\"\"单_副本\".\"备\"\"注\" IS '用户''s;备注'",
            "COMMENT ON COLUMN \"业\"\"务\".\"订\"\"单_副本\".\"路径\" IS E'C:\\\\订单\\n明细\\t\\''",
        ];
        assert_eq!(sql, format!("{};", expected_statements.join(";\n")));
        assert_eq!(crate::sql::split_sql_statements_for_database(&sql, DatabaseType::Vastbase), expected_statements);
    }

    #[test]
    fn duplicate_table_structure_vastbase_keeps_constraints_and_indexes() {
        // Regression for t8y2/dbx#10345: Vastbase G100 used to clone through
        // `CREATE TABLE ... AS SELECT ... WHERE 1=0`, which silently dropped the primary key,
        // unique constraints and secondary indexes. `LIKE ... INCLUDING ALL` copies all of them
        // (verified against a live Vastbase G100 3.0.9 instance).
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Vastbase),
                schema: Some("public".to_string()),
                source_name: "orders".to_string(),
                target_name: "orders_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec!["id".to_string()],
                primary_key_constraint_name: Some("orders_copy_pkey".to_string()),
                identifier_quote: Some("\"".to_string()),
            }),
            "CREATE TABLE \"public\".\"orders_copy\" (LIKE \"public\".\"orders\" INCLUDING ALL);"
        );
    }

    #[test]
    fn duplicate_table_structure_vastbase_comments_are_independent_and_optional() {
        for table_comment in [None, Some(""), Some(" \t\n "), Some("表注释"), Some("路径\\'\n归档")] {
            for column_comment in [None, Some(""), Some(" \t\n "), Some("字段注释")] {
                for schema in [None, Some("")] {
                    let sql = build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                        database_type: Some(DatabaseType::Vastbase),
                        schema: schema.map(str::to_string),
                        source_name: "source".to_string(),
                        target_name: "copy".to_string(),
                        table_comment: table_comment.map(str::to_string),
                        column_comments: column_comment
                            .map(|comment| DuplicateTableColumnComment {
                                name: "note".to_string(),
                                comment: comment.to_string(),
                            })
                            .into_iter()
                            .collect(),
                        primary_key_columns: vec![],
                        primary_key_constraint_name: None,
                        identifier_quote: None,
                    });
                    let mut expected = "CREATE TABLE \"copy\" (LIKE \"source\" INCLUDING ALL);".to_string();
                    match table_comment {
                        Some("表注释") => expected.push_str("\nCOMMENT ON TABLE \"copy\" IS '表注释';"),
                        Some("路径\\'\n归档") => {
                            expected.push_str("\nCOMMENT ON TABLE \"copy\" IS E'路径\\\\\\'\\n归档';")
                        }
                        _ => {}
                    }
                    if column_comment == Some("字段注释") {
                        expected.push_str("\nCOMMENT ON COLUMN \"copy\".\"note\" IS '字段注释';");
                    }
                    assert_eq!(sql, expected);
                }
            }
        }
    }

    #[test]
    fn duplicate_table_structure_oscar_includes_table_and_column_comments() {
        let sql = build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
            database_type: Some(DatabaseType::Oscar),
            schema: Some("SYSDBA".to_string()),
            source_name: "USERS".to_string(),
            target_name: "USERS_COPY".to_string(),
            table_comment: Some("用户表'测试".to_string()),
            column_comments: vec![
                DuplicateTableColumnComment { name: "NAME".to_string(), comment: "姓名'测试".to_string() },
                DuplicateTableColumnComment { name: "AGE".to_string(), comment: "年龄".to_string() },
                DuplicateTableColumnComment { name: "EMPTY".to_string(), comment: " \t\n".to_string() },
            ],
            primary_key_columns: vec![],
            primary_key_constraint_name: None,
            identifier_quote: Some("\"".to_string()),
        });
        let expected_statements = vec![
            "CREATE TABLE \"SYSDBA\".\"USERS_COPY\" AS SELECT * FROM \"SYSDBA\".\"USERS\" WHERE 1=0",
            "COMMENT ON TABLE \"SYSDBA\".\"USERS_COPY\" IS '用户表''测试'",
            "COMMENT ON COLUMN \"SYSDBA\".\"USERS_COPY\".\"NAME\" IS '姓名''测试'",
            "COMMENT ON COLUMN \"SYSDBA\".\"USERS_COPY\".\"AGE\" IS '年龄'",
        ];
        assert_eq!(sql, format!("{};", expected_statements.join(";\n")));
        assert_eq!(crate::sql::split_sql_statements_for_database(&sql, DatabaseType::Oscar), expected_statements);

        // Control chars / backslashes must keep standard '' escaping for Oscar (no Postgres E'...' literals).
        let oscar_escape_sql = build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
            database_type: Some(DatabaseType::Oscar),
            schema: Some("SYSDBA".to_string()),
            source_name: "ORDERS".to_string(),
            target_name: "ORDERS_COPY".to_string(),
            table_comment: Some("line1\\path\nline2".to_string()),
            column_comments: vec![DuplicateTableColumnComment {
                name: "PATH".to_string(),
                comment: "C:\\data\t'file'".to_string(),
            }],
            primary_key_columns: vec![],
            primary_key_constraint_name: None,
            identifier_quote: None,
        });
        assert_eq!(
            oscar_escape_sql,
            "CREATE TABLE \"SYSDBA\".\"ORDERS_COPY\" AS SELECT * FROM \"SYSDBA\".\"ORDERS\" WHERE 1=0;\nCOMMENT ON TABLE \"SYSDBA\".\"ORDERS_COPY\" IS 'line1\\path\nline2';\nCOMMENT ON COLUMN \"SYSDBA\".\"ORDERS_COPY\".\"PATH\" IS 'C:\\data\t''file''';"
        );
    }

    #[test]
    fn duplicate_table_structure_comments_follow_dialect_support() {
        for (database_type, expected) in [
            (
                Some(DatabaseType::Postgres),
                "CREATE TABLE \"copy\" (LIKE \"source\" INCLUDING ALL);\nCOMMENT ON TABLE \"copy\" IS '表注释';",
            ),
            (Some(DatabaseType::Mysql), "CREATE TABLE `copy` LIKE `source`;"),
            (Some(DatabaseType::Highgo), "CREATE TABLE \"copy\" AS SELECT * FROM \"source\" WHERE 1=0;"),
            (
                Some(DatabaseType::Kingbase),
                "CREATE TABLE \"copy\" AS SELECT * FROM \"source\" WHERE 1=0;\nCOMMENT ON TABLE \"copy\" IS '表注释';\nCOMMENT ON COLUMN \"copy\".\"note\" IS '字段注释';",
            ),
            (Some(DatabaseType::DuckDb), "CREATE TABLE \"copy\" AS SELECT * FROM \"source\" WHERE 1=0;"),
            (None, "CREATE TABLE \"copy\" AS SELECT * FROM \"source\" WHERE 1=0;"),
        ] {
            assert_eq!(
                build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                    database_type,
                    schema: None,
                    source_name: "source".to_string(),
                    target_name: "copy".to_string(),
                    table_comment: Some("表注释".to_string()),
                    column_comments: vec![DuplicateTableColumnComment {
                        name: "note".to_string(),
                        comment: "字段注释".to_string(),
                    }],
                    primary_key_columns: vec![],
                    primary_key_constraint_name: None,
                    identifier_quote: None,
                }),
                expected,
                "{database_type:?}"
            );
        }
    }

    #[test]
    fn kingbase_mysql_clone_and_paste_use_connection_quotes() {
        let structure = build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
            database_type: Some(DatabaseType::Kingbase),
            schema: Some("app".to_string()),
            source_name: "order".to_string(),
            target_name: "order`copy".to_string(),
            table_comment: Some("Customer's orders".to_string()),
            column_comments: vec![DuplicateTableColumnComment {
                name: "item`note".to_string(),
                comment: "Item note".to_string(),
            }],
            primary_key_columns: vec![],
            primary_key_constraint_name: None,
            identifier_quote: Some("`".to_string()),
        });
        assert_eq!(
            structure,
            "CREATE TABLE `app`.`order``copy` AS SELECT * FROM `app`.`order` WHERE 1=0;\nCOMMENT ON TABLE `app`.`order``copy` IS 'Customer''s orders';\nCOMMENT ON COLUMN `app`.`order``copy`.`item``note` IS 'Item note';"
        );

        for normalize_new_target_name in [true, false] {
            let copy = build_copy_table_data_sql(CopyTableDataSqlOptions {
                database_type: Some(DatabaseType::Kingbase),
                schema: Some("app".to_string()),
                source_name: "order".to_string(),
                target_name: "order`copy".to_string(),
                columns: Some(vec!["item`note".to_string()]),
                postgres_overriding_system_value: false,
                sqlserver_identity_insert: false,
                dameng_identity_insert: false,
                normalize_new_target_name,
                identifier_quote: Some("`".to_string()),
            });
            assert_eq!(copy, "INSERT INTO `app`.`order``copy` (`item``note`) SELECT `item``note` FROM `app`.`order`;");
        }
    }

    #[test]
    fn duplicate_table_structure_saphana_uses_like_instead_of_ctas() {
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::SapHana),
                schema: Some("APP".to_string()),
                source_name: "orders".to_string(),
                target_name: "orders_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE \"APP\".\"orders_copy\" LIKE \"APP\".\"orders\";"
        );
    }

    #[test]
    fn copy_table_data_vastbase_keeps_insert_and_target_quoting() {
        for normalize_new_target_name in [false, true] {
            for columns in [None, Some(vec![]), Some(vec!["编\"号".to_string(), "备注".to_string()])] {
                let expected = if columns.as_ref().is_some_and(|columns| !columns.is_empty()) {
                    "INSERT INTO \"业\"\"务\".\"订\"\"单_副本\" (\"编\"\"号\", \"备注\") SELECT \"编\"\"号\", \"备注\" FROM \"业\"\"务\".\"订\"\"单\";"
                } else {
                    "INSERT INTO \"业\"\"务\".\"订\"\"单_副本\" SELECT * FROM \"业\"\"务\".\"订\"\"单\";"
                };
                assert_eq!(
                    build_copy_table_data_sql(CopyTableDataSqlOptions {
                        database_type: Some(DatabaseType::Vastbase),
                        schema: Some("业\"务".to_string()),
                        source_name: "订\"单".to_string(),
                        target_name: "订\"单_副本".to_string(),
                        columns,
                        postgres_overriding_system_value: false,
                        sqlserver_identity_insert: false,
                        dameng_identity_insert: false,
                        normalize_new_target_name,
                        identifier_quote: Some("\"".to_string()),
                    }),
                    expected
                );
            }
        }
    }

    #[test]
    fn duplicate_table_structure_uses_boolean_false_predicate_for_pg_family_fallbacks() {
        // Regression for #9950: the generic fallback used `WHERE 0`. PostgreSQL-family
        // engines require a boolean there, so cloning a HighGo/Kingbase table failed with
        // "argument of WHERE must be type boolean, not type integer". Vastbase now clones
        // through `LIKE ... INCLUDING ALL` (t8y2/dbx#10345) and no longer hits this branch.
        for database_type in [DatabaseType::Highgo, DatabaseType::Kingbase, DatabaseType::DuckDb, DatabaseType::Sqlite]
        {
            assert_eq!(
                build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                    database_type: Some(database_type),
                    schema: Some("public".to_string()),
                    source_name: "users".to_string(),
                    target_name: "users_copy".to_string(),
                    table_comment: None,
                    column_comments: vec![],
                    primary_key_columns: vec![],
                    primary_key_constraint_name: None,
                    identifier_quote: None,
                }),
                "CREATE TABLE \"public\".\"users_copy\" AS SELECT * FROM \"public\".\"users\" WHERE 1=0;",
                "{database_type:?}"
            );
        }
        // MySQL keeps the LIKE form, so the shared fallback must not have swallowed it.
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Mysql),
                schema: None,
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE `users_copy` LIKE `users`;"
        );
    }

    #[test]
    fn builds_duplicate_table_structure_sql() {
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Mysql),
                schema: None,
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE `users_copy` LIKE `users`;"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                schema: Some("public".to_string()),
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE \"public\".\"users_copy\" (LIKE \"public\".\"users\" INCLUDING ALL);"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Impala),
                schema: Some("dbx_demo".to_string()),
                source_name: "connection_test".to_string(),
                target_name: "connection_test_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE `dbx_demo`.`connection_test_copy` LIKE `dbx_demo`.`connection_test`;"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Kyuubi),
                schema: Some("dbx_demo".to_string()),
                source_name: "orders".to_string(),
                target_name: "orders_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE `dbx_demo`.`orders_copy` LIKE `dbx_demo`.`orders`;"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                schema: Some("public".to_string()),
                source_name: "customer_orders".to_string(),
                target_name: "customer_orders_copy".to_string(),
                table_comment: Some("  Customer's orders; archive  ".to_string()),
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE \"public\".\"customer_orders_copy\" (LIKE \"public\".\"customer_orders\" INCLUDING ALL);\nCOMMENT ON TABLE \"public\".\"customer_orders_copy\" IS '  Customer''s orders; archive  ';"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Kwdb),
                schema: Some("public".to_string()),
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE \"public\".\"users_copy\" (LIKE \"public\".\"users\" INCLUDING ALL);"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::SqlServer),
                schema: Some("dbo".to_string()),
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "SELECT TOP 0 * INTO [dbo].[users_copy] FROM [dbo].[users];"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Oracle),
                schema: Some("HR".to_string()),
                source_name: "USERS".to_string(),
                target_name: "USERS_COPY".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE \"HR\".USERS_COPY AS SELECT * FROM \"HR\".\"USERS\" WHERE 1=0"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::SqlServer),
                schema: Some("dbo".to_string()),
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "SELECT TOP 0 * INTO [dbo].[users_copy] FROM [dbo].[users];"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::SqlServer),
                schema: None,
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec!["id".to_string(), "seq no".to_string()],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "SELECT TOP 0 * INTO [users_copy] FROM [users];\nALTER TABLE [users_copy] ADD CONSTRAINT [PK_users_copy] PRIMARY KEY ([id], [seq no]);"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::SqlServer),
                schema: None,
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec!["id".to_string()],
                primary_key_constraint_name: Some("PK_users_copy_2".to_string()),
                identifier_quote: None,
            }),
            "SELECT TOP 0 * INTO [users_copy] FROM [users];\nALTER TABLE [users_copy] ADD CONSTRAINT [PK_users_copy_2] PRIMARY KEY ([id]);"
        );
        let dameng_sql = build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
            database_type: Some(DatabaseType::Dameng),
            schema: Some("APP".to_string()),
            source_name: "USERS".to_string(),
            target_name: "users_copy".to_string(),
            table_comment: Some("测试'克隆".to_string()),
            column_comments: vec![
                DuplicateTableColumnComment {
                    name: "DISPLAY\"NAME".to_string(),
                    comment: "  Owner's; display name".to_string(),
                },
                DuplicateTableColumnComment { name: "STATUS".to_string(), comment: "active  ".to_string() },
                DuplicateTableColumnComment { name: "EMPTY".to_string(), comment: " \t\n".to_string() },
            ],
            primary_key_columns: vec![],
            primary_key_constraint_name: None,
            identifier_quote: None,
        });
        assert_eq!(
            dameng_sql,
            "CREATE TABLE \"APP\".\"users_copy\" AS SELECT * FROM \"APP\".\"USERS\" WHERE 1=0;\nCOMMENT ON TABLE \"APP\".\"users_copy\" IS '测试''克隆';\nCOMMENT ON COLUMN \"APP\".\"users_copy\".\"DISPLAY\"\"NAME\" IS '  Owner''s; display name';\nCOMMENT ON COLUMN \"APP\".\"users_copy\".\"STATUS\" IS 'active  ';"
        );
        assert_eq!(
            crate::sql::split_sql_statements_for_database(&dameng_sql, DatabaseType::Dameng),
            vec![
                "CREATE TABLE \"APP\".\"users_copy\" AS SELECT * FROM \"APP\".\"USERS\" WHERE 1=0".to_string(),
                "COMMENT ON TABLE \"APP\".\"users_copy\" IS '测试''克隆'".to_string(),
                "COMMENT ON COLUMN \"APP\".\"users_copy\".\"DISPLAY\"\"NAME\" IS '  Owner''s; display name'"
                    .to_string(),
                "COMMENT ON COLUMN \"APP\".\"users_copy\".\"STATUS\" IS 'active  '".to_string(),
            ]
        );
        // Control chars / backslashes must not switch Dameng to Postgres E'...' literals.
        let dameng_escape_sql = build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
            database_type: Some(DatabaseType::Dameng),
            schema: Some("APP".to_string()),
            source_name: "USERS".to_string(),
            target_name: "users_copy".to_string(),
            table_comment: Some("line1\\path\nline2".to_string()),
            column_comments: vec![],
            primary_key_columns: vec![],
            primary_key_constraint_name: None,
            identifier_quote: None,
        });
        assert_eq!(
            dameng_escape_sql,
            "CREATE TABLE \"APP\".\"users_copy\" AS SELECT * FROM \"APP\".\"USERS\" WHERE 1=0;\nCOMMENT ON TABLE \"APP\".\"users_copy\" IS 'line1\\path\nline2';"
        );
        assert!(!dameng_escape_sql.contains("E'"));
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Dameng),
                schema: Some("APP".to_string()),
                source_name: "USERS".to_string(),
                target_name: "UsersCopy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE \"APP\".\"UsersCopy\" AS SELECT * FROM \"APP\".\"USERS\" WHERE 1=0"
        );
        for database_type in [
            DatabaseType::Postgres,
            DatabaseType::Redshift,
            DatabaseType::Gaussdb,
            DatabaseType::Kwdb,
            DatabaseType::OpenGauss,
        ] {
            let sql = build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(database_type),
                schema: Some("public".to_string()),
                source_name: "source".to_string(),
                target_name: "copy".to_string(),
                table_comment: Some("owner\\'s; archive".to_string()),
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            });
            let expected_literal = if database_type == DatabaseType::Redshift {
                "'owner\\\\\\'s; archive'"
            } else {
                "E'owner\\\\\\'s; archive'"
            };
            assert!(sql.ends_with(&format!("COMMENT ON TABLE \"public\".\"copy\" IS {expected_literal};")));
            assert_eq!(
                crate::sql::split_sql_statements_for_database(&sql, database_type),
                vec![
                    "CREATE TABLE \"public\".\"copy\" (LIKE \"public\".\"source\" INCLUDING ALL)".to_string(),
                    format!("COMMENT ON TABLE \"public\".\"copy\" IS {expected_literal}"),
                ]
            );
        }
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Iris),
                schema: Some("SQLUSER".to_string()),
                source_name: "tb_a".to_string(),
                target_name: "tb_a_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE \"SQLUSER\".\"tb_a_copy\" AS SELECT * FROM \"SQLUSER\".\"tb_a\" WHERE 1=0"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Questdb),
                schema: None,
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                table_comment: Some("ignored by QuestDB".to_string()),
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE `users_copy` (LIKE `users`);"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Db2),
                schema: Some("DB2INST1".to_string()),
                source_name: "orders".to_string(),
                target_name: "orders_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE \"DB2INST1\".\"orders_copy\" AS (SELECT * FROM \"DB2INST1\".\"orders\") WITH NO DATA;"
        );
        assert_eq!(
            build_duplicate_table_structure_sql(DuplicateTableStructureSqlOptions {
                database_type: Some(DatabaseType::Db2),
                schema: None,
                source_name: "a\"b".to_string(),
                target_name: "a\"b_copy".to_string(),
                table_comment: None,
                column_comments: vec![],
                primary_key_columns: vec![],
                primary_key_constraint_name: None,
                identifier_quote: None,
            }),
            "CREATE TABLE \"a\"\"b_copy\" AS (SELECT * FROM \"a\"\"b\") WITH NO DATA;"
        );
    }

    #[test]
    fn builds_copy_table_data_sql() {
        assert_eq!(
            build_copy_table_data_sql(CopyTableDataSqlOptions {
                database_type: Some(DatabaseType::Sqlite),
                schema: None,
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                columns: None,
                postgres_overriding_system_value: false,
                sqlserver_identity_insert: false,
                dameng_identity_insert: false,
                normalize_new_target_name: false,
                identifier_quote: None,
            }),
            "INSERT INTO \"users_copy\" SELECT * FROM \"users\";"
        );
        assert_eq!(
            build_copy_table_data_sql(CopyTableDataSqlOptions {
                database_type: Some(DatabaseType::Mysql),
                schema: None,
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                columns: Some(vec!["id".to_string(), "name".to_string()]),
                postgres_overriding_system_value: false,
                sqlserver_identity_insert: false,
                dameng_identity_insert: false,
                normalize_new_target_name: false,
                identifier_quote: None,
            }),
            "INSERT INTO `users_copy` (`id`, `name`) SELECT `id`, `name` FROM `users`;"
        );
        assert_eq!(
            build_copy_table_data_sql(CopyTableDataSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                schema: Some("public".to_string()),
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                columns: Some(vec!["id".to_string(), "name".to_string()]),
                postgres_overriding_system_value: true,
                sqlserver_identity_insert: false,
            dameng_identity_insert: false,
                normalize_new_target_name: false,
                identifier_quote: None,
            }),
            "INSERT INTO \"public\".\"users_copy\" (\"id\", \"name\") OVERRIDING SYSTEM VALUE SELECT \"id\", \"name\" FROM \"public\".\"users\";"
        );
        assert_eq!(
            build_copy_table_data_sql(CopyTableDataSqlOptions {
                database_type: Some(DatabaseType::SqlServer),
                schema: Some("dbo".to_string()),
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                columns: Some(vec!["id".to_string(), "name".to_string()]),
                postgres_overriding_system_value: false,
                sqlserver_identity_insert: true,
            dameng_identity_insert: false,
                normalize_new_target_name: false,
                identifier_quote: None,
            }),
            "SET IDENTITY_INSERT [dbo].[users_copy] ON;\nINSERT INTO [dbo].[users_copy] ([id], [name]) SELECT [id], [name] FROM [dbo].[users];\nSET IDENTITY_INSERT [dbo].[users_copy] OFF;"
        );
        {
            let dameng = build_copy_table_data_sql(CopyTableDataSqlOptions {
                database_type: Some(DatabaseType::Dameng),
                schema: Some("DCSS".to_string()),
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                columns: Some(vec!["id".to_string(), "name".to_string()]),
                postgres_overriding_system_value: false,
                sqlserver_identity_insert: false,
                dameng_identity_insert: true,
                normalize_new_target_name: false,
                identifier_quote: None,
            });
            assert!(dameng.starts_with("SET IDENTITY_INSERT "), "dameng copy should enable identity insert: {dameng}");
            assert!(dameng.ends_with("OFF;"), "dameng copy should disable identity insert: {dameng}");
            assert!(
                dameng.contains("INSERT INTO ") && dameng.contains(" SELECT "),
                "dameng copy should carry an INSERT..SELECT: {dameng}"
            );
            // Dameng rejects assigning an identity column unless a column list is specified.
            assert!(
                dameng.contains("(\"id\", \"name\")")
                    || dameng.contains("(`id`, `name`)")
                    || dameng.contains("(id, name)")
                    || dameng.contains("([id], [name])"),
                "dameng copy must use an explicit column list: {dameng}"
            );
        }
        assert_eq!(
            build_copy_table_data_sql(CopyTableDataSqlOptions {
                database_type: Some(DatabaseType::Dameng),
                schema: Some("APP".to_string()),
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                columns: None,
                postgres_overriding_system_value: false,
                sqlserver_identity_insert: false,
                dameng_identity_insert: false,
                normalize_new_target_name: true,
                identifier_quote: None,
            }),
            "INSERT INTO \"APP\".\"users_copy\" SELECT * FROM \"APP\".\"users\";"
        );
        assert_eq!(
            build_copy_table_data_sql(CopyTableDataSqlOptions {
                database_type: Some(DatabaseType::Dameng),
                schema: Some("APP".to_string()),
                source_name: "users".to_string(),
                target_name: "users_copy".to_string(),
                columns: None,
                postgres_overriding_system_value: false,
                sqlserver_identity_insert: false,
                dameng_identity_insert: false,
                normalize_new_target_name: false,
                identifier_quote: None,
            }),
            "INSERT INTO \"APP\".\"users_copy\" SELECT * FROM \"APP\".\"users\";"
        );
        assert_eq!(
            build_copy_table_data_sql(CopyTableDataSqlOptions {
                database_type: Some(DatabaseType::Oracle),
                schema: Some("APP".to_string()),
                source_name: "orders".to_string(),
                target_name: "orders_copy".to_string(),
                columns: Some(vec!["user_id".to_string(), "userName".to_string(), "order total".to_string()]),
                postgres_overriding_system_value: false,
                sqlserver_identity_insert: false,
            dameng_identity_insert: false,
                normalize_new_target_name: true,
                identifier_quote: None,
            }),
            "INSERT INTO \"APP\".orders_copy (user_id, userName, \"order total\") SELECT \"user_id\", \"userName\", \"order total\" FROM \"APP\".\"orders\";"
        );
        assert_eq!(
            build_copy_table_data_sql(CopyTableDataSqlOptions {
                database_type: Some(DatabaseType::Oracle),
                schema: Some("APP".to_string()),
                source_name: "orders".to_string(),
                target_name: "orders_copy".to_string(),
                columns: Some(vec!["user_id".to_string()]),
                postgres_overriding_system_value: false,
                sqlserver_identity_insert: false,
                dameng_identity_insert: false,
                normalize_new_target_name: false,
                identifier_quote: None,
            }),
            "INSERT INTO \"APP\".\"orders_copy\" (\"user_id\") SELECT \"user_id\" FROM \"APP\".\"orders\";"
        );
    }

    #[test]
    fn oracle_clone_data_copy_matches_unquoted_create_identifiers() {
        // Clone-with-data regression: a lowercase user-typed target and quoted-lowercase source
        // columns. The clone DDL creates plain identifiers unquoted (Oracle stores them folded),
        // so the data-copy INSERT must reference the created spellings while the SELECT keeps
        // the exact quoted spelling of the existing source.
        let column = |name: &str| crate::table_structure_sql::EditableStructureColumn {
            id: name.to_string(),
            name: name.to_string(),
            data_type: "NUMBER".to_string(),
            is_nullable: true,
            default_value: String::new(),
            comment: String::new(),
            is_primary_key: false,
            extra: None,
            original: None,
            original_position: None,
            marked_for_drop: false,
            character_set: String::new(),
            collation: String::new(),
        };
        let create =
            crate::table_structure_sql::build_create_table_sql(crate::table_structure_sql::TableStructureSqlOptions {
                database_type: Some(DatabaseType::Oracle),
                driver_profile: None,
                schema: Some("APP".to_string()),
                table_name: "orders_copy".to_string(),
                columns: vec![column("user_id"), column("userName")],
                indexes: Vec::new(),
                foreign_keys: Vec::new(),
                triggers: Vec::new(),
                table_comment: None,
                original_table_comment: None,
                original_mysql_engine: None,
                mysql_engine: None,
                mysql_auto_increment_value: None,
                transwarp_create: None,
                partitioned: false,
                foreign_table: false,
                table_type: None,
                is_gaussdb_m_mode: false,
                identifier_quote: None,
                table_collation: None,
                primary_key_name: None,
                primary_key_columns: None,
                primary_key_change: None,
                oracle_foreign_key_changes: None,
                oracle_constraint_changes: None,
            });
        assert_eq!(create.warnings, Vec::<String>::new());
        assert_eq!(
            create.statements[0],
            "CREATE TABLE \"APP\".orders_copy (\n  user_id NUMBER,\n  userName NUMBER\n);"
        );

        let copy = build_copy_table_data_sql(CopyTableDataSqlOptions {
            database_type: Some(DatabaseType::Oracle),
            schema: Some("APP".to_string()),
            source_name: "orders".to_string(),
            target_name: "orders_copy".to_string(),
            columns: Some(vec!["user_id".to_string(), "userName".to_string()]),
            postgres_overriding_system_value: false,
            sqlserver_identity_insert: false,
            dameng_identity_insert: false,
            normalize_new_target_name: true,
            identifier_quote: None,
        });
        assert_eq!(
            copy,
            "INSERT INTO \"APP\".orders_copy (user_id, userName) SELECT \"user_id\", \"userName\" FROM \"APP\".\"orders\";"
        );
    }

    #[test]
    fn builds_starrocks_table_rename_sql() {
        let database_type = Some(DatabaseType::StarRocks);
        assert!(supports_object_rename(database_type, DatabaseObjectType::Table));
        for (old_name, new_name, expected) in [
            ("users", "app_users", "ALTER TABLE `users` RENAME `app_users`;"),
            ("user`name", "new`name", "ALTER TABLE `user``name` RENAME `new``name`;"),
        ] {
            assert_eq!(
                build_rename_object_sql(RenameObjectSqlOptions {
                    database_type,
                    object_type: DatabaseObjectType::Table,
                    schema: None,
                    old_name: old_name.to_string(),
                    new_name: new_name.to_string(),
                    identifier_quote: None,
                })
                .unwrap(),
                expected
            );
        }
        for object_type in [
            DatabaseObjectType::View,
            DatabaseObjectType::MaterializedView,
            DatabaseObjectType::Procedure,
            DatabaseObjectType::Function,
            DatabaseObjectType::Event,
        ] {
            assert!(!supports_object_rename(database_type, object_type));
            assert!(build_rename_object_sql(RenameObjectSqlOptions {
                database_type,
                object_type,
                schema: None,
                old_name: "old_name".to_string(),
                new_name: "new_name".to_string(),
                identifier_quote: None,
            })
            .is_err());
        }
    }

    #[test]
    fn builds_saphana_table_rename_sql() {
        let options = RenameObjectSqlOptions {
            database_type: Some(DatabaseType::SapHana),
            object_type: DatabaseObjectType::Table,
            schema: Some("APP".to_string()),
            old_name: "orders".to_string(),
            new_name: "orders_copy".to_string(),
            identifier_quote: None,
        };
        assert!(supports_object_rename(options.database_type, options.object_type));
        assert_eq!(
            build_rename_object_sql(options).unwrap(),
            "RENAME TABLE \"APP\".\"orders\" TO \"APP\".\"orders_copy\";"
        );
    }

    #[test]
    fn builds_mysql_table_and_view_rename_sql() {
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::Mysql),
                object_type: DatabaseObjectType::Table,
                schema: None,
                old_name: "users".to_string(),
                new_name: "app users".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "RENAME TABLE `users` TO `app users`;"
        );
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::Goldendb),
                object_type: DatabaseObjectType::View,
                schema: None,
                old_name: "active_users".to_string(),
                new_name: "enabled_users".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "RENAME TABLE `active_users` TO `enabled_users`;"
        );
    }

    #[test]
    fn builds_sqlite_protocol_table_rename_sql() {
        for database_type in
            [DatabaseType::Sqlite, DatabaseType::Rqlite, DatabaseType::Turso, DatabaseType::CloudflareD1]
        {
            let expected = if database_type == DatabaseType::Sqlite {
                "ALTER TABLE \"main\".\"users\" RENAME TO \"app users\";"
            } else {
                "ALTER TABLE \"users\" RENAME TO \"app users\";"
            };
            assert!(supports_object_rename(Some(database_type), DatabaseObjectType::Table));
            assert!(!supports_object_rename(Some(database_type), DatabaseObjectType::View));
            assert_eq!(
                build_rename_object_sql(RenameObjectSqlOptions {
                    database_type: Some(database_type),
                    object_type: DatabaseObjectType::Table,
                    schema: Some("main".to_string()),
                    old_name: "users".to_string(),
                    new_name: "app users".to_string(),
                    identifier_quote: None,
                })
                .unwrap(),
                expected
            );
        }
    }

    #[test]
    fn builds_duckdb_table_rename_sql() {
        assert!(supports_object_rename(Some(DatabaseType::DuckDb), DatabaseObjectType::Table));
        assert!(!supports_object_rename(Some(DatabaseType::DuckDb), DatabaseObjectType::View));
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::DuckDb),
                object_type: DatabaseObjectType::Table,
                schema: Some("main".to_string()),
                old_name: "users".to_string(),
                new_name: "app users".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER TABLE \"main\".\"users\" RENAME TO \"app users\";"
        );
    }

    #[test]
    fn builds_postgres_table_and_view_rename_sql() {
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                object_type: DatabaseObjectType::Table,
                schema: Some("public".to_string()),
                old_name: "orders".to_string(),
                new_name: "archived orders".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER TABLE \"public\".\"orders\" RENAME TO \"archived orders\";"
        );
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                object_type: DatabaseObjectType::View,
                schema: Some("public".to_string()),
                old_name: "active_users".to_string(),
                new_name: "enabled_users".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER VIEW \"public\".\"active_users\" RENAME TO \"enabled_users\";"
        );
    }

    #[test]
    fn builds_opengauss_table_and_view_rename_sql() {
        // openGauss 兼容 PG 重命名语法，与 gaussdb 等 PG 系数据库保持一致（右键“重命名”菜单入口）。
        assert!(supports_object_rename(Some(DatabaseType::OpenGauss), DatabaseObjectType::Table));
        assert!(supports_object_rename(Some(DatabaseType::OpenGauss), DatabaseObjectType::View));
        assert!(supports_object_rename(Some(DatabaseType::OpenGauss), DatabaseObjectType::MaterializedView));
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::OpenGauss),
                object_type: DatabaseObjectType::Table,
                schema: Some("public".to_string()),
                old_name: "orders".to_string(),
                new_name: "archived orders".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER TABLE \"public\".\"orders\" RENAME TO \"archived orders\";"
        );
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::OpenGauss),
                object_type: DatabaseObjectType::View,
                schema: Some("public".to_string()),
                old_name: "active_users".to_string(),
                new_name: "enabled_users".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER VIEW \"public\".\"active_users\" RENAME TO \"enabled_users\";"
        );
    }

    #[test]
    fn builds_sqlserver_routine_rename_sql() {
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::SqlServer),
                object_type: DatabaseObjectType::Function,
                schema: Some("dbo".to_string()),
                old_name: "fn_total".to_string(),
                new_name: "fn_order_total".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "EXEC sp_rename N'dbo.fn_total', N'fn_order_total', N'OBJECT';"
        );
        assert!(supports_object_rename(Some(DatabaseType::SqlServer), DatabaseObjectType::Procedure));
    }

    #[test]
    fn builds_oracle_family_table_and_view_rename_sql() {
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::Oracle),
                object_type: DatabaseObjectType::Table,
                schema: Some("HR".to_string()),
                old_name: "EMPLOYEES".to_string(),
                new_name: "STAFF".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER TABLE \"HR\".\"EMPLOYEES\" RENAME TO \"STAFF\";"
        );
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::Dameng),
                object_type: DatabaseObjectType::View,
                schema: Some("SYSDBA".to_string()),
                old_name: "ACTIVE_USERS".to_string(),
                new_name: "ENABLED_USERS".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER VIEW \"SYSDBA\".\"ACTIVE_USERS\" RENAME TO \"ENABLED_USERS\";"
        );
        // OceanBase in Oracle mode accepts the same statement; without it the transfer
        // rename-then-drop path has no way to back up a target table.
        assert!(supports_object_rename(Some(DatabaseType::OceanbaseOracle), DatabaseObjectType::Table));
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::OceanbaseOracle),
                object_type: DatabaseObjectType::Table,
                schema: Some("APP".to_string()),
                old_name: "ORDERS".to_string(),
                new_name: "ORDERS__DBX_BAK".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER TABLE \"APP\".\"ORDERS\" RENAME TO \"ORDERS__DBX_BAK\";"
        );
    }

    #[test]
    fn builds_oscar_table_rename_sql() {
        // 神通实测支持 `ALTER TABLE old RENAME TO new`（issue #5505 探测）。
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::Oscar),
                object_type: DatabaseObjectType::Table,
                schema: Some("SYSDBA".to_string()),
                old_name: "OLD_USERS".to_string(),
                new_name: "NEW_USERS".to_string(),
                identifier_quote: None,
            })
            .unwrap(),
            "ALTER TABLE \"SYSDBA\".\"OLD_USERS\" RENAME TO \"NEW_USERS\";"
        );
    }

    #[test]
    fn rejects_unsupported_direct_routine_renames() {
        assert!(!supports_object_rename(Some(DatabaseType::Oracle), DatabaseObjectType::Function));
        assert!(!supports_object_rename(Some(DatabaseType::Dameng), DatabaseObjectType::Procedure));
        assert!(build_rename_object_sql(RenameObjectSqlOptions {
            database_type: Some(DatabaseType::Dameng),
            object_type: DatabaseObjectType::Procedure,
            schema: Some("SYSDBA".to_string()),
            old_name: "REFRESH_CACHE".to_string(),
            new_name: "REFRESH_CACHE_V2".to_string(),
            identifier_quote: None,
        })
        .unwrap_err()
        .contains("Renaming PROCEDURE is not supported"));
        assert!(build_rename_object_sql(RenameObjectSqlOptions {
            database_type: Some(DatabaseType::Mysql),
            object_type: DatabaseObjectType::Procedure,
            schema: None,
            old_name: "refresh_cache".to_string(),
            new_name: "refresh_cache_v2".to_string(),
            identifier_quote: None,
        })
        .unwrap_err()
        .contains("Renaming PROCEDURE is not supported"));
    }

    #[test]
    fn builds_postgres_database_rename_sql() {
        assert!(supports_database_rename(Some(DatabaseType::Postgres)));
        assert_eq!(
            build_rename_database_sql(Some(DatabaseType::Postgres), "old_db", "new db", false, None).unwrap(),
            "ALTER DATABASE \"old_db\" RENAME TO \"new db\";"
        );
        // With terminate_connections
        let sql = build_rename_database_sql(Some(DatabaseType::Postgres), "old_db", "new db", true, None).unwrap();
        assert!(sql.contains("pg_terminate_backend"), "should include terminate");
        assert!(sql.contains("ALTER DATABASE"), "should include rename");
    }

    #[test]
    fn builds_rename_database_preflight_sql() {
        let sql = build_rename_database_preflight_sql(Some(DatabaseType::Postgres), "my_db").unwrap();
        assert!(sql.contains("active_connections"), "should check active connections");
        assert!(sql.contains("prepared_transactions"), "should check prepared transactions");
        assert!(sql.contains("is_owner"), "should check ownership");
        assert!(sql.contains("pg_stat_activity"), "should query pg_stat_activity");
        assert!(sql.contains("pg_prepared_xacts"), "should query pg_prepared_xacts");
        assert!(sql.contains("pg_database"), "should query pg_database");
    }

    #[test]
    fn rejects_unsupported_database_rename() {
        assert!(!supports_database_rename(Some(DatabaseType::Mysql)));
        assert!(!supports_database_rename(Some(DatabaseType::Sqlite)));
        assert!(build_rename_database_sql(Some(DatabaseType::Mysql), "old_db", "new_db", false, None).is_err());
        assert!(build_rename_database_preflight_sql(Some(DatabaseType::Sqlite), "old_db").is_err());
    }

    #[test]
    fn builds_mysql_rename_database_preflight_sql() {
        let sql = build_rename_database_preflight_sql(Some(DatabaseType::Mysql), "a\\'b").unwrap();
        // "a\'b" as hex, independent of NO_BACKSLASH_ESCAPES.
        let literal = "CONVERT(X'615c2762' USING utf8mb4)";
        for source in [
            "information_schema.SCHEMATA WHERE SCHEMA_NAME",
            "information_schema.TABLES WHERE TABLE_SCHEMA",
            "information_schema.TRIGGERS WHERE TRIGGER_SCHEMA",
            "information_schema.ROUTINES WHERE ROUTINE_SCHEMA",
            "information_schema.EVENTS WHERE EVENT_SCHEMA",
            "information_schema.SCHEMA_PRIVILEGES WHERE TABLE_SCHEMA",
            "information_schema.TABLE_PRIVILEGES WHERE TABLE_SCHEMA",
            "information_schema.COLUMN_PRIVILEGES WHERE TABLE_SCHEMA",
        ] {
            assert!(sql.contains(&format!("{source} = {literal}")), "missing {source}: {sql}");
        }
        assert!(!sql.contains("a\\'b"));
    }

    #[test]
    fn builds_mysql_rename_database_statements() {
        let statements = build_mysql_rename_database_sql(MysqlRenameDatabaseSqlOptions {
            old_name: "old`db".to_string(),
            new_name: "new db".to_string(),
            table_names: vec!["orders".to_string(), "line`items".to_string()],
            charset: Some("utf8mb4".to_string()),
            collation: Some("utf8mb4_0900_ai_ci".to_string()),
        })
        .unwrap();
        assert_eq!(
            statements,
            MysqlRenameDatabaseStatements {
                create_database: "CREATE DATABASE `new db` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;".to_string(),
                move_tables: Some(
                    "RENAME TABLE `old``db`.`orders` TO `new db`.`orders`, `old``db`.`line``items` TO `new db`.`line``items`;"
                        .to_string()
                ),
                drop_old_database: "DROP DATABASE `old``db`;".to_string(),
                drop_new_database: "DROP DATABASE `new db`;".to_string(),
            }
        );
    }

    #[test]
    fn builds_mysql_rename_database_statements_without_tables_or_charset() {
        let statements = build_mysql_rename_database_sql(MysqlRenameDatabaseSqlOptions {
            old_name: "a".to_string(),
            new_name: "b".to_string(),
            table_names: Vec::new(),
            charset: None,
            collation: Some("  ".to_string()),
        })
        .unwrap();
        assert_eq!(statements.create_database, "CREATE DATABASE `b`;");
        assert_eq!(statements.move_tables, None);
    }

    #[test]
    fn rejects_invalid_mysql_rename_database_options() {
        let options = |old: &str, new: &str, table: &str, charset: &str| MysqlRenameDatabaseSqlOptions {
            old_name: old.to_string(),
            new_name: new.to_string(),
            table_names: vec![table.to_string()],
            charset: Some(charset.to_string()),
            collation: None,
        };
        assert!(build_mysql_rename_database_sql(options("a", "a", "t", "utf8mb4")).is_err());
        assert!(build_mysql_rename_database_sql(options("a", "", "t", "utf8mb4")).is_err());
        assert!(build_mysql_rename_database_sql(options("a", "b", "", "utf8mb4")).is_err());
        assert!(build_mysql_rename_database_sql(options("a", "b", "t", "utf8mb4; DROP")).is_err());
    }

    #[test]
    fn builds_various_postgres_family_database_rename_sql() {
        for db_type in [
            DatabaseType::Gaussdb,
            DatabaseType::Kingbase,
            DatabaseType::Highgo,
            DatabaseType::Vastbase,
            DatabaseType::OpenGauss,
            DatabaseType::Redshift,
        ] {
            assert!(supports_database_rename(Some(db_type)), "{db_type:?} should support database rename");
            let sql = build_rename_database_sql(Some(db_type), "old_db", "new_db", false, None).unwrap();
            assert!(sql.contains("ALTER DATABASE"), "{db_type:?}: missing ALTER DATABASE");
            assert!(sql.contains("RENAME TO"), "{db_type:?}: missing RENAME TO");
        }
    }

    #[test]
    fn gaussdb_mysql_mode_uses_connection_backtick_quotes() {
        // GaussDB in M/B/MYSQL compatibility mode reports a backtick identifier
        // quote through the connection; the generated DDL must follow it instead
        // of the static double-quote mapping (where `"` is a string literal).
        let backtick = Some("`".to_string());
        assert_eq!(
            build_rename_database_sql(Some(DatabaseType::Gaussdb), "old_db", "new db", false, backtick.as_deref())
                .unwrap(),
            "ALTER DATABASE old_db RENAME TO `new db`;"
        );
        assert_eq!(
            build_drop_database_sql(DatabaseNameSqlOptions {
                database_type: Some(DatabaseType::Gaussdb),
                name: "app db".to_string(),
                identifier_quote: backtick.clone(),
                close_existing_connections: false,
            }),
            "DROP DATABASE `app db`;"
        );
        assert_eq!(
            build_create_database_sql(CreateDatabaseSqlOptions {
                database_type: Some(DatabaseType::Gaussdb),
                driver_profile: None,
                target: None,
                parent: None,
                name: "app db".to_string(),
                charset: None,
                collation: None,
                identifier_quote: backtick.clone(),
            })
            .unwrap(),
            "CREATE DATABASE `app db`;"
        );
        assert_eq!(
            build_create_schema_sql(SchemaNameSqlOptions {
                database_type: Some(DatabaseType::Gaussdb),
                name: "analytics".to_string(),
                identifier_quote: backtick.clone(),
            })
            .unwrap(),
            "CREATE SCHEMA analytics;"
        );
        assert_eq!(
            build_rename_object_sql(RenameObjectSqlOptions {
                database_type: Some(DatabaseType::Gaussdb),
                object_type: DatabaseObjectType::Table,
                schema: Some("app".to_string()),
                old_name: "orders".to_string(),
                new_name: "orders new".to_string(),
                identifier_quote: backtick,
            })
            .unwrap(),
            "ALTER TABLE app.orders RENAME TO `orders new`;"
        );
        // Without a connection quote the static mapping still applies.
        assert_eq!(
            build_rename_database_sql(Some(DatabaseType::Gaussdb), "old_db", "new db", false, None).unwrap(),
            "ALTER DATABASE \"old_db\" RENAME TO \"new db\";"
        );
    }
}
