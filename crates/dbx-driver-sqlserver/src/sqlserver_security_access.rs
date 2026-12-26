//! Read-only access metadata: the permissions granted explicitly to a database
//! principal, and the database users a login maps to.

use crate::sqlserver::SqlServerClient;
use crate::sqlserver_security::{
    fetch, fetch_optional, first_row, int, quote_name, quote_text, text, unavailable_reason, SqlServerSecurityKind,
    SqlServerSecurityUnavailable,
};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::time::Duration;
use tokio::time::{timeout, Instant};

const MAX_SECURABLES: usize = 500;
/// Column permissions can multiply the rows of a single table.
const MAX_PERMISSION_ROWS: usize = 10_000;

/// Databases inspected for one login.
const MAX_MAPPED_DATABASES: usize = 500;
/// Budget for all databases together.
const MAPPING_BUDGET: Duration = Duration::from_secs(20);
/// Other metadata reads share the connection and wait at most a few seconds
/// for it, so it is given back after each slice.
const MAPPING_SLICE: Duration = Duration::from_secs(1);
/// The server gives up on a locked catalog first, which leaves the connection usable.
const MAPPING_LOCK_TIMEOUT_MS: u32 = 1_000;
const MAPPING_DATABASE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlServerPermissionState {
    Grant,
    GrantWithGrantOption,
    Deny,
    /// A column excluded from a permission granted on its table.
    Revoke,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerPermission {
    pub permission: String,
    /// Set for column permissions only.
    pub column: Option<String>,
    pub grantor: Option<String>,
    pub state: SqlServerPermissionState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerSecurable {
    pub class: i32,
    pub id: i32,
    pub class_desc: String,
    pub schema: Option<String>,
    /// None when the login may not see the object.
    pub name: Option<String>,
    /// Object or principal type; other classes are described by `class_desc`.
    pub type_desc: Option<String>,
    /// How GRANT names it, such as `OBJECT::[dbo].[t]`. Empty for the database
    /// itself, None when it cannot be named.
    pub target: Option<String>,
    pub permissions: Vec<SqlServerPermission>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerSecurables {
    pub items: Vec<SqlServerSecurable>,
    pub truncated: bool,
    pub limited: bool,
    pub unavailable: Option<SqlServerSecurityUnavailable>,
    pub ddl: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlServerLoginMappingStatus {
    Mapped,
    Unmapped,
    /// No user is visible, but the login may not see all users of the database.
    Hidden,
    Offline,
    NoAccess,
    TimedOut,
    Failed,
    /// Skipped because the limits were reached.
    NotChecked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerLoginMapping {
    pub database: String,
    pub status: SqlServerLoginMappingStatus,
    pub user: Option<String>,
    pub default_schema: Option<String>,
    pub roles: Vec<String>,
    /// The current login may create, change and drop the user.
    #[serde(default)]
    pub user_editable: bool,
    #[serde(default)]
    pub roles_editable: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerLoginMappings {
    pub items: Vec<SqlServerLoginMapping>,
    /// The login does not see every database.
    pub limited: bool,
}

const PRINCIPAL_ID_SQL: &str = "SELECT principal_id FROM sys.database_principals WHERE name = @P1";
const PERMISSION_VISIBILITY_SQL: &str =
    "SELECT CASE WHEN HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DEFINITION') = 0 THEN 1 ELSE 0 END";

/// One row per permission. The securables are limited before their permissions
/// are joined, so an object on the page always lists everything granted on it.
fn permissions_sql(principal_id: i32) -> String {
    format!(
        "WITH s AS (SELECT DISTINCT class, major_id FROM sys.database_permissions \
         WHERE grantee_principal_id = {principal_id}), \
         n AS (SELECT s.class, s.major_id, \
         CASE s.class WHEN 1 THEN SCHEMA_NAME(o.schema_id) WHEN 6 THEN SCHEMA_NAME(t.schema_id) END AS schema_name, \
         CASE s.class WHEN 0 THEN DB_NAME() WHEN 1 THEN o.name WHEN 3 THEN SCHEMA_NAME(s.major_id) \
         WHEN 4 THEN d.name WHEN 6 THEN t.name END AS securable_name, \
         CASE s.class WHEN 1 THEN o.type_desc WHEN 4 THEN d.type_desc END AS type_desc \
         FROM s LEFT JOIN sys.all_objects o ON s.class = 1 AND o.object_id = s.major_id \
         LEFT JOIN sys.database_principals d ON s.class = 4 AND d.principal_id = s.major_id \
         LEFT JOIN sys.types t ON s.class = 6 AND t.user_type_id = s.major_id), \
         x AS (SELECT TOP ({securables}) * FROM n WHERE @P1 = N'' \
         OR CHARINDEX(@P1, ISNULL(schema_name + N'.', N'') + securable_name COLLATE Latin1_General_CI_AS) > 0 \
         ORDER BY class, schema_name, securable_name, major_id) \
         SELECT TOP ({rows}) CAST(x.class AS int), x.major_id, CAST(p.class_desc AS nvarchar(128)), \
         CAST(x.schema_name AS nvarchar(256)), CAST(x.securable_name AS nvarchar(256)), \
         CAST(x.type_desc AS nvarchar(128)), CAST(p.permission_name AS nvarchar(256)), CAST(p.state AS nvarchar(2)), \
         p.minor_id, CAST(c.name AS nvarchar(256)), CAST(g.name AS nvarchar(256)) \
         FROM x JOIN sys.database_permissions p ON p.class = x.class AND p.major_id = x.major_id \
         AND p.grantee_principal_id = {principal_id} \
         LEFT JOIN sys.all_columns c ON p.class = 1 AND p.minor_id > 0 \
         AND c.object_id = p.major_id AND c.column_id = p.minor_id \
         LEFT JOIN sys.database_principals g ON g.principal_id = p.grantor_principal_id \
         ORDER BY x.class, x.schema_name, x.securable_name, x.major_id, p.permission_name, p.minor_id",
        securables = MAX_SECURABLES + 1,
        rows = MAX_PERMISSION_ROWS + 1,
    )
}

/// How a securable class is named in GRANT, and the catalog view that resolves
/// it when the main query does not: (keyword, view, id column, has a schema).
/// These views are missing on some editions, so each is read on its own.
fn class_catalog(class: i32) -> Option<(&'static str, &'static str, &'static str, bool)> {
    Some(match class {
        5 => ("ASSEMBLY", "assemblies", "assembly_id", false),
        10 => ("XML SCHEMA COLLECTION", "xml_schema_collections", "xml_collection_id", true),
        15 => ("MESSAGE TYPE", "service_message_types", "message_type_id", false),
        16 => ("CONTRACT", "service_contracts", "service_contract_id", false),
        17 => ("SERVICE", "services", "service_id", false),
        18 => ("REMOTE SERVICE BINDING", "remote_service_bindings", "remote_service_binding_id", false),
        19 => ("ROUTE", "routes", "route_id", false),
        23 => ("FULLTEXT CATALOG", "fulltext_catalogs", "fulltext_catalog_id", false),
        24 => ("SYMMETRIC KEY", "symmetric_keys", "symmetric_key_id", false),
        25 => ("CERTIFICATE", "certificates", "certificate_id", false),
        26 => ("ASYMMETRIC KEY", "asymmetric_keys", "asymmetric_key_id", false),
        _ => return None,
    })
}

fn class_names_sql(class: i32, ids: &[i32]) -> Option<String> {
    let (_, view, id, has_schema) = class_catalog(class)?;
    let schema = if has_schema { "SCHEMA_NAME(schema_id)" } else { "NULL" };
    let ids = ids.iter().map(i32::to_string).collect::<Vec<_>>().join(", ");
    Some(format!(
        "SELECT {id}, CAST(name AS nvarchar(256)), CAST({schema} AS nvarchar(256)) FROM sys.{view} WHERE {id} IN ({ids})"
    ))
}

#[derive(Debug, Clone, Default)]
struct PermissionRow {
    class: i32,
    id: i32,
    class_desc: String,
    schema: Option<String>,
    name: Option<String>,
    type_desc: Option<String>,
    permission: String,
    state: String,
    column_id: i32,
    column: Option<String>,
    grantor: Option<String>,
}

fn permission_state(code: &str) -> Option<SqlServerPermissionState> {
    match code.trim() {
        "G" => Some(SqlServerPermissionState::Grant),
        "W" => Some(SqlServerPermissionState::GrantWithGrantOption),
        "D" => Some(SqlServerPermissionState::Deny),
        "R" => Some(SqlServerPermissionState::Revoke),
        _ => None,
    }
}

/// Groups the ordered rows by securable and applies both limits.
fn group_permissions(mut rows: Vec<PermissionRow>) -> (Vec<SqlServerSecurable>, bool) {
    let mut truncated = rows.len() > MAX_PERMISSION_ROWS;
    rows.truncate(MAX_PERMISSION_ROWS);
    let mut items: Vec<SqlServerSecurable> = Vec::new();
    for row in rows {
        let Some(state) = permission_state(&row.state) else { continue };
        if items.last().is_none_or(|item| (item.class, item.id) != (row.class, row.id)) {
            if items.len() == MAX_SECURABLES {
                truncated = true;
                break;
            }
            items.push(SqlServerSecurable {
                class: row.class,
                id: row.id,
                class_desc: row.class_desc,
                schema: row.schema,
                name: row.name,
                type_desc: row.type_desc,
                target: None,
                permissions: Vec::new(),
            });
        }
        let column = if row.class == 1 && row.column_id > 0 {
            Some(row.column.unwrap_or_else(|| format!("#{}", row.column_id)))
        } else {
            None
        };
        if let Some(item) = items.last_mut() {
            item.permissions.push(SqlServerPermission {
                permission: row.permission,
                column,
                grantor: row.grantor,
                state,
            });
        }
    }
    (items, truncated)
}

/// The securable as GRANT names it, or None when it cannot be named.
fn securable_target(item: &SqlServerSecurable) -> Option<String> {
    if item.class == 0 {
        return Some(String::new());
    }
    let name = quote_name(item.name.as_deref()?);
    let keyword = match item.class {
        1 => "OBJECT",
        3 => "SCHEMA",
        4 => match item.type_desc.as_deref() {
            Some("DATABASE_ROLE") => "ROLE",
            Some("APPLICATION_ROLE") => "APPLICATION ROLE",
            _ => "USER",
        },
        6 => "TYPE",
        class => class_catalog(class)?.0,
    };
    let schema = match (item.class, item.schema.as_deref()) {
        (1 | 6 | 10, None) => return None,
        (_, Some(schema)) => format!("{}.", quote_name(schema)),
        _ => String::new(),
    };
    Some(format!("{keyword}::{schema}{name}"))
}

fn permissions_ddl(principal: &str, items: &[SqlServerSecurable], truncated: bool) -> String {
    let principal = quote_name(principal);
    let mut lines = Vec::new();
    for item in items {
        let Some(target) = securable_target(item) else {
            // Names stay out of comments: a line break in one would end the comment.
            lines.push(format!(
                "-- The permissions on securable {} of class {} cannot be scripted.",
                item.id, item.class
            ));
            continue;
        };
        let clause = if target.is_empty() { target } else { format!(" ON {target}") };
        for permission in &item.permissions {
            let column =
                permission.column.as_deref().map(|name| format!(" ({})", quote_name(name))).unwrap_or_default();
            let (verb, to, option) = match permission.state {
                SqlServerPermissionState::Grant => ("GRANT", "TO", ""),
                SqlServerPermissionState::GrantWithGrantOption => ("GRANT", "TO", " WITH GRANT OPTION"),
                SqlServerPermissionState::Deny => ("DENY", "TO", ""),
                SqlServerPermissionState::Revoke => ("REVOKE", "FROM", ""),
            };
            let grantor = match permission.grantor.as_deref() {
                // DENY accepts only the owner of the securable after AS, and that is who it is recorded for anyway.
                Some(grantor) if grantor != "dbo" && permission.state != SqlServerPermissionState::Deny => {
                    format!(" AS {}", quote_name(grantor))
                }
                _ => String::new(),
            };
            lines.push(format!("{verb} {}{clause}{column} {to} {principal}{option}{grantor};", permission.permission));
        }
    }
    if truncated {
        lines.push("-- More permissions exist than DBX reads at once; this list is incomplete.".to_string());
    }
    lines.join("\n")
}

/// Lists what was granted or denied to a user or role itself. Permissions that
/// come from role membership are not included.
pub async fn list_security_permissions(
    client: &mut SqlServerClient,
    kind: SqlServerSecurityKind,
    name: &str,
    search: Option<&str>,
) -> Result<SqlServerSecurables, String> {
    if !kind.is_database_principal() {
        return Err("Only database users and roles have database permissions".to_string());
    }
    let principal = first_row(client, PRINCIPAL_ID_SQL, name).await?;
    let principal_id = int(&principal, 0).ok_or("The principal has no id")?;
    let rows = match fetch(client, &permissions_sql(principal_id), Some(search.unwrap_or_default().trim())).await {
        Ok(rows) => rows,
        Err(error) => {
            return unavailable_reason(&error)
                .map(|reason| SqlServerSecurables { unavailable: Some(reason), ..Default::default() })
                .ok_or_else(|| error.to_string());
        }
    };
    let rows = rows
        .iter()
        .map(|row| PermissionRow {
            class: int(row, 0).unwrap_or_default(),
            id: int(row, 1).unwrap_or_default(),
            class_desc: text(row, 2).unwrap_or_default(),
            schema: text(row, 3),
            name: text(row, 4),
            type_desc: text(row, 5),
            permission: text(row, 6).unwrap_or_default(),
            state: text(row, 7).unwrap_or_default(),
            column_id: int(row, 8).unwrap_or_default(),
            column: text(row, 9),
            grantor: text(row, 10),
        })
        .collect();
    let (mut items, truncated) = group_permissions(rows);

    let mut classes = items.iter().filter(|item| item.name.is_none()).map(|item| item.class).collect::<Vec<_>>();
    classes.dedup();
    for class in classes {
        let ids = items.iter().filter(|item| item.class == class).map(|item| item.id).collect::<Vec<_>>();
        let Some(sql) = class_names_sql(class, &ids) else { continue };
        for row in fetch_optional(client, &sql, None).await? {
            if let Some(item) = items.iter_mut().find(|item| item.class == class && Some(item.id) == int(&row, 0)) {
                item.name = text(&row, 1);
                item.schema = text(&row, 2);
            }
        }
    }

    for item in &mut items {
        item.target = securable_target(item);
    }

    let visibility = fetch_optional(client, PERMISSION_VISIBILITY_SQL, None).await?;
    let limited = visibility.first().and_then(|row| int(row, 0)) == Some(1);
    let ddl = permissions_ddl(name, &items, truncated);
    Ok(SqlServerSecurables { items, truncated, limited, unavailable: None, ddl })
}

const LOGIN_SID_SQL: &str = "SELECT sid FROM sys.server_principals WHERE type <> 'R' AND name = @P1";
const DATABASES_SQL: &str =
    "SELECT CAST(name AS nvarchar(256)), CAST(state AS int), HAS_DBACCESS(name) FROM sys.databases ORDER BY name";
const DATABASE_VISIBILITY_SQL: &str =
    "SELECT CASE WHEN HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW ANY DATABASE') = 0 THEN 1 ELSE 0 END";

/// Runs inside the inspected database. Users are found by SID, because a user
/// may be named differently from its login. Always returns at least one row.
fn mapping_sql(database: &str) -> String {
    let inner = format!(
        "SET LOCK_TIMEOUT {MAPPING_LOCK_TIMEOUT_MS}; \
         SELECT CAST(p.name AS nvarchar(256)), CAST(p.default_schema_name AS nvarchar(256)), \
         CAST(r.name AS nvarchar(256)), v.limited, v.can_alter_users, v.can_alter_roles \
         FROM (SELECT CASE WHEN HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DEFINITION') = 0 \
         AND ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'ALTER ANY USER'), 0) = 0 THEN 1 ELSE 0 END AS limited, \
         CASE WHEN w.writable = 1 THEN HAS_PERMS_BY_NAME(QUOTENAME(DB_NAME()), 'DATABASE', 'ALTER ANY USER') END \
         AS can_alter_users, \
         CASE WHEN w.writable = 1 THEN HAS_PERMS_BY_NAME(QUOTENAME(DB_NAME()), 'DATABASE', 'ALTER ANY ROLE') END \
         AS can_alter_roles \
         FROM (SELECT CASE WHEN CAST(DATABASEPROPERTYEX(DB_NAME(), 'Updateability') AS nvarchar(60)) = N'READ_WRITE' \
         THEN 1 ELSE 0 END AS writable) w) v \
         LEFT JOIN sys.database_principals p ON p.sid = @sid AND p.type NOT IN ('R', 'A') \
         LEFT JOIN sys.database_role_members m ON m.member_principal_id = p.principal_id \
         LEFT JOIN sys.database_principals r ON r.principal_id = m.role_principal_id ORDER BY r.name"
    );
    format!("EXEC {}.sys.sp_executesql {}, N'@sid varbinary(85)', @sid = @P1", quote_name(database), quote_text(&inner))
}

fn mapping(database: &str, status: SqlServerLoginMappingStatus) -> SqlServerLoginMapping {
    SqlServerLoginMapping {
        database: database.to_string(),
        status,
        user: None,
        default_schema: None,
        roles: Vec::new(),
        user_editable: false,
        roles_editable: false,
        error: None,
    }
}

/// Databases that need no query of their own.
fn skipped_status(state: Option<i32>, access: Option<i32>) -> Option<SqlServerLoginMappingStatus> {
    match (state, access) {
        (Some(0), Some(1)) => None,
        (Some(0), _) => Some(SqlServerLoginMappingStatus::NoAccess),
        _ => Some(SqlServerLoginMappingStatus::Offline),
    }
}

fn mapping_error_status(code: u32) -> SqlServerLoginMappingStatus {
    match code {
        229 | 916 => SqlServerLoginMappingStatus::NoAccess,
        // Offline, not recovered, restoring, or closed since the list was read.
        911 | 922 | 927 | 942 | 945 | 952 => SqlServerLoginMappingStatus::Offline,
        1222 => SqlServerLoginMappingStatus::TimedOut,
        _ => SqlServerLoginMappingStatus::Failed,
    }
}

/// One row of `mapping_sql`.
#[derive(Clone, Default)]
struct MappingRow {
    user: Option<String>,
    default_schema: Option<String>,
    role: Option<String>,
    limited: bool,
    can_alter_users: bool,
    can_alter_roles: bool,
}

fn mapping_from_rows(database: &str, rows: Vec<MappingRow>) -> SqlServerLoginMapping {
    let first = rows.first().cloned().unwrap_or(MappingRow { limited: true, ..Default::default() });
    // The owner of a database is always its dbo, whatever the user list says.
    let fixed = first.user.as_deref() == Some("dbo");
    let status = match (&first.user, first.limited) {
        (Some(_), _) => SqlServerLoginMappingStatus::Mapped,
        (None, true) => SqlServerLoginMappingStatus::Hidden,
        (None, false) => SqlServerLoginMappingStatus::Unmapped,
    };
    let known = status != SqlServerLoginMappingStatus::Hidden;
    SqlServerLoginMapping {
        user: first.user,
        default_schema: first.default_schema,
        roles: rows.into_iter().filter_map(|row| row.role).collect(),
        user_editable: known && !fixed && first.can_alter_users,
        roles_editable: known && !fixed && first.can_alter_roles,
        ..mapping(database, status)
    }
}

/// Finds the user of a login in every database. One unreachable database never
/// hides the others; it is reported with its own status instead.
pub struct SqlServerLoginMappingScan {
    sid: Vec<u8>,
    /// Name, state and access of the databases still to be read.
    pending: VecDeque<(String, Option<i32>, Option<i32>)>,
    checked: usize,
    deadline: Instant,
    /// The connection still waits for an answer and must not be used again.
    stalled: bool,
    result: SqlServerLoginMappings,
}

impl SqlServerLoginMappingScan {
    pub async fn start(client: &mut SqlServerClient, login: &str) -> Result<Self, String> {
        let row = first_row(client, LOGIN_SID_SQL, login).await?;
        let sid = row.try_get::<&[u8], _>(0).ok().flatten().ok_or("The login has no SID")?.to_vec();
        let databases = fetch(client, DATABASES_SQL, None).await.map_err(|error| error.to_string())?;
        let visibility = fetch_optional(client, DATABASE_VISIBILITY_SQL, None).await?;
        let limited = visibility.first().and_then(|row| int(row, 0)) == Some(1);
        Ok(Self {
            sid,
            pending: databases.iter().filter_map(|row| Some((text(row, 0)?, int(row, 1), int(row, 2)))).collect(),
            checked: 0,
            deadline: Instant::now() + MAPPING_BUDGET,
            stalled: false,
            result: SqlServerLoginMappings { limited, ..Default::default() },
        })
    }

    /// Reads databases for one slice. Returns true when nothing is left.
    pub async fn advance(&mut self, client: &mut SqlServerClient) -> Result<bool, String> {
        let slice = Instant::now() + MAPPING_SLICE;
        while Instant::now() < slice {
            let Some((database, state, access)) = self.pending.pop_front() else { return Ok(true) };
            let item = if let Some(status) = skipped_status(state, access) {
                mapping(&database, status)
            } else if self.checked == MAX_MAPPED_DATABASES || Instant::now() >= self.deadline {
                mapping(&database, SqlServerLoginMappingStatus::NotChecked)
            } else {
                self.checked += 1;
                match self.read(client, &database).await {
                    Ok(item) => item,
                    Err(error) => {
                        // The caller may reconnect and go on with this database.
                        self.pending.push_front((database, state, access));
                        return Err(error);
                    }
                }
            };
            self.result.items.push(item);
            if self.stalled {
                break;
            }
        }
        Ok(self.pending.is_empty())
    }

    async fn read(&mut self, client: &mut SqlServerClient, database: &str) -> Result<SqlServerLoginMapping, String> {
        let sql = mapping_sql(database);
        let sid = &self.sid;
        let read = async { client.query(sql, &[sid]).await?.into_first_result().await };
        match timeout(MAPPING_DATABASE_TIMEOUT, read).await {
            Ok(Ok(rows)) => {
                let rows = rows.iter().map(|row| MappingRow {
                    user: text(row, 0),
                    default_schema: text(row, 1),
                    role: text(row, 2),
                    limited: int(row, 3) == Some(1),
                    can_alter_users: int(row, 4) == Some(1),
                    can_alter_roles: int(row, 5) == Some(1),
                });
                Ok(mapping_from_rows(database, rows.collect()))
            }
            Ok(Err(tiberius::error::Error::Server(error))) => {
                let status = mapping_error_status(error.code());
                let message = (status == SqlServerLoginMappingStatus::Failed).then(|| error.message().to_string());
                Ok(SqlServerLoginMapping { error: message, ..mapping(database, status) })
            }
            Ok(Err(error)) => Err(error.to_string()),
            Err(_) => {
                self.stalled = true;
                // Best effort: the caller discards this connection either way.
                let _ = timeout(Duration::from_secs(1), client.send_attention()).await;
                Ok(mapping(database, SqlServerLoginMappingStatus::TimedOut))
            }
        }
    }

    /// True once after a database did not answer: the connection must be replaced.
    pub fn take_stalled(&mut self) -> bool {
        std::mem::take(&mut self.stalled)
    }

    pub fn finish(self) -> SqlServerLoginMappings {
        self.result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: i32, permission: &str, state: &str) -> PermissionRow {
        PermissionRow {
            class: 1,
            id,
            class_desc: "OBJECT_OR_COLUMN".into(),
            schema: Some("sales".into()),
            name: Some(format!("t{id}")),
            type_desc: Some("USER_TABLE".into()),
            permission: permission.into(),
            state: state.into(),
            grantor: Some("dbo".into()),
            ..Default::default()
        }
    }

    #[test]
    fn groups_permissions_by_securable_and_names_columns() {
        let column = PermissionRow { column_id: 2, column: Some("price".into()), ..row(1, "UPDATE", "D") };
        let hidden_column = PermissionRow { column_id: 3, ..row(1, "UPDATE", "R") };
        let (items, truncated) =
            group_permissions(vec![row(1, "SELECT", "W "), column, hidden_column, row(2, "INSERT", "G")]);
        assert!(!truncated);
        assert_eq!(items.len(), 2);
        let summary = items[0].permissions.iter().map(|p| (p.column.as_deref(), p.state)).collect::<Vec<_>>();
        assert_eq!(
            summary,
            [
                (None, SqlServerPermissionState::GrantWithGrantOption),
                (Some("price"), SqlServerPermissionState::Deny),
                (Some("#3"), SqlServerPermissionState::Revoke),
            ]
        );
    }

    #[test]
    fn reports_truncation_only_past_the_limit() {
        let rows = |count: i32| (0..count).map(|id| row(id, "SELECT", "G")).collect::<Vec<_>>();
        let (items, truncated) = group_permissions(rows(MAX_SECURABLES as i32));
        assert_eq!((items.len(), truncated), (MAX_SECURABLES, false));
        let (items, truncated) = group_permissions(rows(MAX_SECURABLES as i32 + 1));
        assert_eq!((items.len(), truncated), (MAX_SECURABLES, true));
        let one_table = (0..=MAX_PERMISSION_ROWS).map(|_| row(1, "SELECT", "G")).collect();
        let (items, truncated) = group_permissions(one_table);
        assert_eq!((items[0].permissions.len(), truncated), (MAX_PERMISSION_ROWS, true));
    }

    #[test]
    fn scripts_every_state_with_quoted_names() {
        let column = PermissionRow { column_id: 2, column: Some("a]b".into()), ..row(1, "UPDATE", "D") };
        let revoked = PermissionRow { column_id: 3, column: Some("c".into()), ..row(1, "SELECT", "R") };
        let denied = PermissionRow { grantor: Some("owner".into()), ..row(1, "DELETE", "D") };
        let delegated = PermissionRow { grantor: Some("lead".into()), ..row(1, "SELECT", "W") };
        let database =
            PermissionRow { class: 0, id: 0, schema: None, name: Some("app".into()), ..row(0, "CONNECT", "G") };
        let schema =
            PermissionRow { class: 3, id: 5, schema: None, name: Some("sales".into()), ..row(5, "EXECUTE", "G") };
        let role = PermissionRow {
            class: 4,
            id: 9,
            schema: None,
            name: Some("r".into()),
            type_desc: Some("DATABASE_ROLE".into()),
            ..row(9, "ALTER", "G")
        };
        let hidden = PermissionRow { schema: None, name: None, ..row(77, "SELECT", "G") };
        let (items, _) = group_permissions(vec![database, delegated, revoked, column, denied, schema, role, hidden]);
        assert_eq!(
            permissions_ddl("o]k", &items, true),
            "GRANT CONNECT TO [o]]k];\n\
             GRANT SELECT ON OBJECT::[sales].[t1] TO [o]]k] WITH GRANT OPTION AS [lead];\n\
             REVOKE SELECT ON OBJECT::[sales].[t1] ([c]) FROM [o]]k];\n\
             DENY UPDATE ON OBJECT::[sales].[t1] ([a]]b]) TO [o]]k];\n\
             DENY DELETE ON OBJECT::[sales].[t1] TO [o]]k];\n\
             GRANT EXECUTE ON SCHEMA::[sales] TO [o]]k];\n\
             GRANT ALTER ON ROLE::[r] TO [o]]k];\n\
             -- The permissions on securable 77 of class 1 cannot be scripted.\n\
             -- More permissions exist than DBX reads at once; this list is incomplete."
        );
    }

    #[test]
    fn database_names_cannot_leave_the_mapping_query() {
        let sql = mapping_sql("x]; DROP DATABASE y;--'");
        assert!(sql.starts_with("EXEC [x]]; DROP DATABASE y;--'].sys.sp_executesql N'SET LOCK_TIMEOUT "));
        // The database name appears once, as the quoted procedure prefix.
        assert_eq!(sql.matches("DROP DATABASE").count(), 1);
        assert!(sql.ends_with("', N'@sid varbinary(85)', @sid = @P1"));
    }

    #[test]
    fn databases_are_skipped_or_classified_without_failing_the_list() {
        use SqlServerLoginMappingStatus::*;
        assert_eq!(skipped_status(Some(0), Some(1)), None);
        assert_eq!(skipped_status(Some(0), Some(0)), Some(NoAccess));
        assert_eq!(skipped_status(Some(6), None), Some(Offline));
        for (code, status) in [(916, NoAccess), (942, Offline), (1222, TimedOut), (40515, Failed)] {
            assert_eq!(mapping_error_status(code), status);
        }
    }

    #[test]
    fn mapping_rows_become_one_user_with_its_roles() {
        let name = |value: &str| Some(value.to_string());
        let row = |user: &str, role: &str| MappingRow {
            user: name(user),
            default_schema: name("sales"),
            role: name(role),
            limited: true,
            can_alter_users: true,
            can_alter_roles: false,
        };
        let mapped = mapping_from_rows("app", vec![row("alice", "db_datareader"), row("alice", "db_owner")]);
        assert_eq!(mapped.status, SqlServerLoginMappingStatus::Mapped);
        assert!(mapped.user_editable && !mapped.roles_editable);
        assert_eq!((mapped.user, mapped.default_schema), (name("alice"), name("sales")));
        assert_eq!(mapped.roles, ["db_datareader", "db_owner"]);
        assert!(!mapping_from_rows("app", vec![row("dbo", "db_owner")]).user_editable);
        let empty = |limited| {
            let row = MappingRow { limited, can_alter_users: true, ..Default::default() };
            let mapping = mapping_from_rows("app", vec![row]);
            (mapping.status, mapping.user_editable)
        };
        assert_eq!(empty(false), (SqlServerLoginMappingStatus::Unmapped, true));
        // Creating a user where one may already exist unseen would be a guess.
        assert_eq!(empty(true), (SqlServerLoginMappingStatus::Hidden, false));
    }

    #[test]
    fn wire_format_is_stable() {
        assert_eq!(
            serde_json::to_value(SqlServerPermissionState::GrantWithGrantOption).unwrap(),
            "grant_with_grant_option"
        );
        let mappings = SqlServerLoginMappings {
            items: vec![mapping("app", SqlServerLoginMappingStatus::NotChecked)],
            limited: false,
        };
        assert_eq!(
            serde_json::to_value(mappings).unwrap(),
            serde_json::json!({ "items": [{ "database": "app", "status": "not_checked", "user": null, "default_schema": null, "roles": [], "user_editable": false, "roles_editable": false, "error": null }], "limited": false })
        );
    }
}
