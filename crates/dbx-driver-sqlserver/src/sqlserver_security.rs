//! Read-only security metadata (logins, server roles, credentials, users,
//! database roles, application roles, schemas).
//!
//! Password hashes and secrets are never selected here. Generated scripts carry
//! an unquoted `<password>` / `<secret>` placeholder, which is deliberately not
//! valid T-SQL: running a script without editing it fails instead of creating a
//! principal with a publicly known password.

use crate::sqlserver::SqlServerClient;
use serde::{Deserialize, Serialize};
use tiberius::Row;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlServerSecurityKind {
    Logins,
    ServerRoles,
    Credentials,
    Users,
    DatabaseRoles,
    ApplicationRoles,
    Schemas,
}

impl SqlServerSecurityKind {
    /// Server-level kinds read the instance; the others read the current database.
    pub fn is_server_level(self) -> bool {
        matches!(self, Self::Logins | Self::ServerRoles | Self::Credentials)
    }

    /// Kinds that permissions can be granted to inside a database.
    pub fn is_database_principal(self) -> bool {
        matches!(self, Self::Users | Self::DatabaseRoles | Self::ApplicationRoles)
    }
}

/// Why a catalog view could not be read. These are expected on restricted
/// logins, Azure SQL Database and very old servers, so they are data, not errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlServerSecurityUnavailable {
    PermissionDenied,
    Unsupported,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerSecurityItem {
    pub name: String,
    pub type_desc: Option<String>,
    /// Credential identity or schema owner.
    pub detail: Option<String>,
    pub disabled: bool,
    /// Ships with the server or database and cannot be dropped.
    #[serde(default)]
    pub built_in: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerSecurityListing {
    pub items: Vec<SqlServerSecurityItem>,
    pub unavailable: Option<SqlServerSecurityUnavailable>,
    /// SQL Server silently omits rows the login may not see. True when the
    /// login holds none of the permissions that make the list complete.
    pub limited: bool,
}

impl SqlServerSecurityListing {
    pub fn unavailable(reason: SqlServerSecurityUnavailable) -> Self {
        Self { unavailable: Some(reason), ..Default::default() }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SqlServerSecurityValue {
    Bool(bool),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerSecurityProperty {
    pub key: String,
    pub value: SqlServerSecurityValue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerSecurityDetail {
    pub kind: SqlServerSecurityKind,
    pub name: String,
    pub properties: Vec<SqlServerSecurityProperty>,
    /// Present for roles only.
    pub members: Option<Vec<String>>,
    /// Roles the principal belongs to; present for logins, users and roles.
    pub member_of: Option<Vec<String>>,
    /// Present for database principals only.
    pub owned_schemas: Option<Vec<String>>,
    /// What the current login may change. Empty for built-in objects.
    #[serde(default)]
    pub editable: Vec<SqlServerSecurityEdit>,
    /// The principal is the one this connection runs as.
    #[serde(default)]
    pub current: bool,
    pub ddl: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlServerSecurityEdit {
    Password,
    DefaultDatabase,
    DefaultLanguage,
    DefaultSchema,
    Disabled,
    Connect,
    Login,
    Owner,
    Members,
    MemberOf,
    OwnedSchemas,
    Mappings,
    Permissions,
}

// Columns: name, type_desc, detail, disabled, built-in. Everything is cast so one row
// reader fits every engine edition.
const LOGINS_SQL: &str = "SELECT CAST(name AS nvarchar(256)), CAST(type_desc AS nvarchar(128)), \
     CAST(NULL AS nvarchar(4000)), CAST(is_disabled AS int), \
     CASE WHEN principal_id = 1 OR name LIKE '##%##' THEN 1 ELSE 0 END \
     FROM sys.server_principals WHERE type <> 'R' ORDER BY name";
const SERVER_ROLES_SQL: &str = "SELECT CAST(name AS nvarchar(256)), CAST(type_desc AS nvarchar(128)), \
     CAST(NULL AS nvarchar(4000)), 0, \
     CASE WHEN principal_id <= 10 OR name LIKE '##%##' THEN 1 ELSE 0 END \
     FROM sys.server_principals WHERE type = 'R' ORDER BY name";
const CREDENTIALS_SQL: &str = "SELECT CAST(name AS nvarchar(256)), CAST(NULL AS nvarchar(128)), \
     CAST(credential_identity AS nvarchar(4000)), 0, 0 \
     FROM sys.credentials ORDER BY name";
const USERS_SQL: &str = "SELECT CAST(name AS nvarchar(256)), CAST(type_desc AS nvarchar(128)), \
     CAST(NULL AS nvarchar(4000)), 0, \
     CASE WHEN principal_id <= 4 OR name LIKE '##%##' THEN 1 ELSE 0 END \
     FROM sys.database_principals WHERE type NOT IN ('R', 'A') ORDER BY name";
const DATABASE_ROLES_SQL: &str = "SELECT CAST(name AS nvarchar(256)), CAST(type_desc AS nvarchar(128)), \
     CAST(NULL AS nvarchar(4000)), 0, \
     CASE WHEN principal_id = 0 OR is_fixed_role = 1 THEN 1 ELSE 0 END \
     FROM sys.database_principals WHERE type = 'R' ORDER BY name";
const APPLICATION_ROLES_SQL: &str = "SELECT CAST(name AS nvarchar(256)), CAST(type_desc AS nvarchar(128)), \
     CAST(NULL AS nvarchar(4000)), 0, 0 \
     FROM sys.database_principals WHERE type = 'A' ORDER BY name";
const SCHEMAS_SQL: &str = "SELECT CAST(s.name AS nvarchar(256)), CAST(NULL AS nvarchar(128)), \
     CAST(p.name AS nvarchar(4000)), 0, \
     CASE WHEN s.schema_id <= 4 OR s.schema_id BETWEEN 16384 AND 16399 THEN 1 ELSE 0 END \
     FROM sys.schemas s LEFT JOIN sys.database_principals p ON p.principal_id = s.principal_id ORDER BY s.name";

fn listing_sql(kind: SqlServerSecurityKind) -> &'static str {
    match kind {
        SqlServerSecurityKind::Logins => LOGINS_SQL,
        SqlServerSecurityKind::ServerRoles => SERVER_ROLES_SQL,
        SqlServerSecurityKind::Credentials => CREDENTIALS_SQL,
        SqlServerSecurityKind::Users => USERS_SQL,
        SqlServerSecurityKind::DatabaseRoles => DATABASE_ROLES_SQL,
        SqlServerSecurityKind::ApplicationRoles => APPLICATION_ROLES_SQL,
        SqlServerSecurityKind::Schemas => SCHEMAS_SQL,
    }
}

/// Returns 1 when metadata visibility trims the list. HAS_PERMS_BY_NAME yields
/// NULL for permissions an older server does not know, which must not count as
/// either granted or limited.
fn visibility_sql(kind: SqlServerSecurityKind) -> String {
    let alter = match kind {
        SqlServerSecurityKind::Logins => "ALTER ANY LOGIN",
        SqlServerSecurityKind::ServerRoles => "ALTER ANY SERVER ROLE",
        SqlServerSecurityKind::Credentials => "ALTER ANY CREDENTIAL",
        SqlServerSecurityKind::Users => "ALTER ANY USER",
        SqlServerSecurityKind::DatabaseRoles => "ALTER ANY ROLE",
        SqlServerSecurityKind::ApplicationRoles => "ALTER ANY APPLICATION ROLE",
        SqlServerSecurityKind::Schemas => "ALTER ANY SCHEMA",
    };
    let (securable, view) = if kind.is_server_level() {
        ("NULL, NULL", "VIEW ANY DEFINITION")
    } else {
        ("DB_NAME(), 'DATABASE'", "VIEW DEFINITION")
    };
    format!(
        "SELECT CASE WHEN HAS_PERMS_BY_NAME({securable}, '{view}') = 0 \
         AND ISNULL(HAS_PERMS_BY_NAME({securable}, '{alter}'), 0) = 0 THEN 1 ELSE 0 END"
    )
}

/// Maps a server error to an expected limitation; anything else stays an error.
fn classify_server_error(code: u32, message: &str) -> Option<SqlServerSecurityUnavailable> {
    match code {
        229 | 230 | 262 | 297 | 300 | 371 => Some(SqlServerSecurityUnavailable::PermissionDenied),
        // 207/208: the catalog view or column does not exist on this version.
        207 | 208 => Some(SqlServerSecurityUnavailable::Unsupported),
        _ if message.contains("is not supported in this version") => Some(SqlServerSecurityUnavailable::Unsupported),
        _ => None,
    }
}

pub(crate) fn unavailable_reason(error: &tiberius::error::Error) -> Option<SqlServerSecurityUnavailable> {
    match error {
        tiberius::error::Error::Server(token) => classify_server_error(token.code(), token.message()),
        _ => None,
    }
}

pub(crate) async fn fetch(client: &mut SqlServerClient, sql: &str, name: Option<&str>) -> tiberius::Result<Vec<Row>> {
    match name {
        Some(name) => client.query(sql, &[&name]).await?.into_first_result().await,
        None => client.query(sql, &[]).await?.into_first_result().await,
    }
}

/// For enrichment only: a server-side rejection means "unknown", while
/// transport failures still surface.
pub(crate) async fn fetch_optional(
    client: &mut SqlServerClient,
    sql: &str,
    name: Option<&str>,
) -> Result<Vec<Row>, String> {
    match fetch(client, sql, name).await {
        Ok(rows) => Ok(rows),
        Err(tiberius::error::Error::Server(error)) => {
            log::debug!("optional SQL Server security metadata is unavailable: {}", error.message());
            Ok(Vec::new())
        }
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn text(row: &Row, index: usize) -> Option<String> {
    row.try_get::<&str, _>(index).ok().flatten().filter(|value| !value.is_empty()).map(str::to_string)
}

pub(crate) fn int(row: &Row, index: usize) -> Option<i32> {
    row.try_get::<i32, _>(index).ok().flatten()
}

fn names(rows: &[Row]) -> Vec<String> {
    rows.iter().filter_map(|row| text(row, 0)).collect()
}

pub async fn list_security_items(
    client: &mut SqlServerClient,
    kind: SqlServerSecurityKind,
) -> Result<SqlServerSecurityListing, String> {
    let rows = match fetch(client, listing_sql(kind), None).await {
        Ok(rows) => rows,
        Err(error) => {
            return unavailable_reason(&error)
                .map(SqlServerSecurityListing::unavailable)
                .ok_or_else(|| error.to_string());
        }
    };
    let items = rows
        .iter()
        .filter_map(|row| {
            Some(SqlServerSecurityItem {
                name: text(row, 0)?,
                type_desc: text(row, 1),
                detail: text(row, 2),
                disabled: int(row, 3) == Some(1),
                built_in: int(row, 4) == Some(1),
            })
        })
        .collect();
    let visibility = fetch_optional(client, &visibility_sql(kind), None).await?;
    let limited = visibility.first().and_then(|row| int(row, 0)) == Some(1);
    Ok(SqlServerSecurityListing { items, unavailable: None, limited })
}

const PRODUCT_VERSION_SQL: &str = "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128))";

const LOGIN_DETAIL_SQL: &str = "SELECT CAST(type AS nvarchar(2)), CAST(type_desc AS nvarchar(128)), \
     CAST(is_disabled AS int), CAST(default_database_name AS nvarchar(256)), \
     CAST(default_language_name AS nvarchar(256)), CONVERT(nvarchar(30), create_date, 120), \
     CONVERT(nvarchar(30), modify_date, 120), principal_id \
     FROM sys.server_principals WHERE type <> 'R' AND name = @P1";
const LOGIN_POLICY_SQL: &str = "SELECT CAST(is_policy_checked AS int), CAST(is_expiration_checked AS int) \
     FROM sys.sql_logins WHERE name = @P1";
const LOGIN_CERTIFICATE_SQL: &str = "SELECT CAST(c.name AS nvarchar(256)) FROM master.sys.certificates c \
     JOIN sys.server_principals p ON p.sid = c.sid WHERE p.name = @P1";
const LOGIN_ASYMMETRIC_KEY_SQL: &str = "SELECT CAST(k.name AS nvarchar(256)) FROM master.sys.asymmetric_keys k \
     JOIN sys.server_principals p ON p.sid = k.sid WHERE p.name = @P1";
const LOGIN_CONNECT_SQL: &str = "SELECT CAST(g.state AS nvarchar(2)) FROM sys.server_permissions g \
     JOIN sys.server_principals p ON p.principal_id = g.grantee_principal_id \
     WHERE g.class = 100 AND g.permission_name = 'CONNECT SQL' AND p.type <> 'R' AND p.name = @P1";
const SERVER_ROLE_DETAIL_SQL: &str = "SELECT CAST(type_desc AS nvarchar(128)), \
     CONVERT(nvarchar(30), create_date, 120), CONVERT(nvarchar(30), modify_date, 120), principal_id \
     FROM sys.server_principals WHERE type = 'R' AND name = @P1";
// owning_principal_id and is_fixed_role arrived with user-defined server roles in SQL Server 2012.
const SERVER_ROLE_OWNER_SQL: &str = "SELECT CAST(o.name AS nvarchar(256)), CAST(r.is_fixed_role AS int) \
     FROM sys.server_principals r LEFT JOIN sys.server_principals o ON o.principal_id = r.owning_principal_id \
     WHERE r.type = 'R' AND r.name = @P1";
const SERVER_MEMBERS_SQL: &str = "SELECT CAST(m.name AS nvarchar(256)) FROM sys.server_role_members rm \
     JOIN sys.server_principals r ON r.principal_id = rm.role_principal_id \
     JOIN sys.server_principals m ON m.principal_id = rm.member_principal_id WHERE r.name = @P1 ORDER BY m.name";
const SERVER_MEMBER_OF_SQL: &str = "SELECT CAST(r.name AS nvarchar(256)) FROM sys.server_role_members rm \
     JOIN sys.server_principals r ON r.principal_id = rm.role_principal_id \
     JOIN sys.server_principals m ON m.principal_id = rm.member_principal_id WHERE m.name = @P1 ORDER BY r.name";
const CREDENTIAL_DETAIL_SQL: &str =
    "SELECT CAST(credential_identity AS nvarchar(4000)) FROM sys.credentials WHERE name = @P1";
const USER_DETAIL_SQL: &str = "SELECT CAST(type AS nvarchar(2)), CAST(type_desc AS nvarchar(128)), \
     CAST(default_schema_name AS nvarchar(256)), CONVERT(nvarchar(30), create_date, 120), \
     CONVERT(nvarchar(30), modify_date, 120), principal_id, DATALENGTH(sid) \
     FROM sys.database_principals WHERE type NOT IN ('R', 'A') AND name = @P1";
const USER_AUTHENTICATION_SQL: &str = "SELECT CAST(authentication_type AS int) FROM sys.database_principals \
     WHERE type NOT IN ('R', 'A') AND name = @P1";
const USER_LOGIN_SQL: &str =
    "SELECT CAST(SUSER_SNAME(sid) AS nvarchar(256)) FROM sys.database_principals WHERE name = @P1";
/// SUSER_SNAME also resolves Windows accounts that have no login on this server.
const WINDOWS_USER_LOGIN_SQL: &str = "SELECT CAST(l.name AS nvarchar(256)) FROM sys.server_principals l \
     JOIN sys.database_principals p ON p.sid = l.sid WHERE l.type IN ('U', 'G') AND p.name = @P1";
const USER_CERTIFICATE_SQL: &str = "SELECT CAST(c.name AS nvarchar(256)) FROM sys.certificates c \
     JOIN sys.database_principals p ON p.sid = c.sid WHERE p.name = @P1";
const USER_ASYMMETRIC_KEY_SQL: &str = "SELECT CAST(k.name AS nvarchar(256)) FROM sys.asymmetric_keys k \
     JOIN sys.database_principals p ON p.sid = k.sid WHERE p.name = @P1";
const DATABASE_ROLE_DETAIL_SQL: &str = "SELECT CAST(r.type_desc AS nvarchar(128)), \
     CONVERT(nvarchar(30), r.create_date, 120), CONVERT(nvarchar(30), r.modify_date, 120), r.principal_id, \
     CAST(o.name AS nvarchar(256)), CAST(r.is_fixed_role AS int) \
     FROM sys.database_principals r LEFT JOIN sys.database_principals o ON o.principal_id = r.owning_principal_id \
     WHERE r.type = 'R' AND r.name = @P1";
const DATABASE_MEMBERS_SQL: &str = "SELECT CAST(m.name AS nvarchar(256)) FROM sys.database_role_members rm \
     JOIN sys.database_principals r ON r.principal_id = rm.role_principal_id \
     JOIN sys.database_principals m ON m.principal_id = rm.member_principal_id WHERE r.name = @P1 ORDER BY m.name";
const DATABASE_MEMBER_OF_SQL: &str = "SELECT CAST(r.name AS nvarchar(256)) FROM sys.database_role_members rm \
     JOIN sys.database_principals r ON r.principal_id = rm.role_principal_id \
     JOIN sys.database_principals m ON m.principal_id = rm.member_principal_id WHERE m.name = @P1 ORDER BY r.name";
const APPLICATION_ROLE_DETAIL_SQL: &str = "SELECT CAST(type_desc AS nvarchar(128)), \
     CAST(default_schema_name AS nvarchar(256)), CONVERT(nvarchar(30), create_date, 120), \
     CONVERT(nvarchar(30), modify_date, 120) FROM sys.database_principals WHERE type = 'A' AND name = @P1";
const OWNED_SCHEMAS_SQL: &str = "SELECT CAST(s.name AS nvarchar(256)) FROM sys.schemas s \
     JOIN sys.database_principals p ON p.principal_id = s.principal_id WHERE p.name = @P1 ORDER BY s.name";
const SCHEMA_DETAIL_SQL: &str = "SELECT s.schema_id, CAST(p.name AS nvarchar(256)) FROM sys.schemas s \
     LEFT JOIN sys.database_principals p ON p.principal_id = s.principal_id WHERE s.name = @P1";

// The answers are 1, 0, or NULL when this version does not know the permission.
/// ALTER on the login, server role membership, CONNECT SQL, own login.
const LOGIN_ACCESS_SQL: &str = "SELECT HAS_PERMS_BY_NAME(QUOTENAME(@P1), 'LOGIN', 'ALTER'), \
     HAS_PERMS_BY_NAME(NULL, NULL, 'ALTER ANY SERVER ROLE'), \
     CASE WHEN HAS_PERMS_BY_NAME(NULL, NULL, 'CONTROL SERVER') = 1 OR IS_SRVROLEMEMBER('securityadmin') = 1 \
     THEN 1 ELSE 0 END, CASE WHEN SUSER_SNAME() = @P1 THEN 1 ELSE 0 END, IS_SRVROLEMEMBER('sysadmin')";
/// ALTER on the role, its ownership, membership in other roles.
const SERVER_ROLE_ACCESS_SQL: &str = "SELECT HAS_PERMS_BY_NAME(QUOTENAME(@P1), 'SERVER ROLE', 'ALTER'), \
     HAS_PERMS_BY_NAME(QUOTENAME(@P1), 'SERVER ROLE', 'TAKE OWNERSHIP'), \
     HAS_PERMS_BY_NAME(NULL, NULL, 'ALTER ANY SERVER ROLE')";
/// ALTER on the user, ALTER and TAKE OWNERSHIP on the role, role membership,
/// CONTROL of the database, granting of permissions, own user.
const DATABASE_PRINCIPAL_ACCESS_SQL: &str = "SELECT HAS_PERMS_BY_NAME(QUOTENAME(@P1), 'USER', 'ALTER'), \
     HAS_PERMS_BY_NAME(QUOTENAME(@P1), 'ROLE', 'ALTER'), \
     HAS_PERMS_BY_NAME(QUOTENAME(@P1), 'ROLE', 'TAKE OWNERSHIP'), \
     HAS_PERMS_BY_NAME(QUOTENAME(DB_NAME()), 'DATABASE', 'ALTER ANY ROLE'), \
     HAS_PERMS_BY_NAME(QUOTENAME(DB_NAME()), 'DATABASE', 'CONTROL'), \
     CASE WHEN HAS_PERMS_BY_NAME(QUOTENAME(DB_NAME()), 'DATABASE', 'CONTROL') = 1 \
     OR IS_MEMBER('db_securityadmin') = 1 OR EXISTS (SELECT 1 FROM sys.schemas \
     WHERE HAS_PERMS_BY_NAME(QUOTENAME(name), 'SCHEMA', 'CONTROL') = 1) THEN 1 ELSE 0 END, \
     CASE WHEN USER_NAME() = @P1 THEN 1 ELSE 0 END";

const BUILT_IN_NOTE: &str = "-- Built-in object: it exists on every server or database and cannot be created.";

pub(crate) fn quote_name(name: &str) -> String {
    format!("[{}]", name.replace(']', "]]"))
}

pub(crate) fn quote_text(value: &str) -> String {
    format!("N'{}'", value.replace('\'', "''"))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RoleScope {
    Server,
    Database,
}

/// ALTER [SERVER] ROLE ... ADD MEMBER needs SQL Server 2012 (major 11).
fn add_member_sql(scope: RoleScope, major: Option<u32>, role: &str, member: &str) -> String {
    let legacy = major.is_some_and(|major| major < 11);
    match (scope, legacy) {
        (RoleScope::Server, false) => {
            format!("ALTER SERVER ROLE {} ADD MEMBER {};", quote_name(role), quote_name(member))
        }
        (RoleScope::Server, true) => format!(
            "EXEC sys.sp_addsrvrolemember @loginame = {}, @rolename = {};",
            quote_text(member),
            quote_text(role)
        ),
        (RoleScope::Database, false) => {
            format!("ALTER ROLE {} ADD MEMBER {};", quote_name(role), quote_name(member))
        }
        (RoleScope::Database, true) => {
            format!("EXEC sys.sp_addrolemember @rolename = {}, @membername = {};", quote_text(role), quote_text(member))
        }
    }
}

#[derive(Default)]
struct LoginScript<'a> {
    name: &'a str,
    type_code: &'a str,
    built_in: bool,
    disabled: bool,
    connect_denied: bool,
    default_database: Option<&'a str>,
    default_language: Option<&'a str>,
    /// (CHECK_POLICY, CHECK_EXPIRATION)
    policy: Option<(bool, bool)>,
    mapped_object: Option<&'a str>,
    roles: &'a [String],
    major: Option<u32>,
}

fn login_ddl(login: &LoginScript) -> String {
    let name = quote_name(login.name);
    let mut lines = Vec::new();
    let mut options = Vec::new();
    if let Some(database) = login.default_database {
        options.push(format!("DEFAULT_DATABASE = {}", quote_name(database)));
    }
    if let Some(language) = login.default_language {
        options.push(format!("DEFAULT_LANGUAGE = {}", quote_name(language)));
    }
    if login.built_in {
        lines.push(BUILT_IN_NOTE.to_string());
    } else {
        match login.type_code {
            "S" => {
                lines.push("-- Replace <password> with a quoted literal. DBX never reads the stored hash.".to_string());
                options.insert(0, "PASSWORD = <password>".to_string());
                if let Some((policy, expiration)) = login.policy {
                    options.push(format!("CHECK_EXPIRATION = {}", on_off(expiration)));
                    options.push(format!("CHECK_POLICY = {}", on_off(policy)));
                }
                lines.push(format!("CREATE LOGIN {name} WITH {};", options.join(", ")));
            }
            "U" | "G" => {
                let with = if options.is_empty() { String::new() } else { format!(" WITH {}", options.join(", ")) };
                lines.push(format!("CREATE LOGIN {name} FROM WINDOWS{with};"));
            }
            "C" => lines.push(mapped_ddl(&format!("CREATE LOGIN {name} FROM CERTIFICATE"), login.mapped_object)),
            "K" => lines.push(mapped_ddl(&format!("CREATE LOGIN {name} FROM ASYMMETRIC KEY"), login.mapped_object)),
            "E" | "X" => lines.push(format!("CREATE LOGIN {name} FROM EXTERNAL PROVIDER;")),
            _ => lines.push("-- DBX cannot script this type of login.".to_string()),
        }
    }
    if login.disabled {
        lines.push(format!("ALTER LOGIN {name} DISABLE;"));
    }
    if login.connect_denied {
        lines.push(format!("DENY CONNECT SQL TO {name};"));
    }
    lines.extend(login.roles.iter().map(|role| add_member_sql(RoleScope::Server, login.major, role, login.name)));
    lines.join("\n")
}

fn on_off(value: bool) -> &'static str {
    if value {
        "ON"
    } else {
        "OFF"
    }
}

fn mapped_ddl(prefix: &str, object: Option<&str>) -> String {
    match object {
        Some(object) => format!("{prefix} {};", quote_name(object)),
        None => format!("-- The mapped certificate or key is not visible to this login.\n{prefix} <name>;"),
    }
}

#[derive(Default)]
struct UserScript<'a> {
    name: &'a str,
    type_code: &'a str,
    built_in: bool,
    default_schema: Option<&'a str>,
    authentication: Option<i32>,
    sid_length: Option<i32>,
    login: Option<&'a str>,
    /// The Windows account behind the SID, with or without a login.
    windows_account: Option<&'a str>,
    mapped_object: Option<&'a str>,
    roles: &'a [String],
    major: Option<u32>,
}

impl UserScript<'_> {
    /// SQL users without a login carry a 28-byte SID, login-mapped ones 16
    /// bytes. The SID length only decides on servers without
    /// authentication_type (before SQL Server 2012).
    fn without_login(&self) -> bool {
        self.type_code == "S"
            && match self.authentication {
                Some(authentication) => authentication == 0,
                None => self.sid_length.is_some_and(|length| length > 16),
            }
    }
}

fn user_ddl(user: &UserScript) -> String {
    let name = quote_name(user.name);
    let schema = user.default_schema.map(|schema| format!("DEFAULT_SCHEMA = {}", quote_name(schema)));
    let with_schema = schema.as_ref().map(|schema| format!(" WITH {schema}")).unwrap_or_default();
    let mut lines = Vec::new();
    if user.built_in {
        lines.push(BUILT_IN_NOTE.to_string());
    } else {
        match user.type_code {
            "S" if user.authentication == Some(2) => {
                let options = std::iter::once("PASSWORD = <password>".to_string()).chain(schema).collect::<Vec<_>>();
                lines.push("-- Replace <password> with a quoted literal. DBX never reads the stored hash.".to_string());
                lines.push(format!("CREATE USER {name} WITH {};", options.join(", ")));
            }
            "S" if user.without_login() => lines.push(format!("CREATE USER {name} WITHOUT LOGIN{with_schema};")),
            // Without FOR LOGIN the user gets the login of the same name, or none when the server has
            // no such login. This is how Windows users of contained databases are created.
            "U" | "G"
                if user.login.is_none()
                    && user
                        .windows_account
                        .map_or(user.name.contains('\\'), |account| account.eq_ignore_ascii_case(user.name)) =>
            {
                lines.push(format!("CREATE USER {name}{with_schema};"));
            }
            "S" | "U" | "G" => {
                // A user named differently from its Windows account has to name the account, login or not.
                let login = user.login.or(user.windows_account);
                if login.is_none() {
                    lines.push("-- The login of this user could not be resolved; check the name below.".to_string());
                }
                let login = quote_name(login.unwrap_or(user.name));
                lines.push(format!("CREATE USER {name} FOR LOGIN {login}{with_schema};"));
            }
            "C" => lines.push(mapped_ddl(&format!("CREATE USER {name} FOR CERTIFICATE"), user.mapped_object)),
            "K" => lines.push(mapped_ddl(&format!("CREATE USER {name} FOR ASYMMETRIC KEY"), user.mapped_object)),
            "E" | "X" => lines.push(format!("CREATE USER {name} FROM EXTERNAL PROVIDER{with_schema};")),
            _ => lines.push("-- DBX cannot script this type of user.".to_string()),
        }
    }
    lines.extend(user.roles.iter().map(|role| add_member_sql(RoleScope::Database, user.major, role, user.name)));
    lines.join("\n")
}

struct RoleScript<'a> {
    scope: RoleScope,
    name: &'a str,
    built_in: bool,
    owner: Option<&'a str>,
    members: &'a [String],
    member_of: &'a [String],
    major: Option<u32>,
}

fn role_ddl(role: &RoleScript) -> String {
    let mut lines = Vec::new();
    if role.built_in {
        lines.push(BUILT_IN_NOTE.to_string());
    } else {
        let object = if role.scope == RoleScope::Server { "SERVER ROLE" } else { "ROLE" };
        lines.push(format!("CREATE {object} {}{};", quote_name(role.name), authorization(role.owner)));
    }
    lines.extend(role.members.iter().map(|member| add_member_sql(role.scope, role.major, role.name, member)));
    lines.extend(role.member_of.iter().map(|parent| add_member_sql(role.scope, role.major, parent, role.name)));
    lines.join("\n")
}

fn authorization(owner: Option<&str>) -> String {
    owner.map(|owner| format!(" AUTHORIZATION {}", quote_name(owner))).unwrap_or_default()
}

fn application_role_ddl(name: &str, default_schema: Option<&str>) -> String {
    let schema = default_schema.map(|schema| format!(", DEFAULT_SCHEMA = {}", quote_name(schema))).unwrap_or_default();
    format!(
        "-- Replace <password> with a quoted literal. DBX never reads the stored hash.\n\
         CREATE APPLICATION ROLE {} WITH PASSWORD = <password>{schema};",
        quote_name(name)
    )
}

fn credential_ddl(name: &str, identity: &str) -> String {
    format!(
        "-- Replace <secret> with a quoted literal, or drop SECRET when the credential has none.\n\
         CREATE CREDENTIAL {} WITH IDENTITY = {}, SECRET = <secret>;",
        quote_name(name),
        quote_text(identity)
    )
}

/// Schema ids 1-4 (dbo, guest, INFORMATION_SCHEMA, sys) and 16384+ (one per
/// fixed database role) ship with every database.
fn schema_ddl(name: &str, schema_id: i32, owner: Option<&str>) -> String {
    if schema_id <= 4 || (16384..16400).contains(&schema_id) {
        return BUILT_IN_NOTE.to_string();
    }
    format!("CREATE SCHEMA {}{};", quote_name(name), authorization(owner))
}

/// Server principal ids 1 (sa), 2 (public) and 3-10 are fixed on every version.
fn is_built_in_server_role(principal_id: i32, is_fixed_role: Option<i32>) -> bool {
    principal_id <= 10 || is_fixed_role == Some(1)
}

/// Collects the changes whose condition holds.
fn allowed(rules: &[(SqlServerSecurityEdit, bool)]) -> Vec<SqlServerSecurityEdit> {
    rules.iter().filter(|(_, allowed)| *allowed).map(|(edit, _)| *edit).collect()
}

#[derive(Clone, Copy, Default)]
struct LoginAccess {
    alter: bool,
    roles: bool,
    connect: bool,
    current: bool,
}

/// `sa` and the certificate logins the server creates for itself. They cannot be dropped.
fn is_built_in_login(principal_id: i32, name: &str) -> bool {
    principal_id == 1 || (name.starts_with("##") && name.ends_with("##"))
}

fn login_edits(principal_id: i32, name: &str, type_code: &str, access: LoginAccess) -> Vec<SqlServerSecurityEdit> {
    use SqlServerSecurityEdit::*;
    if principal_id == 1 {
        // Setup often leaves `sa` disabled. Its roles, its users and its right to connect are fixed.
        return allowed(&[(Password, access.alter), (Disabled, access.alter && !access.current)]);
    }
    if is_built_in_login(principal_id, name) {
        return Vec::new();
    }
    let from_key = matches!(type_code, "C" | "K");
    allowed(&[
        (Password, access.alter && type_code == "S"),
        (DefaultDatabase, access.alter && !from_key),
        (DefaultLanguage, access.alter && !from_key),
        // Locking out the login of this connection would end the session. Windows groups cannot be disabled.
        (Disabled, access.alter && !access.current && type_code != "G"),
        (Connect, access.connect && !access.current),
        (MemberOf, access.roles),
        // Every database answers for itself.
        (Mappings, !from_key),
    ])
}

#[derive(Clone, Copy, Default)]
struct DatabasePrincipalAccess {
    alter_user: bool,
    alter_role: bool,
    own_role: bool,
    roles: bool,
    control: bool,
    permissions: bool,
    current: bool,
}

/// `with_login`: the user is one that ALTER USER can map to another SQL login.
fn user_edits(type_code: &str, with_login: bool, access: DatabasePrincipalAccess) -> Vec<SqlServerSecurityEdit> {
    use SqlServerSecurityEdit::*;
    allowed(&[
        (DefaultSchema, access.alter_user && !matches!(type_code, "C" | "K")),
        // Mapping a Windows user to another login would also rename it.
        (Login, access.control && type_code == "S" && with_login),
        (MemberOf, access.roles),
        (OwnedSchemas, access.control),
        // Nobody can grant or deny permissions to themselves.
        (Permissions, access.permissions && !access.current),
    ])
}

fn database_role_edits(access: DatabasePrincipalAccess) -> Vec<SqlServerSecurityEdit> {
    use SqlServerSecurityEdit::*;
    allowed(&[
        (Owner, access.own_role),
        (Members, access.alter_role),
        (MemberOf, access.roles),
        (OwnedSchemas, access.control),
        (Permissions, access.permissions),
    ])
}

async fn database_principal_access(
    client: &mut SqlServerClient,
    name: &str,
) -> Result<DatabasePrincipalAccess, String> {
    let rows = fetch_optional(client, DATABASE_PRINCIPAL_ACCESS_SQL, Some(name)).await?;
    let yes = |index| rows.first().and_then(|row| int(row, index)) == Some(1);
    Ok(DatabasePrincipalAccess {
        alter_user: yes(0),
        alter_role: yes(1),
        own_role: yes(2),
        roles: yes(3),
        control: yes(4),
        permissions: yes(5),
        current: yes(6),
    })
}

#[derive(Default)]
struct Properties(Vec<SqlServerSecurityProperty>);

impl Properties {
    fn text(&mut self, key: &str, value: Option<String>) {
        if let Some(value) = value {
            self.0.push(SqlServerSecurityProperty { key: key.to_string(), value: SqlServerSecurityValue::Text(value) });
        }
    }

    fn bool(&mut self, key: &str, value: Option<bool>) {
        if let Some(value) = value {
            self.0.push(SqlServerSecurityProperty { key: key.to_string(), value: SqlServerSecurityValue::Bool(value) });
        }
    }
}

pub(crate) async fn first_row(client: &mut SqlServerClient, sql: &str, name: &str) -> Result<Row, String> {
    fetch(client, sql, Some(name))
        .await
        .map_err(|error| error.to_string())?
        .into_iter()
        .next()
        .ok_or_else(|| format!("'{name}' no longer exists or is not visible to this login"))
}

async fn optional_text(client: &mut SqlServerClient, sql: &str, name: &str) -> Result<Option<String>, String> {
    Ok(fetch_optional(client, sql, Some(name)).await?.first().and_then(|row| text(row, 0)))
}

async fn product_major(client: &mut SqlServerClient) -> Result<Option<u32>, String> {
    let rows = fetch_optional(client, PRODUCT_VERSION_SQL, None).await?;
    Ok(rows.first().and_then(|row| text(row, 0)).and_then(|version| version.split('.').next()?.parse().ok()))
}

pub async fn get_security_detail(
    client: &mut SqlServerClient,
    kind: SqlServerSecurityKind,
    name: &str,
) -> Result<SqlServerSecurityDetail, String> {
    let mut properties = Properties::default();
    let mut members = None;
    let mut member_of = None;
    let mut editable = Vec::new();
    let mut current = false;
    let ddl = match kind {
        SqlServerSecurityKind::Logins => {
            let row = first_row(client, LOGIN_DETAIL_SQL, name).await?;
            let type_code = text(&row, 0).unwrap_or_default().trim().to_string();
            let disabled = int(&row, 2) == Some(1);
            let default_database = text(&row, 3);
            let default_language = text(&row, 4);
            let policy = if type_code == "S" {
                let rows = fetch_optional(client, LOGIN_POLICY_SQL, Some(name)).await?;
                rows.first().and_then(|row| Some((int(row, 0)? == 1, int(row, 1)? == 1)))
            } else {
                None
            };
            let mapped_object = match type_code.as_str() {
                "C" => optional_text(client, LOGIN_CERTIFICATE_SQL, name).await?,
                "K" => optional_text(client, LOGIN_ASYMMETRIC_KEY_SQL, name).await?,
                _ => None,
            };
            let roles = names(&fetch_optional(client, SERVER_MEMBER_OF_SQL, Some(name)).await?);
            let connect = optional_text(client, LOGIN_CONNECT_SQL, name).await?;
            let connect_denied = connect.as_deref().map(|state| state.trim() == "D");
            let major = product_major(client).await?;
            let principal_id = int(&row, 7).unwrap_or_default();
            let access = fetch_optional(client, LOGIN_ACCESS_SQL, Some(name)).await?;
            let yes = |index| access.first().and_then(|row| int(row, index)) == Some(1);
            let access = LoginAccess { alter: yes(0), roles: yes(1) || yes(4), connect: yes(2), current: yes(3) };
            current = access.current;
            editable = login_edits(principal_id, name, &type_code, access);
            properties.text("type", text(&row, 1));
            properties.bool("disabled", Some(disabled));
            properties.bool("connect_denied", connect_denied);
            properties.text("default_database", default_database.clone());
            properties.text("default_language", default_language.clone());
            properties.bool("password_policy", policy.map(|policy| policy.0));
            properties.bool("password_expiration", policy.map(|policy| policy.1));
            properties.text("mapped_object", mapped_object.clone());
            properties.text("created", text(&row, 5));
            properties.text("modified", text(&row, 6));
            let ddl = login_ddl(&LoginScript {
                name,
                type_code: &type_code,
                built_in: int(&row, 7) == Some(1),
                disabled,
                connect_denied: connect_denied == Some(true),
                default_database: default_database.as_deref(),
                default_language: default_language.as_deref(),
                policy,
                mapped_object: mapped_object.as_deref(),
                roles: &roles,
                major,
            });
            member_of = Some(roles);
            ddl
        }
        SqlServerSecurityKind::ServerRoles => {
            let row = first_row(client, SERVER_ROLE_DETAIL_SQL, name).await?;
            let extra = fetch_optional(client, SERVER_ROLE_OWNER_SQL, Some(name)).await?;
            let owner = extra.first().and_then(|row| text(row, 0));
            let fixed = extra.first().and_then(|row| int(row, 1));
            let built_in = is_built_in_server_role(int(&row, 3).unwrap_or_default(), fixed);
            let role_members = names(&fetch_optional(client, SERVER_MEMBERS_SQL, Some(name)).await?);
            let parents = names(&fetch_optional(client, SERVER_MEMBER_OF_SQL, Some(name)).await?);
            let major = product_major(client).await?;
            properties.text("type", text(&row, 0));
            properties.bool("built_in", Some(built_in));
            properties.text("owner", owner.clone());
            properties.text("created", text(&row, 1));
            properties.text("modified", text(&row, 2));
            let ddl = role_ddl(&RoleScript {
                scope: RoleScope::Server,
                name,
                built_in,
                owner: owner.as_deref(),
                members: &role_members,
                member_of: &parents,
                major,
            });
            if !built_in {
                let access = fetch_optional(client, SERVER_ROLE_ACCESS_SQL, Some(name)).await?;
                let yes = |index| access.first().and_then(|row| int(row, index)) == Some(1);
                editable = allowed(&[
                    (SqlServerSecurityEdit::Owner, yes(1)),
                    (SqlServerSecurityEdit::Members, yes(0)),
                    (SqlServerSecurityEdit::MemberOf, yes(2)),
                ]);
            }
            members = Some(role_members);
            member_of = Some(parents);
            ddl
        }
        SqlServerSecurityKind::Credentials => {
            let row = first_row(client, CREDENTIAL_DETAIL_SQL, name).await?;
            let identity = text(&row, 0);
            properties.text("identity", identity.clone());
            credential_ddl(name, identity.as_deref().unwrap_or_default())
        }
        SqlServerSecurityKind::Users => {
            let row = first_row(client, USER_DETAIL_SQL, name).await?;
            let type_code = text(&row, 0).unwrap_or_default().trim().to_string();
            let default_schema = text(&row, 2);
            let authentication =
                fetch_optional(client, USER_AUTHENTICATION_SQL, Some(name)).await?.first().and_then(|row| int(row, 0));
            let mapped_object = match type_code.as_str() {
                "C" => optional_text(client, USER_CERTIFICATE_SQL, name).await?,
                "K" => optional_text(client, USER_ASYMMETRIC_KEY_SQL, name).await?,
                _ => None,
            };
            let mut script = UserScript {
                name,
                type_code: &type_code,
                // dbo, guest, INFORMATION_SCHEMA and sys.
                built_in: int(&row, 5).is_some_and(|id| id <= 4),
                default_schema: default_schema.as_deref(),
                authentication,
                sid_length: int(&row, 6),
                mapped_object: mapped_object.as_deref(),
                ..Default::default()
            };
            let has_login =
                matches!(type_code.as_str(), "S" | "U" | "G") && authentication != Some(2) && !script.without_login();
            let windows = matches!(type_code.as_str(), "U" | "G");
            let account = if has_login { optional_text(client, USER_LOGIN_SQL, name).await? } else { None };
            let login =
                if windows { optional_text(client, WINDOWS_USER_LOGIN_SQL, name).await? } else { account.clone() };
            let roles = names(&fetch_optional(client, DATABASE_MEMBER_OF_SQL, Some(name)).await?);
            script.login = login.as_deref();
            script.windows_account = if windows { account.as_deref() } else { None };
            script.roles = &roles;
            script.major = product_major(client).await?;
            let access = database_principal_access(client, name).await?;
            current = access.current;
            if !script.built_in {
                editable = user_edits(&type_code, has_login, access);
            }
            properties.text("type", text(&row, 1));
            properties.text("login", login.clone());
            properties.text("default_schema", default_schema.clone());
            properties.text("mapped_object", mapped_object.clone());
            properties.text("created", text(&row, 3));
            properties.text("modified", text(&row, 4));
            let ddl = user_ddl(&script);
            member_of = Some(roles);
            ddl
        }
        SqlServerSecurityKind::DatabaseRoles => {
            let row = first_row(client, DATABASE_ROLE_DETAIL_SQL, name).await?;
            // principal_id 0 is public, which is not flagged as a fixed role.
            let built_in = int(&row, 3) == Some(0) || int(&row, 5) == Some(1);
            let owner = text(&row, 4);
            let role_members = names(&fetch_optional(client, DATABASE_MEMBERS_SQL, Some(name)).await?);
            let parents = names(&fetch_optional(client, DATABASE_MEMBER_OF_SQL, Some(name)).await?);
            let major = product_major(client).await?;
            properties.text("type", text(&row, 0));
            properties.bool("built_in", Some(built_in));
            properties.text("owner", owner.clone());
            properties.text("created", text(&row, 1));
            properties.text("modified", text(&row, 2));
            let ddl = role_ddl(&RoleScript {
                scope: RoleScope::Database,
                name,
                built_in,
                owner: owner.as_deref(),
                members: &role_members,
                member_of: &parents,
                major,
            });
            if !built_in {
                editable = database_role_edits(database_principal_access(client, name).await?);
            }
            members = Some(role_members);
            member_of = Some(parents);
            ddl
        }
        SqlServerSecurityKind::ApplicationRoles => {
            let row = first_row(client, APPLICATION_ROLE_DETAIL_SQL, name).await?;
            let default_schema = text(&row, 1);
            properties.text("type", text(&row, 0));
            properties.text("default_schema", default_schema.clone());
            properties.text("created", text(&row, 2));
            properties.text("modified", text(&row, 3));
            let access = database_principal_access(client, name).await?;
            editable = allowed(&[(SqlServerSecurityEdit::Permissions, access.permissions)]);
            application_role_ddl(name, default_schema.as_deref())
        }
        SqlServerSecurityKind::Schemas => {
            let row = first_row(client, SCHEMA_DETAIL_SQL, name).await?;
            let owner = text(&row, 1);
            properties.text("owner", owner.clone());
            schema_ddl(name, int(&row, 0).unwrap_or_default(), owner.as_deref())
        }
    };
    let owned_schemas = if kind.is_database_principal() {
        Some(names(&fetch_optional(client, OWNED_SCHEMAS_SQL, Some(name)).await?))
    } else {
        None
    };
    let name = name.to_string();
    Ok(SqlServerSecurityDetail {
        kind,
        name,
        properties: properties.0,
        members,
        member_of,
        owned_schemas,
        editable,
        current,
        ddl,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_KINDS: [SqlServerSecurityKind; 7] = [
        SqlServerSecurityKind::Logins,
        SqlServerSecurityKind::ServerRoles,
        SqlServerSecurityKind::Credentials,
        SqlServerSecurityKind::Users,
        SqlServerSecurityKind::DatabaseRoles,
        SqlServerSecurityKind::ApplicationRoles,
        SqlServerSecurityKind::Schemas,
    ];

    fn roles(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn no_query_touches_password_or_secret_material() {
        let detail_queries = [
            LOGIN_DETAIL_SQL,
            LOGIN_POLICY_SQL,
            LOGIN_CERTIFICATE_SQL,
            LOGIN_ASYMMETRIC_KEY_SQL,
            CREDENTIAL_DETAIL_SQL,
            USER_DETAIL_SQL,
            USER_AUTHENTICATION_SQL,
            USER_LOGIN_SQL,
            WINDOWS_USER_LOGIN_SQL,
            LOGIN_CONNECT_SQL,
            APPLICATION_ROLE_DETAIL_SQL,
            LOGIN_ACCESS_SQL,
        ];
        for sql in ALL_KINDS.map(listing_sql).iter().chain(detail_queries.iter()) {
            let sql = sql.to_ascii_lowercase();
            for forbidden in ["password", "hash", "loginproperty", "secret", "syslogins", "sysxlgns", "*"] {
                assert!(!sql.contains(forbidden), "{forbidden} in {sql}");
            }
        }
    }

    #[test]
    fn expected_server_errors_become_reasons_and_others_stay_errors() {
        use SqlServerSecurityUnavailable::{PermissionDenied, Unsupported};
        assert_eq!(classify_server_error(229, "SELECT permission was denied"), Some(PermissionDenied));
        assert_eq!(classify_server_error(300, "VIEW SERVER STATE"), Some(PermissionDenied));
        assert_eq!(classify_server_error(208, "Invalid object name 'sys.credentials'."), Some(Unsupported));
        assert_eq!(
            classify_server_error(1, "Catalog view 'credentials' is not supported in this version."),
            Some(Unsupported)
        );
        assert_eq!(classify_server_error(1205, "deadlock victim"), None);
    }

    #[test]
    fn visibility_check_uses_the_scope_of_the_kind() {
        let logins = visibility_sql(SqlServerSecurityKind::Logins);
        assert!(logins.contains("HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW ANY DEFINITION')"));
        assert!(logins.contains("'ALTER ANY LOGIN'"));
        let users = visibility_sql(SqlServerSecurityKind::Users);
        assert!(users.contains("HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DEFINITION')"));
        assert!(users.contains("'ALTER ANY USER'"));
    }

    #[test]
    fn sql_login_script_has_a_placeholder_that_cannot_run_unedited() {
        let granted = roles(&["sysadmin"]);
        let ddl = login_ddl(&LoginScript {
            name: "app]user",
            type_code: "S",
            disabled: true,
            connect_denied: true,
            default_database: Some("master"),
            default_language: Some("us_english"),
            policy: Some((true, false)),
            roles: &granted,
            major: Some(16),
            ..Default::default()
        });
        assert_eq!(
            ddl,
            "-- Replace <password> with a quoted literal. DBX never reads the stored hash.\n\
             CREATE LOGIN [app]]user] WITH PASSWORD = <password>, DEFAULT_DATABASE = [master], \
             DEFAULT_LANGUAGE = [us_english], CHECK_EXPIRATION = OFF, CHECK_POLICY = ON;\n\
             ALTER LOGIN [app]]user] DISABLE;\n\
             DENY CONNECT SQL TO [app]]user];\n\
             ALTER SERVER ROLE [sysadmin] ADD MEMBER [app]]user];"
        );
        assert!(!ddl.contains("0x") && !ddl.contains("HASHED"));
    }

    #[test]
    fn other_login_types_never_mention_a_password() {
        for (type_code, expected) in [
            ("U", "CREATE LOGIN [x] FROM WINDOWS WITH DEFAULT_DATABASE = [master];"),
            ("C", "CREATE LOGIN [x] FROM CERTIFICATE [cert];"),
            ("K", "CREATE LOGIN [x] FROM ASYMMETRIC KEY [cert];"),
            ("X", "CREATE LOGIN [x] FROM EXTERNAL PROVIDER;"),
        ] {
            let ddl = login_ddl(&LoginScript {
                name: "x",
                type_code,
                default_database: Some("master"),
                mapped_object: Some("cert"),
                ..Default::default()
            });
            assert_eq!(ddl, expected);
        }
        let sa = login_ddl(&LoginScript { name: "sa", type_code: "S", built_in: true, ..Default::default() });
        assert_eq!(sa, BUILT_IN_NOTE);
    }

    #[test]
    fn user_scripts_follow_the_authentication_type() {
        let user = |authentication, sid_length, login| {
            user_ddl(&UserScript {
                name: "app",
                type_code: "S",
                default_schema: Some("dbo"),
                authentication,
                sid_length,
                login,
                ..Default::default()
            })
        };
        assert_eq!(
            user(Some(1), Some(16), Some("app_login")),
            "CREATE USER [app] FOR LOGIN [app_login] WITH DEFAULT_SCHEMA = [dbo];"
        );
        assert_eq!(user(Some(0), Some(28), None), "CREATE USER [app] WITHOUT LOGIN WITH DEFAULT_SCHEMA = [dbo];");
        assert!(user(Some(2), Some(28), None)
            .ends_with("CREATE USER [app] WITH PASSWORD = <password>, DEFAULT_SCHEMA = [dbo];"));
        // Before SQL Server 2012 only the SID length tells the two apart.
        assert_eq!(user(None, Some(28), None), "CREATE USER [app] WITHOUT LOGIN WITH DEFAULT_SCHEMA = [dbo];");
        assert!(user(None, Some(16), None).starts_with("-- The login of this user could not be resolved"));
    }

    #[test]
    fn windows_users_without_a_login_are_not_scripted_for_one() {
        let user = |name, type_code, login, windows_account| {
            user_ddl(&UserScript {
                name,
                type_code,
                default_schema: Some("dbo"),
                authentication: Some(3),
                sid_length: Some(28),
                login,
                windows_account,
                ..Default::default()
            })
        };
        let account = Some("CORP\\ann");
        assert_eq!(
            user("ann", "U", account, account),
            "CREATE USER [ann] FOR LOGIN [CORP\\ann] WITH DEFAULT_SCHEMA = [dbo];"
        );
        assert_eq!(user("corp\\ann", "U", None, account), "CREATE USER [corp\\ann] WITH DEFAULT_SCHEMA = [dbo];");
        // The domain may be out of reach; only Windows users can have a backslash in their name.
        assert_eq!(user("CORP\\team", "G", None, None), "CREATE USER [CORP\\team] WITH DEFAULT_SCHEMA = [dbo];");
        assert_eq!(
            user("ann", "U", None, account),
            "CREATE USER [ann] FOR LOGIN [CORP\\ann] WITH DEFAULT_SCHEMA = [dbo];"
        );
        assert!(user("ann", "U", None, None).starts_with("-- The login of this user could not be resolved"));
    }

    #[test]
    fn edits_depend_on_the_type_and_the_permissions() {
        use SqlServerSecurityEdit::*;
        let all = LoginAccess { alter: true, roles: true, connect: true, current: false };
        assert_eq!(
            login_edits(300, "app", "S", all),
            [Password, DefaultDatabase, DefaultLanguage, Disabled, Connect, MemberOf, Mappings]
        );
        assert_eq!(login_edits(300, "app", "G", all), [DefaultDatabase, DefaultLanguage, Connect, MemberOf, Mappings]);
        assert_eq!(login_edits(300, "app", "C", all), [Disabled, Connect, MemberOf]);
        // The connection must not lock itself out.
        let own = login_edits(300, "app", "S", LoginAccess { current: true, ..all });
        assert!(own.contains(&Password) && !own.contains(&Disabled) && !own.contains(&Connect));
        assert_eq!(login_edits(300, "app", "S", LoginAccess::default()), [Mappings]);
        assert_eq!(login_edits(1, "renamed_sa", "S", all), [Password, Disabled]);
        assert_eq!(login_edits(1, "sa", "S", LoginAccess { current: true, ..all }), [Password]);
        assert!(login_edits(1, "sa", "S", LoginAccess::default()).is_empty());
        assert!(login_edits(256, "##MS_PolicySigningCertificate##", "C", all).is_empty());
        assert!(is_built_in_login(1, "renamed_sa") && is_built_in_login(256, "##MS_PolicySigningCertificate##"));
        assert!(!is_built_in_login(300, "app"));

        let all = DatabasePrincipalAccess {
            alter_user: true,
            alter_role: true,
            own_role: true,
            roles: true,
            control: true,
            permissions: true,
            current: false,
        };
        assert_eq!(user_edits("S", true, all), [DefaultSchema, Login, MemberOf, OwnedSchemas, Permissions]);
        assert_eq!(user_edits("U", true, all), [DefaultSchema, MemberOf, OwnedSchemas, Permissions]);
        assert_eq!(user_edits("C", false, all), [MemberOf, OwnedSchemas, Permissions]);
        assert!(!user_edits("S", true, DatabasePrincipalAccess { current: true, ..all }).contains(&Permissions));
        assert_eq!(database_role_edits(all), [Owner, Members, MemberOf, OwnedSchemas, Permissions]);
        assert!(user_edits("S", true, DatabasePrincipalAccess::default()).is_empty());
        assert!(database_role_edits(DatabasePrincipalAccess::default()).is_empty());
    }

    #[test]
    fn role_scripts_cover_members_built_ins_and_old_servers() {
        let members = roles(&["a", "it's"]);
        let script = |scope, built_in, major| {
            role_ddl(&RoleScript {
                scope,
                name: "r",
                built_in,
                owner: Some("dbo"),
                members: &members,
                member_of: &[],
                major,
            })
        };
        assert_eq!(
            script(RoleScope::Database, false, Some(15)),
            "CREATE ROLE [r] AUTHORIZATION [dbo];\nALTER ROLE [r] ADD MEMBER [a];\nALTER ROLE [r] ADD MEMBER [it's];"
        );
        assert!(script(RoleScope::Server, true, Some(15)).starts_with(BUILT_IN_NOTE));
        assert!(script(RoleScope::Server, false, Some(10))
            .ends_with("EXEC sys.sp_addsrvrolemember @loginame = N'it''s', @rolename = N'r';"));
        assert!(script(RoleScope::Database, false, Some(10))
            .ends_with("EXEC sys.sp_addrolemember @rolename = N'r', @membername = N'it''s';"));
        assert!(is_built_in_server_role(3, None) && is_built_in_server_role(12, Some(1)));
        assert!(!is_built_in_server_role(300, Some(0)));
    }

    #[test]
    fn schema_and_credential_scripts() {
        assert_eq!(schema_ddl("sales", 7, Some("app")), "CREATE SCHEMA [sales] AUTHORIZATION [app];");
        assert_eq!(schema_ddl("dbo", 1, Some("dbo")), BUILT_IN_NOTE);
        assert_eq!(schema_ddl("db_owner", 16384, Some("db_owner")), BUILT_IN_NOTE);
        assert!(application_role_ddl("a]b", Some("sales"))
            .ends_with("\nCREATE APPLICATION ROLE [a]]b] WITH PASSWORD = <password>, DEFAULT_SCHEMA = [sales];"));
        assert!(credential_ddl("c", "DOM\\o'neil")
            .ends_with("CREATE CREDENTIAL [c] WITH IDENTITY = N'DOM\\o''neil', SECRET = <secret>;"));
    }

    #[test]
    fn wire_format_is_stable() {
        assert_eq!(serde_json::to_value(SqlServerSecurityKind::ServerRoles).unwrap(), "server_roles");
        let listing = SqlServerSecurityListing::unavailable(SqlServerSecurityUnavailable::PermissionDenied);
        assert_eq!(
            serde_json::to_value(listing).unwrap(),
            serde_json::json!({ "items": [], "unavailable": "permission_denied", "limited": false })
        );
    }
}
