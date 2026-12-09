use std::collections::HashMap;

use crate::models::connection::ConnectionConfig;
use crate::production_safety::sql_references_disallowed_database_for_connection;
use crate::storage::{McpDatabaseScope, McpGlobalPolicy};
use serde::Deserialize;
use serde_json::Value;

/// Version used by rules that opt into scoped override semantics.
pub const MCP_EXECUTION_POLICY_VERSION: u8 = 1;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct McpConnectionGroupPath {
    pub ids: Vec<String>,
    pub names: Vec<String>,
}

#[derive(Deserialize)]
struct SidebarLayout {
    #[serde(default)]
    groups: Vec<SidebarGroup>,
    #[serde(default)]
    order: Vec<SidebarOrderEntry>,
}

#[derive(Deserialize)]
struct SidebarGroup {
    id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum SidebarOrderEntry {
    #[serde(rename = "group")]
    Group {
        id: String,
        children: Option<Vec<SidebarOrderEntry>>,
        #[serde(rename = "connectionIds")]
        connection_ids: Option<Vec<String>>,
    },
    #[serde(rename = "connection")]
    Connection { id: String },
}

/// Resolve each connection's stable group ids and display names from the
/// persisted sidebar tree. Legacy `connectionIds` group entries remain valid.
pub fn connection_group_paths(layout: &Value) -> Result<HashMap<String, McpConnectionGroupPath>, String> {
    let layout = serde_json::from_value::<SidebarLayout>(layout.clone())
        .map_err(|error| format!("INVALID_SIDEBAR_LAYOUT: {error}"))?;
    let groups = layout.groups.into_iter().map(|group| (group.id, group.name)).collect::<HashMap<_, _>>();
    let mut paths = HashMap::new();
    collect_connection_group_paths(&layout.order, &groups, &mut McpConnectionGroupPath::default(), &mut paths)?;
    Ok(paths)
}

fn collect_connection_group_paths(
    entries: &[SidebarOrderEntry],
    groups: &HashMap<String, String>,
    path: &mut McpConnectionGroupPath,
    paths: &mut HashMap<String, McpConnectionGroupPath>,
) -> Result<(), String> {
    for entry in entries {
        match entry {
            SidebarOrderEntry::Connection { id } => {
                paths.insert(id.clone(), path.clone());
            }
            SidebarOrderEntry::Group { id, children, connection_ids } => {
                let name =
                    groups.get(id).ok_or_else(|| format!("INVALID_SIDEBAR_LAYOUT: group '{id}' has no metadata"))?;
                path.ids.push(id.clone());
                path.names.push(name.clone());
                if let Some(children) = children {
                    collect_connection_group_paths(children, groups, path, paths)?;
                } else if let Some(connection_ids) = connection_ids {
                    for connection_id in connection_ids {
                        paths.insert(connection_id.clone(), path.clone());
                    }
                }
                path.ids.pop();
                path.names.pop();
            }
        }
    }
    Ok(())
}

pub fn policy_uses_connection_groups(policy: &McpGlobalPolicy) -> bool {
    !policy.allowed_group_ids.is_empty() || !policy.group_policies.is_empty()
}

pub fn policy_allows_connection(
    policy: &McpGlobalPolicy,
    group_path: Option<&McpConnectionGroupPath>,
    connection_id: &str,
) -> bool {
    policy.allowed_connection_ids.as_ref().is_none_or(|allowed| {
        allowed.iter().any(|id| id == connection_id)
            || group_path.is_some_and(|path| {
                path.ids.iter().any(|id| policy.allowed_group_ids.iter().any(|allowed| allowed == id))
            })
    })
}

pub fn policy_allows_tool(policy: &McpGlobalPolicy, tool_name: &str) -> bool {
    let Some(allowed) = policy.allowed_tool_names.as_ref() else { return true };
    if allowed.iter().any(|name| name == tool_name) {
        return true;
    }
    // Plugin wildcard entries: plugin tool names are discovered from sidecars
    // at runtime, so a static settings list cannot name them individually —
    // `dbx_<prefix>__*` exposes every tool of one plugin, `dbx_*__*` every
    // plugin. Static tools never contain the `__` separator, so a wildcard
    // cannot widen their access.
    let Some((prefix, _)) = tool_name.strip_prefix("dbx_").and_then(|rest| rest.split_once("__")) else {
        return false;
    };
    !prefix.is_empty() && allowed.iter().any(|name| name == "dbx_*__*" || name == &format!("dbx_{prefix}__*"))
}

/// Resolve an omitted or blank request database to the connection default.
pub fn resolve_database(requested: &str, configured: Option<&str>) -> String {
    let requested = requested.trim();
    if requested.is_empty() {
        configured.unwrap_or_default().trim().to_string()
    } else {
        requested.to_string()
    }
}

/// Compute the effective execution mode while preserving legacy rule ceilings.
/// Rules without the current version marker are never allowed to widen the
/// global policy, including when they contain fields added by a newer client.
pub fn effective_database_execution_policy(
    policy: &McpGlobalPolicy,
    connection_id: &str,
    database: &str,
) -> (bool, bool) {
    effective_database_execution_policy_with_groups(policy, &[], connection_id, database)
}

pub fn effective_database_execution_policy_with_groups(
    policy: &McpGlobalPolicy,
    group_ids: &[String],
    connection_id: &str,
    database: &str,
) -> (bool, bool) {
    let mut effective = (policy.read_only, policy.allow_dangerous_sql);
    for group_id in group_ids {
        if let Some(rule) = policy.group_policies.iter().find(|rule| rule.group_id == *group_id) {
            effective = (rule.read_only, !rule.read_only && rule.allow_dangerous_sql);
        }
    }
    let Some(rule) = policy.connection_policies.iter().find(|rule| rule.connection_id == connection_id) else {
        return effective;
    };

    if rule.execution_mode_policy_version == Some(MCP_EXECUTION_POLICY_VERSION) {
        if rule.execution_mode_configured {
            effective = (rule.read_only, !rule.read_only && rule.allow_dangerous_sql);
        }
        if let Some(database_policy) = rule.database_policies.iter().find(|rule| rule.database_name == database) {
            effective = (database_policy.read_only, !database_policy.read_only && database_policy.allow_dangerous_sql);
        }
    } else {
        // Legacy rules only carried a ceiling when the old UI had configured
        // an execution mode; scope-only rules inherited the global mode
        // untouched and must keep doing so instead of being narrowed by the
        // implicit (false, false) ceiling.
        if rule.execution_mode_configured {
            effective = apply_ceiling(effective, (rule.read_only, rule.allow_dangerous_sql));
        }
        if let Some(database_policy) = rule.database_policies.iter().find(|rule| rule.database_name == database) {
            effective = apply_ceiling(effective, (database_policy.read_only, database_policy.allow_dangerous_sql));
        }
    }
    effective
}

fn apply_ceiling(current: (bool, bool), ceiling: (bool, bool)) -> (bool, bool) {
    let read_only = current.0 || ceiling.0;
    (read_only, !read_only && current.1 && ceiling.1)
}

/// Whether an AI agent may write to this Salesforce connection through MCP.
///
/// A pure per-connection opt-in: no global or group setting can turn it on, and
/// a connection without a saved rule stays off. Callers still run every write
/// through the ordinary execution policy, so the global/connection read-only
/// modes, connection read-only protection and production protection all remain
/// upper bounds on top of this switch.
pub fn connection_allows_salesforce_dml(policy: &McpGlobalPolicy, connection_id: &str) -> bool {
    policy
        .connection_policies
        .iter()
        .find(|rule| rule.connection_id == connection_id)
        .is_some_and(|rule| rule.allow_salesforce_dml && !rule.read_only)
}

/// Reject a database outside the connection's configured database scope,
/// mirroring the MCP server: no rule or `All` admits every database,
/// `Selected` admits only the listed databases, and `None` admits none. The
/// scope applies whether or not per-database execution rules are configured.
pub fn ensure_database_in_connection_scope(
    policy: &McpGlobalPolicy,
    connection_id: &str,
    database: &str,
) -> Result<(), String> {
    let Some(rule) = policy.connection_policies.iter().find(|rule| rule.connection_id == connection_id) else {
        return Ok(());
    };
    match rule.database_scope {
        McpDatabaseScope::All => Ok(()),
        McpDatabaseScope::Selected if rule.allowed_databases.iter().any(|allowed| allowed == database) => Ok(()),
        McpDatabaseScope::Selected | McpDatabaseScope::None => Err(format!(
            "DATABASE_OUT_OF_SCOPE: Database \"{database}\" is not allowed by the connection access policy."
        )),
    }
}

/// Reject SQL outside the connection's database scope: the requested
/// database must be in scope, a `Selected` scope also bounds qualified
/// references to the listed databases, and qualified references are rejected
/// when database-specific execution rules are present and individual
/// referenced databases have not been evaluated.
pub fn ensure_sql_database_execution_scope(
    policy: &McpGlobalPolicy,
    connection: &ConnectionConfig,
    active_database: &str,
    sql: &str,
) -> Result<(), String> {
    ensure_database_in_connection_scope(policy, &connection.id, active_database)?;
    let Some(rule) = policy.connection_policies.iter().find(|rule| rule.connection_id == connection.id) else {
        return Ok(());
    };
    if matches!(rule.database_scope, McpDatabaseScope::Selected)
        && sql_references_disallowed_database_for_connection(sql, connection, active_database, &rule.allowed_databases)
    {
        return Err(
            "DATABASE_OUT_OF_SCOPE: SQL references a database that is not allowed by the connection access policy."
                .to_string(),
        );
    }
    if rule.database_policies.is_empty()
        || !sql_references_disallowed_database_for_connection(
            sql,
            connection,
            active_database,
            &[active_database.to_string()],
        )
    {
        return Ok(());
    }
    Err(
        "DATABASE_EXECUTION_POLICY_OUT_OF_SCOPE: SQL cannot reference another database while database-specific MCP execution permissions are configured."
            .to_string(),
    )
}

/// Return databases targeted by MongoDB `$out` and `$merge` stages.
pub fn mongo_pipeline_output_databases(pipeline_json: &str, active_database: &str) -> Result<Vec<String>, String> {
    let stages = serde_json::from_str::<serde_json::Value>(pipeline_json)
        .ok()
        .and_then(|value| value.as_array().cloned())
        .ok_or_else(|| "QUERY_ERROR: MongoDB aggregate pipeline must be a JSON array.".to_string())?;
    let mut databases = Vec::new();
    for stage in stages {
        let Some(stage) = stage.as_object() else { continue };
        for key in ["$out", "$merge"] {
            let Some(target) = stage.get(key) else { continue };
            let database = match target {
                serde_json::Value::String(_) => active_database.to_string(),
                serde_json::Value::Object(target) => target
                    .get("db")
                    .or_else(|| {
                        target.get("into").and_then(serde_json::Value::as_object).and_then(|into| into.get("db"))
                    })
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or(active_database)
                    .to_string(),
                _ => return Err("QUERY_ERROR: MongoDB aggregate output target must be a string or object.".to_string()),
            };
            databases.push(database);
        }
    }
    Ok(databases)
}

/// Reject cross-database MongoDB writes while database-specific rules exist.
pub fn ensure_mongo_database_execution_scope(
    policy: &McpGlobalPolicy,
    connection_id: &str,
    active_database: &str,
    pipeline_json: &str,
) -> Result<(), String> {
    let has_database_policies = policy
        .connection_policies
        .iter()
        .find(|rule| rule.connection_id == connection_id)
        .is_some_and(|rule| !rule.database_policies.is_empty());
    if !has_database_policies {
        return Ok(());
    }
    if mongo_pipeline_output_databases(pipeline_json, active_database)?
        .into_iter()
        .any(|database| database != active_database)
    {
        return Err(
            "DATABASE_EXECUTION_POLICY_OUT_OF_SCOPE: MongoDB aggregation cannot target another database while database-specific MCP execution permissions are configured."
                .to_string(),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        connection_allows_salesforce_dml, effective_database_execution_policy, ensure_database_in_connection_scope,
        ensure_sql_database_execution_scope, resolve_database, MCP_EXECUTION_POLICY_VERSION,
    };
    use crate::models::connection::{ConnectionConfig, DatabaseType};
    use crate::storage::{McpConnectionPolicy, McpDatabasePolicy, McpDatabaseScope, McpGlobalPolicy};

    fn policy(version: Option<u8>) -> McpGlobalPolicy {
        McpGlobalPolicy {
            read_only: true,
            connection_policies: vec![McpConnectionPolicy {
                connection_id: "conn".to_string(),
                read_only: false,
                allow_dangerous_sql: false,
                execution_mode_configured: true,
                execution_mode_policy_version: version,
                database_scope: Default::default(),
                allowed_databases: Vec::new(),
                database_policies: vec![McpDatabasePolicy {
                    database_name: "db".to_string(),
                    read_only: false,
                    allow_dangerous_sql: true,
                }],
                allow_salesforce_dml: false,
            }],
            ..Default::default()
        }
    }

    #[test]
    fn legacy_rules_cannot_widen_global_read_only() {
        assert_eq!(effective_database_execution_policy(&policy(None), "conn", "db"), (true, false));
    }

    #[test]
    fn current_rules_use_database_override() {
        assert_eq!(
            effective_database_execution_policy(&policy(Some(MCP_EXECUTION_POLICY_VERSION)), "conn", "db"),
            (false, true)
        );
    }

    #[test]
    fn legacy_connection_ceiling_is_preserved_for_safe_write_rule() {
        let mut policy = policy(None);
        policy.read_only = false;
        policy.allow_dangerous_sql = true;
        policy.connection_policies[0].allow_dangerous_sql = false;
        policy.connection_policies[0].database_policies.clear();
        assert_eq!(effective_database_execution_policy(&policy, "conn", "db"), (false, false));
    }

    #[test]
    fn legacy_scope_only_rules_inherit_global_mode() {
        let mut policy = policy(None);
        policy.read_only = false;
        policy.allow_dangerous_sql = true;
        policy.connection_policies[0].execution_mode_configured = false;
        policy.connection_policies[0].database_policies.clear();
        // Old-UI scope-only rules (configured=false, no mode saved) inherited
        // the global mode verbatim; the implicit (false, false) values must
        // not narrow allow_dangerous_sql on upgrade.
        assert_eq!(effective_database_execution_policy(&policy, "conn", "db"), (false, true));
    }

    #[test]
    fn blank_database_uses_connection_default() {
        assert_eq!(resolve_database("  ", Some("sample")), "sample");
        assert_eq!(resolve_database("analytics", Some("sample")), "analytics");
    }

    #[test]
    fn salesforce_dml_needs_an_explicit_connection_opt_in() {
        // No rule for the connection at all → off, whatever the global mode says.
        let mut open = policy(Some(MCP_EXECUTION_POLICY_VERSION));
        open.read_only = false;
        assert!(!connection_allows_salesforce_dml(&open, "other"));
        assert!(!connection_allows_salesforce_dml(&open, "conn"));

        open.connection_policies[0].allow_salesforce_dml = true;
        assert!(connection_allows_salesforce_dml(&open, "conn"));
    }

    #[test]
    fn connection_scope_applies_without_database_policies() {
        let mut policy = policy(Some(MCP_EXECUTION_POLICY_VERSION));
        policy.connection_policies[0].database_policies.clear();

        policy.connection_policies[0].database_scope = McpDatabaseScope::Selected;
        policy.connection_policies[0].allowed_databases = vec!["db".to_string()];
        assert!(ensure_database_in_connection_scope(&policy, "conn", "db").is_ok());
        assert!(ensure_database_in_connection_scope(&policy, "conn", "other").is_err());

        policy.connection_policies[0].database_scope = McpDatabaseScope::None;
        assert!(ensure_database_in_connection_scope(&policy, "conn", "db").is_err());

        policy.connection_policies[0].database_scope = McpDatabaseScope::All;
        assert!(ensure_database_in_connection_scope(&policy, "conn", "other").is_ok());
        assert!(ensure_database_in_connection_scope(&policy, "unruled", "other").is_ok());
    }

    fn sql_scope_connection(db_type: DatabaseType) -> ConnectionConfig {
        serde_json::from_value(serde_json::json!({
            "id": "conn",
            "name": "Scope fixture",
            "db_type": db_type,
            "host": "fixture.invalid",
            "port": 3306,
            "username": "fixture",
            "password": "",
            "database": "db",
        }))
        .unwrap()
    }

    #[test]
    fn mysql_insert_scope_checks_the_destination_and_reads_with_the_same_policy() {
        let connection = sql_scope_connection(DatabaseType::Mysql);
        let mut selected = policy(Some(MCP_EXECUTION_POLICY_VERSION));
        let rule = &mut selected.connection_policies[0];
        rule.database_scope = McpDatabaseScope::Selected;
        rule.allowed_databases = vec!["db".into(), "neighbor".into()];
        rule.database_policies.clear();

        for sql in [
            "INSERT INTO entries (id) VALUES (1)",
            "INSERT INTO db.entries (id) VALUES (ABS(1))",
            r#"INSERT /* regular comment */ INTO db.entries (name) VALUES ('# -- "fixture"')"#,
            "INSERT INTO neighbor.entries (id) SELECT id FROM db.source_rows",
            "EXPLAIN INSERT INTO db.entries (id) WITH visible AS (SELECT id FROM neighbor.source_rows) SELECT id FROM visible",
        ] {
            assert!(ensure_sql_database_execution_scope(&selected, &connection, "db", sql).is_ok(), "{sql}");
        }
        for sql in [
            "INSERT INTO excluded.entries (id) VALUES (1)",
            "INSERT INTO db.entries (id) WITH hidden AS (SELECT id FROM excluded.source_rows) SELECT id FROM hidden",
            "INSERT INTO db.entries (id) VALUES (1) ON DUPLICATE KEY UPDATE id = (SELECT id FROM excluded.defaults)",
            "INSERT INTO db.invalid.entries (id) SELECT id FROM db.source_rows",
        ] {
            let error = ensure_sql_database_execution_scope(&selected, &connection, "db", sql).unwrap_err();
            assert!(error.starts_with("DATABASE_OUT_OF_SCOPE:"), "{error}");
        }

        selected.connection_policies[0].database_policies.push(McpDatabasePolicy {
            database_name: "neighbor".to_string(),
            read_only: true,
            allow_dangerous_sql: false,
        });
        let sql =
            "INSERT INTO db.entries (id) VALUES (1) ON DUPLICATE KEY UPDATE id = (SELECT id FROM neighbor.defaults)";
        let error = ensure_sql_database_execution_scope(&selected, &connection, "db", sql).unwrap_err();
        assert!(error.starts_with("DATABASE_EXECUTION_POLICY_OUT_OF_SCOPE:"), "{error}");
        assert!(ensure_sql_database_execution_scope(&McpGlobalPolicy::default(), &connection, "db", sql).is_ok());
    }

    #[test]
    fn doris_keeps_its_existing_insert_cte_and_literal_scope_checks() {
        let connection = sql_scope_connection(DatabaseType::Doris);
        let mut selected = policy(Some(MCP_EXECUTION_POLICY_VERSION));
        selected.connection_policies[0].database_scope = McpDatabaseScope::Selected;
        selected.connection_policies[0].allowed_databases = vec!["db".into()];

        for sql in [
            r"INSERT INTO db.entries (name) VALUES ('fixture\\path')",
            "INSERT INTO db.entries (id, seq) WITH visible AS (SELECT id FROM db.source_rows) SELECT id, 1 FROM visible",
        ] {
            assert!(ensure_sql_database_execution_scope(&selected, &connection, "db", sql).is_ok(), "{sql}");
        }
    }

    #[test]
    fn restricted_mysql_keeps_large_literal_inserts_with_one_provable_destination() {
        let connection = sql_scope_connection(DatabaseType::Mysql);
        let mut selected = policy(Some(MCP_EXECUTION_POLICY_VERSION));
        selected.connection_policies[0].database_scope = McpDatabaseScope::Selected;
        selected.connection_policies[0].allowed_databases = vec!["db".into()];

        let numeric_rows = vec!["(1)"; 5_000].join(",");
        let qualified = format!("INSERT INTO db.entries (id) VALUES {numeric_rows}");
        assert!(ensure_sql_database_execution_scope(&selected, &connection, "db", &qualified).is_ok());
        let literals = vec!["(-1, 'fixture', DEFAULT, NULL)"; 5_000].join(",");
        let unqualified = format!("INSERT INTO `entries` (`id`, `name`, `flag`, `note`) VALUES {literals};");
        assert!(ensure_sql_database_execution_scope(&selected, &connection, "db", &unqualified).is_ok());

        for sql in [
            format!("INSERT INTO excluded.entries (id) VALUES {numeric_rows}"),
            format!("INSERT INTO db.entries (id) VALUES {numeric_rows},"),
            format!("{qualified}, (1, 2)"),
            format!("{qualified}, (ABS(1))"),
            format!("{qualified} ON DUPLICATE KEY UPDATE id = 1"),
            format!("{qualified}; INSERT INTO db.entries (id) VALUES (1)"),
            format!("{qualified} /*!80000 ON DUPLICATE KEY UPDATE id = 1 */"),
        ] {
            let error = ensure_sql_database_execution_scope(&selected, &connection, "db", &sql).unwrap_err();
            assert!(error.starts_with("DATABASE_OUT_OF_SCOPE:"), "{error}");
        }
        selected.connection_policies[0].allowed_databases.push("neighbor".into());
        let sql = format!("INSERT INTO neighbor.entries (id) VALUES {numeric_rows}");
        let error = ensure_sql_database_execution_scope(&selected, &connection, "db", &sql).unwrap_err();
        assert!(error.starts_with("DATABASE_EXECUTION_POLICY_OUT_OF_SCOPE:"), "{error}");
    }

    #[test]
    fn restricted_mysql_large_insert_distinguishes_optimizer_hints_from_comments_and_literals() {
        let connection = sql_scope_connection(DatabaseType::Mysql);
        let mut selected = policy(Some(MCP_EXECUTION_POLICY_VERSION));
        selected.connection_policies[0].database_scope = McpDatabaseScope::Selected;
        selected.connection_policies[0].allowed_databases = vec!["db".into()];

        let rows = vec!["('/*+ QB_NAME(fixture) */')"; 5_000].join(",");
        let ordinary = format!("INSERT /* + ordinary comment */ INTO db.entries (name) VALUES {rows};");
        assert!(ensure_sql_database_execution_scope(&selected, &connection, "db", &ordinary).is_ok());

        for sql in [
            format!("INSERT /*+ QB_NAME(fixture) */ INTO db.entries (name) VALUES {rows};"),
            format!("INSERT INTO db.entries (name) VALUES {rows}; /*+ QB_NAME(fixture) */"),
        ] {
            let error = ensure_sql_database_execution_scope(&selected, &connection, "db", &sql).unwrap_err();
            assert!(error.starts_with("DATABASE_OUT_OF_SCOPE:"), "{error}");
        }
    }

    #[test]
    fn salesforce_dml_opt_in_is_void_on_a_read_only_connection_rule() {
        let mut policy = policy(Some(MCP_EXECUTION_POLICY_VERSION));
        policy.connection_policies[0].allow_salesforce_dml = true;
        policy.connection_policies[0].read_only = true;
        // `normalized()` already clears the flag for read-only rules; this keeps a
        // hand-built or legacy policy from sneaking a write through.
        assert!(!connection_allows_salesforce_dml(&policy, "conn"));
    }
}
