//! Instance-level objects shown under the "Server Objects" folder.
//!
//! Only read access lives here. Linked servers predate this module and stay in
//! `sqlserver.rs`; this file adds the capability probe and server triggers.

use crate::sqlserver::SqlServerClient;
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

#[cfg(test)]
mod tests {
    use super::*;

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
