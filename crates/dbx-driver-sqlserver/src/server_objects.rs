//! Instance-level objects shown under the "Server Objects" folder.
//!
//! Nothing here changes the server. Listing and browsing linked servers
//! predates this module and stays in `sqlserver.rs`; this file adds the
//! capability probe, server triggers, and the properties and connection test
//! of one linked server.

use crate::sqlserver::{capture_sqlserver_messages, SqlServerClient};
use serde::{Deserialize, Serialize};

const SERVER_OBJECT_SUPPORT_SQL: &str = "SELECT CONVERT(int, SERVERPROPERTY(N'EngineEdition')) AS engine_edition";

/// One row per trigger and event. A trigger created on an event group
/// (`DDL_LOGIN_EVENTS`) is expanded by the server into every member event, so
/// the group name wins to match the event list of the CREATE TRIGGER statement.
const SERVER_TRIGGERS_SQL: &str = "\
    SELECT DISTINCT t.object_id, t.name, RTRIM(t.type) AS trigger_type, CONVERT(int, t.is_disabled) AS is_disabled, \
           CONVERT(varchar(19), t.create_date, 120) AS created_at, \
           CONVERT(varchar(19), t.modify_date, 120) AS modified_at, \
           COALESCE(e.event_group_type_desc, e.type_desc) AS event_name \
    FROM sys.server_triggers t \
    LEFT JOIN sys.server_trigger_events e ON e.object_id = t.object_id \
    ORDER BY t.name, event_name";

/// Catalog views silently omit triggers the login may not see, so an empty list
/// is only conclusive together with this permission.
const SERVER_DEFINITION_PERMISSION_SQL: &str =
    "SELECT CONVERT(int, HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW ANY DEFINITION')) AS can_view_definitions";

const SERVER_TRIGGER_DEFINITION_SQL: &str = "\
    SELECT RTRIM(t.type) AS trigger_type, m.definition, \
           CONVERT(int, HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW ANY DEFINITION')) AS can_view_definitions \
    FROM sys.server_triggers t \
    LEFT JOIN sys.server_sql_modules m ON m.object_id = t.object_id \
    WHERE t.name = @P1";

/// The server returns NULL for `provider_string` without ALTER ANY LINKED
/// SERVER, and leaves out login mappings the login may not see. SQL Server 2022
/// also wants VIEW SERVER SECURITY STATE for those; older versions do not know
/// that permission and return NULL, which must not count as missing.
const LINKED_SERVER_PROPERTIES_SQL: &str = "\
    SELECT s.server_id, s.name, s.product, s.provider, s.data_source, s.location, s.provider_string, s.[catalog], \
           s.collation_name, s.connect_timeout, s.query_timeout, \
           CONVERT(int, s.is_collation_compatible) AS collation_compatible, \
           CONVERT(int, s.is_data_access_enabled) AS data_access, \
           CONVERT(int, s.is_remote_login_enabled) AS rpc, \
           CONVERT(int, s.is_rpc_out_enabled) AS rpc_out, \
           CONVERT(int, s.uses_remote_collation) AS use_remote_collation, \
           CONVERT(int, s.is_remote_proc_transaction_promotion_enabled) AS promote_rpc_transactions, \
           CONVERT(int, HAS_PERMS_BY_NAME(NULL, NULL, N'ALTER ANY LINKED SERVER')) AS can_alter_linked_servers, \
           CONVERT(int, HAS_PERMS_BY_NAME(NULL, NULL, N'ALTER ANY LOGIN')) AS can_alter_logins, \
           CONVERT(int, HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW SERVER SECURITY STATE')) AS can_view_security_state, \
           CONVERT(int, s.lazy_schema_validation) AS lazy_schema_validation \
    FROM sys.servers s \
    WHERE s.is_linked = 1 AND s.name = @P1";

/// Principal 0 stands for every login without a mapping of its own. Passwords
/// are not exposed by any catalog view.
const LINKED_SERVER_LOGINS_SQL: &str = "\
    SELECT l.local_principal_id, p.name, CONVERT(int, l.uses_self_credential) AS uses_self, l.remote_name \
    FROM sys.linked_logins l \
    LEFT JOIN sys.server_principals p ON p.principal_id = l.local_principal_id \
    WHERE l.server_id = @P1 \
    ORDER BY p.name, l.local_principal_id";

const TEST_LINKED_SERVER_SQL: &str = "EXEC master.dbo.sp_testlinkedserver @P1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerServerObjectSupport {
    pub linked_servers: bool,
    pub server_triggers: bool,
}

impl SqlServerServerObjectSupport {
    /// Connections that do not use the native driver keep the linked-server
    /// entry they always had and gain nothing new.
    pub const LINKED_SERVERS_ONLY: Self = Self { linked_servers: true, server_triggers: false };
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerServerTriggerInfo {
    pub name: String,
    pub enabled: bool,
    pub events: Vec<String>,
    pub is_clr: bool,
    pub created_at: Option<String>,
    pub modified_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerServerTriggerList {
    pub triggers: Vec<SqlServerServerTriggerInfo>,
    /// False when the login may be missing triggers it has no permission to see.
    pub can_view_definitions: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlServerServerTriggerDefinitionStatus {
    Available,
    Encrypted,
    PermissionDenied,
    Clr,
    NotFound,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerServerTriggerDefinition {
    pub status: SqlServerServerTriggerDefinitionStatus,
    pub definition: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerLinkedServerLogin {
    /// None when the login exists but its name may not be seen.
    pub local_login: Option<String>,
    pub uses_self_credential: bool,
    pub remote_user: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerLinkedServerProperties {
    pub name: String,
    pub product: Option<String>,
    pub provider: Option<String>,
    pub data_source: Option<String>,
    pub location: Option<String>,
    pub provider_string: Option<String>,
    /// False when `provider_string` is empty only because the login may not read it.
    pub can_view_provider_string: bool,
    pub catalog: Option<String>,
    pub collation_compatible: bool,
    pub data_access: bool,
    pub rpc: bool,
    pub rpc_out: bool,
    pub use_remote_collation: bool,
    pub collation_name: Option<String>,
    pub connect_timeout: i32,
    pub query_timeout: i32,
    pub promote_rpc_transactions: bool,
    pub lazy_schema_validation: bool,
    pub logins: Vec<SqlServerLinkedServerLogin>,
    /// The mapping for every login that has none of its own.
    pub default_login: Option<SqlServerLinkedServerLogin>,
    /// False when mappings, including the default one, may exist but not be visible.
    pub can_view_all_logins: bool,
    /// ALTER ANY LINKED SERVER, which the server options need.
    pub can_alter_server: bool,
    /// ALTER ANY LOGIN, which the login mappings need.
    pub can_alter_logins: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlServerLinkedServerTest {
    Connected,
    TimedOut,
}

fn can_view_all_linked_logins(
    alter_linked_servers: Option<i32>,
    alter_logins: Option<i32>,
    view_security_state: Option<i32>,
) -> bool {
    (alter_linked_servers == Some(1) || alter_logins == Some(1)) && view_security_state != Some(0)
}

/// Splits off the mapping of principal 0, which has no name of its own.
fn split_linked_logins(
    rows: impl IntoIterator<Item = (i32, SqlServerLinkedServerLogin)>,
) -> (Vec<SqlServerLinkedServerLogin>, Option<SqlServerLinkedServerLogin>) {
    let mut default_login = None;
    let mut logins = Vec::new();
    for (principal_id, login) in rows {
        if principal_id == 0 {
            default_login = Some(SqlServerLinkedServerLogin { local_login: None, ..login });
        } else {
            logins.push(login);
        }
    }
    (logins, default_login)
}

fn is_permission_error(error: &tiberius::error::Error) -> bool {
    // 229/230: object or column permission, 297/300: server permission.
    matches!(error.code(), Some(229 | 230 | 297 | 300))
}

fn server_object_support(engine_edition: Option<i32>) -> SqlServerServerObjectSupport {
    // 5 = Azure SQL Database, 6 = Synapse dedicated pool, 11 = Synapse
    // serverless / Fabric warehouse, 12 = SQL database in Fabric. None of them
    // exposes instance-level objects. Unknown editions stay visible.
    let supported = !matches!(engine_edition, Some(5 | 6 | 11 | 12));
    SqlServerServerObjectSupport { linked_servers: supported, server_triggers: supported }
}

struct ServerTriggerRow {
    object_id: i32,
    name: String,
    trigger_type: String,
    disabled: bool,
    created_at: Option<String>,
    modified_at: Option<String>,
    event: Option<String>,
}

fn is_clr_trigger(trigger_type: &str) -> bool {
    trigger_type.trim().eq_ignore_ascii_case("TA")
}

fn group_server_trigger_rows(rows: impl IntoIterator<Item = ServerTriggerRow>) -> Vec<SqlServerServerTriggerInfo> {
    let mut triggers: Vec<(i32, SqlServerServerTriggerInfo)> = Vec::new();
    for row in rows {
        if triggers.last().is_none_or(|(object_id, _)| *object_id != row.object_id) {
            triggers.push((
                row.object_id,
                SqlServerServerTriggerInfo {
                    name: row.name,
                    enabled: !row.disabled,
                    events: Vec::new(),
                    is_clr: is_clr_trigger(&row.trigger_type),
                    created_at: row.created_at,
                    modified_at: row.modified_at,
                },
            ));
        }
        if let (Some((_, trigger)), Some(event)) = (triggers.last_mut(), row.event) {
            if !trigger.events.contains(&event) {
                trigger.events.push(event);
            }
        }
    }
    triggers.into_iter().map(|(_, trigger)| trigger).collect()
}

fn server_trigger_definition(
    trigger_type: &str,
    definition: Option<&str>,
    can_view_definitions: bool,
) -> SqlServerServerTriggerDefinition {
    use SqlServerServerTriggerDefinitionStatus::*;
    let status = if definition.is_some() {
        Available
    } else if is_clr_trigger(trigger_type) {
        Clr
    } else if can_view_definitions {
        // The server returns NULL for both causes; with the permission in hand
        // only WITH ENCRYPTION is left.
        Encrypted
    } else {
        PermissionDenied
    };
    SqlServerServerTriggerDefinition { status, definition: definition.map(str::to_string) }
}

pub async fn get_server_object_support(client: &mut SqlServerClient) -> Result<SqlServerServerObjectSupport, String> {
    let stream = client.query(SERVER_OBJECT_SUPPORT_SQL, &[]).await.map_err(|e| e.to_string())?;
    let row = stream.into_row().await.map_err(|e| e.to_string())?;
    Ok(server_object_support(row.and_then(|row| row.get::<i32, _>(0))))
}

pub async fn list_server_triggers(client: &mut SqlServerClient) -> Result<SqlServerServerTriggerList, String> {
    let stream = client.query(SERVER_TRIGGERS_SQL, &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    let text =
        |row: &tiberius::Row, index: usize| row.get::<&str, _>(index).filter(|v| !v.is_empty()).map(str::to_string);
    let triggers = group_server_trigger_rows(rows.iter().map(|row| ServerTriggerRow {
        object_id: row.get::<i32, _>(0).unwrap_or_default(),
        name: text(row, 1).unwrap_or_default(),
        trigger_type: text(row, 2).unwrap_or_default(),
        disabled: row.get::<i32, _>(3).unwrap_or_default() != 0,
        created_at: text(row, 4),
        modified_at: text(row, 5),
        event: text(row, 6),
    }));

    let stream = client.query(SERVER_DEFINITION_PERMISSION_SQL, &[]).await.map_err(|e| e.to_string())?;
    let row = stream.into_row().await.map_err(|e| e.to_string())?;
    let can_view_definitions = row.and_then(|row| row.get::<i32, _>(0)) == Some(1);
    Ok(SqlServerServerTriggerList { triggers, can_view_definitions })
}

pub async fn get_server_trigger_definition(
    client: &mut SqlServerClient,
    name: &str,
) -> Result<SqlServerServerTriggerDefinition, String> {
    let stream = client.query(SERVER_TRIGGER_DEFINITION_SQL, &[&name]).await.map_err(|e| e.to_string())?;
    let Some(row) = stream.into_row().await.map_err(|e| e.to_string())? else {
        return Ok(SqlServerServerTriggerDefinition {
            status: SqlServerServerTriggerDefinitionStatus::NotFound,
            definition: None,
        });
    };
    Ok(server_trigger_definition(
        row.get::<&str, _>(0).unwrap_or(""),
        row.get::<&str, _>(1),
        row.get::<i32, _>(2) == Some(1),
    ))
}

async fn linked_server_logins(
    client: &mut SqlServerClient,
    server_id: i32,
) -> Result<Vec<(i32, SqlServerLinkedServerLogin)>, tiberius::error::Error> {
    let rows = client.query(LINKED_SERVER_LOGINS_SQL, &[&server_id]).await?.into_first_result().await?;
    Ok(rows
        .iter()
        .map(|row| {
            (
                row.get::<i32, _>(0).unwrap_or_default(),
                SqlServerLinkedServerLogin {
                    local_login: row.get::<&str, _>(1).map(str::to_string),
                    uses_self_credential: row.get::<i32, _>(2) == Some(1),
                    remote_user: row.get::<&str, _>(3).filter(|name| !name.is_empty()).map(str::to_string),
                },
            )
        })
        .collect())
}

/// `None` when the server does not exist or the login may not see it, which the
/// catalog view does not tell apart.
pub async fn get_linked_server_properties(
    client: &mut SqlServerClient,
    name: &str,
) -> Result<Option<SqlServerLinkedServerProperties>, String> {
    let stream = client.query(LINKED_SERVER_PROPERTIES_SQL, &[&name]).await.map_err(|e| e.to_string())?;
    let Some(row) = stream.into_row().await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let text = |index: usize| row.get::<&str, _>(index).filter(|value| !value.is_empty()).map(str::to_string);
    let number = |index: usize| row.get::<i32, _>(index);
    let flag = |index: usize| number(index) == Some(1);

    let mut can_view_all_logins = can_view_all_linked_logins(number(17), number(18), number(19));
    let rows = match linked_server_logins(client, number(0).unwrap_or_default()).await {
        Ok(rows) => rows,
        // The other pages are still worth showing.
        Err(error) if is_permission_error(&error) => {
            can_view_all_logins = false;
            Vec::new()
        }
        Err(error) => return Err(error.to_string()),
    };
    let (logins, default_login) = split_linked_logins(rows);
    Ok(Some(SqlServerLinkedServerProperties {
        name: text(1).unwrap_or_default(),
        product: text(2),
        provider: text(3),
        data_source: text(4),
        location: text(5),
        provider_string: text(6),
        can_view_provider_string: flag(17),
        catalog: text(7),
        collation_name: text(8),
        connect_timeout: number(9).unwrap_or_default(),
        query_timeout: number(10).unwrap_or_default(),
        collation_compatible: flag(11),
        data_access: flag(12),
        rpc: flag(13),
        rpc_out: flag(14),
        use_remote_collation: flag(15),
        promote_rpc_transactions: flag(16),
        lazy_schema_validation: flag(20),
        logins,
        default_login,
        can_view_all_logins,
        can_alter_server: flag(17),
        can_alter_logins: flag(18),
    }))
}

/// Providers send the cause ("Login timeout expired") as messages beside a
/// rather general error, so both are kept.
fn linked_server_test_error(error: String, messages: Vec<String>) -> String {
    std::iter::once(error)
        .chain(messages.into_iter().filter(|message| !message.trim().is_empty()))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Opens a connection to the linked server and changes nothing.
pub async fn test_linked_server(client: &mut SqlServerClient, name: &str) -> Result<(), String> {
    let (result, messages) = capture_sqlserver_messages(client.execute(TEST_LINKED_SERVER_SQL, &[&name])).await;
    result.map(|_| ()).map_err(|error| linked_server_test_error(error.to_string(), messages))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linked_logins_count_as_complete_only_with_the_permission_to_see_them_all() {
        // Before SQL Server 2022 the last permission does not exist.
        assert!(can_view_all_linked_logins(Some(1), Some(0), None));
        assert!(can_view_all_linked_logins(Some(0), Some(1), Some(1)));
        assert!(!can_view_all_linked_logins(Some(0), Some(0), None));
        assert!(!can_view_all_linked_logins(None, None, Some(1)));
        assert!(!can_view_all_linked_logins(Some(1), Some(1), Some(0)));
    }

    #[test]
    fn a_failed_test_keeps_the_cause_the_provider_reports() {
        let messages = vec!["Login timeout expired".to_string(), " ".to_string()];
        assert_eq!(linked_server_test_error("error 53".to_string(), messages), "error 53\nLogin timeout expired");
        assert_eq!(serde_json::to_value(SqlServerLinkedServerTest::TimedOut).unwrap(), "timed_out");
    }

    #[test]
    fn the_default_mapping_is_separate_and_unreadable_names_are_kept() {
        let login = |name: Option<&str>, remote: Option<&str>| SqlServerLinkedServerLogin {
            local_login: name.map(str::to_string),
            uses_self_credential: remote.is_none(),
            remote_user: remote.map(str::to_string),
        };
        let (logins, default_login) =
            split_linked_logins([(0, login(None, None)), (7, login(None, Some("r"))), (8, login(Some("app"), None))]);
        assert_eq!(logins, [login(None, Some("r")), login(Some("app"), None)]);
        assert!(default_login.unwrap().uses_self_credential);
        assert_eq!(split_linked_logins([(8, login(Some("app"), None))]).1, None);
    }

    fn row(object_id: i32, name: &str, disabled: bool, event: Option<&str>) -> ServerTriggerRow {
        ServerTriggerRow {
            object_id,
            name: name.to_string(),
            trigger_type: "TR".to_string(),
            disabled,
            created_at: Some("2024-01-02 03:04:05".to_string()),
            modified_at: None,
            event: event.map(str::to_string),
        }
    }

    #[test]
    fn cloud_databases_hide_server_objects_and_instances_keep_them() {
        for edition in [5, 6, 11, 12] {
            let support = server_object_support(Some(edition));
            assert!(!support.linked_servers && !support.server_triggers, "{edition}");
        }
        // Boxed editions, Managed Instance (8) and SQL Edge (9).
        for edition in [Some(1), Some(2), Some(3), Some(4), Some(8), Some(9), None] {
            let support = server_object_support(edition);
            assert!(support.linked_servers && support.server_triggers, "{edition:?}");
        }
    }

    #[test]
    fn trigger_rows_are_grouped_with_state_and_events() {
        let triggers = group_server_trigger_rows([
            row(1, "audit_ddl", false, Some("CREATE_DATABASE")),
            row(1, "audit_ddl", false, Some("DDL_LOGIN_EVENTS")),
            row(1, "audit_ddl", false, Some("DDL_LOGIN_EVENTS")),
            row(2, "limit_logon", true, Some("LOGON")),
            row(3, "no_events", false, None),
        ]);
        assert_eq!(triggers.len(), 3);
        assert_eq!(triggers[0].events, ["CREATE_DATABASE", "DDL_LOGIN_EVENTS"]);
        assert!(triggers[0].enabled);
        assert_eq!(triggers[1].events, ["LOGON"]);
        assert!(!triggers[1].enabled);
        assert!(triggers[2].events.is_empty());
    }

    #[test]
    fn missing_definitions_are_explained() {
        use SqlServerServerTriggerDefinitionStatus::*;
        let available = server_trigger_definition("TR", Some("CREATE TRIGGER x"), false);
        assert_eq!(available.status, Available);
        assert_eq!(available.definition.as_deref(), Some("CREATE TRIGGER x"));
        assert_eq!(server_trigger_definition("TR", None, true).status, Encrypted);
        assert_eq!(server_trigger_definition("TR", None, false).status, PermissionDenied);
        assert_eq!(server_trigger_definition("TA", None, true).status, Clr);
        assert_eq!(serde_json::to_value(PermissionDenied).unwrap(), "permission_denied");
    }
}
