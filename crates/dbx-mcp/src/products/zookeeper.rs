//! Read one explicitly granted logical path. Neither discovery nor policy
//! evaluation contacts the ensemble or infers a grant from a parent path.
use dbx_core::{
    agent_kv::{kv_get_core, KvGetResponse},
    connection::AppState,
    mcp_access::{valid_zookeeper_path, McpAccessLevel, McpAccessPolicy, McpRuleTarget, McpSubScopeMode},
    models::connection::ConnectionConfig,
};
use serde_json::{json, Value};

pub(crate) const TOOL: &str = "dbx_zookeeper_get_node";
const TOO_LARGE: &str = "ZOOKEEPER_VALUE_TOO_LARGE: Node exceeds the MCP response limit.";
const READ_FAILED: &str = "ZOOKEEPER_READ_FAILED: Unable to read the requested node.";

/// `None` asks whether there is at least one usable grant for tools/list.
pub(crate) fn allowed(
    access: &McpAccessPolicy,
    groups: &[String],
    connection: &ConnectionConfig,
    requested: Option<&str>,
) -> bool {
    let id = &connection.id;
    let Some(rule) = access.rules.get(&McpRuleTarget::Connection { id: id.clone() }) else { return false };
    if connection.one_time
        || connection.plugin_id.is_some()
        || access.version != dbx_core::mcp_access::MCP_ACCESS_POLICY_VERSION
        || rule.sub_scope_kind.as_deref() != Some("path")
        || rule.sub_scope != Some(McpSubScopeMode::Selected)
        || access.allowed_tool_names.as_ref().is_some_and(|names| !names.iter().any(|name| name == TOOL))
        || access.resolve(groups, id, None).level < McpAccessLevel::Read
        || access.toolset_ceiling(id, "zookeeper.node") == Some(McpAccessLevel::None)
    {
        return false;
    }
    let mut admitted = false;
    for (target, grant) in &access.rules {
        let McpRuleTarget::Scope { connection_id, scope, value } = target else { continue };
        if connection_id != id {
            continue;
        }
        // A database or another provider's restrictions cannot be interpreted as paths.
        if scope != "path" {
            return false;
        }
        if grant.visible == Some(true)
            && requested.is_none_or(|path| path == value)
            && valid_zookeeper_path(value)
            && access.resolve(groups, id, Some((scope, value))).level >= McpAccessLevel::Read
        {
            admitted = true;
        }
    }
    admitted
}

pub(super) async fn dispatch(state: &AppState, id: &str, operation: &str, args: &Value) -> Result<Value, String> {
    let path = args.get("path").and_then(Value::as_str).filter(|path| valid_zookeeper_path(path));
    let ("get_node", Some(path)) = (operation, path) else {
        return Err("INVALID_ARGUMENTS: Expected one absolute ZooKeeper path.".into());
    };
    let node = kv_get_core(state, id, path).await.map_err(|_| READ_FAILED.to_owned())?;
    response(path, node)
}

fn response(path: &str, node: KvGetResponse) -> Result<Value, String> {
    if node.key.as_deref() != Some(path) || node.found != node.value.is_some() {
        return Err(READ_FAILED.into());
    }
    // Keep complete UTF-8 or base64 values, never split code points or base64
    // quanta. Also bound JSON expansion before the text + structured copies.
    if node.value.as_ref().is_some_and(|v| v.data.len() > 64 * 1024) {
        return Err(TOO_LARGE.into());
    }
    let result = json!({ "path": path, "found": node.found, "value": node.value });
    if result.to_string().len() > 128 * 1024 {
        return Err(TOO_LARGE.into());
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use dbx_core::agent_kv::{KvValue, KvValueEncoding};

    #[test]
    fn zookeeper_only_returns_complete_consistent_values() {
        let mut n =
            KvGetResponse { found: false, key: Some("/a".into()), key_bytes: None, value: None, metadata: None };
        assert_eq!(response("/a", n.clone()).unwrap(), json!({"path":"/a","found":false,"value":null}));
        assert!(response("/b", n.clone()).is_err());
        n.found = true;
        assert!(response("/a", n.clone()).is_err());
        for (encoding, data) in [(KvValueEncoding::Utf8, ""), (KvValueEncoding::Base64, "AP8q")] {
            n.value = Some(KvValue { encoding, data: data.into() });
            assert_eq!(response("/a", n.clone()).unwrap()["value"], json!(n.value));
        }
        for (data, fits) in [("é".repeat(32768), true), ("x".repeat(65537), false), ("\0".repeat(65536), false)] {
            n.value = Some(KvValue { encoding: KvValueEncoding::Utf8, data });
            assert_eq!(response("/a", n.clone()).is_ok(), fits);
        }
    }
}
