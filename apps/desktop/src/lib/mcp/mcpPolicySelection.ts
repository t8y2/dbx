export type McpExecutionMode = "read_only" | "safe_write" | "high_risk_write";

export interface McpCapabilityRow {
  labelKey: string;
  read_only: boolean;
  safe_write: boolean;
  high_risk_write: boolean;
}

export const MCP_EXECUTION_MODE_COLUMNS: ReadonlyArray<{ mode: McpExecutionMode; labelKey: string }> = [
  { mode: "read_only", labelKey: "settings.mcpExecutionModeReadOnly" },
  { mode: "safe_write", labelKey: "settings.mcpExecutionModeSafeWrite" },
  { mode: "high_risk_write", labelKey: "settings.mcpExecutionModeHighRiskWrite" },
];

export const MCP_CAPABILITY_ROWS: readonly McpCapabilityRow[] = [
  { labelKey: "settings.mcpCapabilityRead", read_only: true, safe_write: true, high_risk_write: true },
  { labelKey: "settings.mcpCapabilityScopedMutation", read_only: false, safe_write: true, high_risk_write: true },
  { labelKey: "settings.mcpCapabilityBroadMutation", read_only: false, safe_write: false, high_risk_write: true },
  { labelKey: "settings.mcpCapabilitySchemaAdmin", read_only: false, safe_write: false, high_risk_write: true },
  { labelKey: "settings.mcpCapabilityConnectionCreate", read_only: false, safe_write: true, high_risk_write: true },
  { labelKey: "settings.mcpCapabilityConnectionRemove", read_only: false, safe_write: false, high_risk_write: true },
];

export const MCP_TOOL_OPTIONS = [
  { name: "dbx_list_connections", labelKey: "settings.mcpToolListConnections" },
  { name: "dbx_list_databases", labelKey: "settings.mcpToolListDatabases" },
  { name: "dbx_list_tables", labelKey: "settings.mcpToolListTables" },
  { name: "dbx_describe_table", labelKey: "settings.mcpToolDescribeTable" },
  { name: "dbx_list_routines", labelKey: "settings.mcpToolListRoutines" },
  { name: "dbx_get_routine_source", labelKey: "settings.mcpToolGetRoutineSource" },
  { name: "dbx_get_schema_context", labelKey: "settings.mcpToolGetSchemaContext" },
  { name: "dbx_search_schema", labelKey: "settings.mcpToolSearchSchema" },
  { name: "dbx_query", labelKey: "settings.mcpToolQuery" },
  { name: "dbx_explain_query", labelKey: "settings.mcpToolExplainQuery" },
  { name: "dbx_execute_query", labelKey: "settings.mcpToolExecuteQuery" },
  { name: "dbx_execute_batch", labelKey: "settings.mcpToolExecuteBatch" },
  { name: "dbx_open_session", labelKey: "settings.mcpToolOpenSession" },
  { name: "dbx_begin_transaction", labelKey: "settings.mcpToolBeginTransaction" },
  { name: "dbx_commit_transaction", labelKey: "settings.mcpToolCommitTransaction" },
  { name: "dbx_rollback_transaction", labelKey: "settings.mcpToolRollbackTransaction" },
  { name: "dbx_close_session", labelKey: "settings.mcpToolCloseSession" },
  { name: "dbx_execute_redis_command", labelKey: "settings.mcpToolExecuteRedisCommand" },
  { name: "dbx_salesforce_current_user", labelKey: "settings.mcpToolSalesforceCurrentUser" },
  { name: "dbx_salesforce_prepare_write", labelKey: "settings.mcpToolSalesforcePrepareWrite" },
  { name: "dbx_salesforce_apply_write", labelKey: "settings.mcpToolSalesforceApplyWrite" },
  { name: "dbx_nacos_list_namespaces", labelKey: "settings.mcpToolNacosListNamespaces" },
  { name: "dbx_nacos_list_configs", labelKey: "settings.mcpToolNacosListConfigs" },
  { name: "dbx_nacos_search_configs", labelKey: "settings.mcpToolNacosSearchConfigs" },
  { name: "dbx_nacos_get_config", labelKey: "settings.mcpToolNacosGetConfig" },
  { name: "dbx_nacos_config_history", labelKey: "settings.mcpToolNacosConfigHistory" },
  { name: "dbx_nacos_publish_config", labelKey: "settings.mcpToolNacosPublishConfig" },
  { name: "dbx_nacos_rollback_config", labelKey: "settings.mcpToolNacosRollbackConfig" },
  { name: "dbx_nacos_delete_config", labelKey: "settings.mcpToolNacosDeleteConfig" },
  { name: "dbx_nacos_list_services", labelKey: "settings.mcpToolNacosListServices" },
  { name: "dbx_nacos_get_service", labelKey: "settings.mcpToolNacosGetService" },
  { name: "dbx_nacos_list_instances", labelKey: "settings.mcpToolNacosListInstances" },
  { name: "dbx_nacos_update_instance", labelKey: "settings.mcpToolNacosUpdateInstance" },
  { name: "dbx_nacos_register_instance", labelKey: "settings.mcpToolNacosRegisterInstance" },
  { name: "dbx_nacos_deregister_instance", labelKey: "settings.mcpToolNacosDeregisterInstance" },
  { name: "dbx_consul_kv_list", labelKey: "settings.mcpToolConsulKvList" },
  { name: "dbx_consul_kv_get", labelKey: "settings.mcpToolConsulKvGet" },
  { name: "dbx_consul_kv_put", labelKey: "settings.mcpToolConsulKvPut" },
  { name: "dbx_consul_kv_delete", labelKey: "settings.mcpToolConsulKvDelete" },
  { name: "dbx_consul_list_services", labelKey: "settings.mcpToolConsulListServices" },
  { name: "dbx_consul_list_nodes", labelKey: "settings.mcpToolConsulListNodes" },
  { name: "dbx_consul_service_health", labelKey: "settings.mcpToolConsulServiceHealth" },
  { name: "dbx_consul_set_maintenance", labelKey: "settings.mcpToolConsulSetMaintenance" },
  { name: "dbx_peek_messages", labelKey: "settings.mcpToolPeekMessages" },
  { name: "dbx_send_message", labelKey: "settings.mcpToolSendMessage" },
  { name: "dbx_rabbitmq_list_vhosts", labelKey: "settings.mcpToolRabbitmqListVhosts" },
  { name: "dbx_rabbitmq_list_queues", labelKey: "settings.mcpToolRabbitmqListQueues" },
  { name: "dbx_rabbitmq_get_queue", labelKey: "settings.mcpToolRabbitmqGetQueue" },
  { name: "dbx_rabbitmq_list_exchanges", labelKey: "settings.mcpToolRabbitmqListExchanges" },
  { name: "dbx_rabbitmq_list_bindings", labelKey: "settings.mcpToolRabbitmqListBindings" },
  { name: "dbx_rabbitmq_list_policies", labelKey: "settings.mcpToolRabbitmqListPolicies" },
  { name: "dbx_rabbitmq_create_queue", labelKey: "settings.mcpToolRabbitmqCreateQueue" },
  { name: "dbx_rabbitmq_create_exchange", labelKey: "settings.mcpToolRabbitmqCreateExchange" },
  { name: "dbx_rabbitmq_bind", labelKey: "settings.mcpToolRabbitmqBind" },
  { name: "dbx_rabbitmq_unbind", labelKey: "settings.mcpToolRabbitmqUnbind" },
  { name: "dbx_rabbitmq_purge_queue", labelKey: "settings.mcpToolRabbitmqPurgeQueue" },
  { name: "dbx_rabbitmq_delete_queue", labelKey: "settings.mcpToolRabbitmqDeleteQueue" },
  { name: "dbx_rabbitmq_delete_exchange", labelKey: "settings.mcpToolRabbitmqDeleteExchange" },
  { name: "dbx_rabbitmq_set_policy", labelKey: "settings.mcpToolRabbitmqSetPolicy" },
  { name: "dbx_rabbitmq_delete_policy", labelKey: "settings.mcpToolRabbitmqDeletePolicy" },
  { name: "dbx_rabbitmq_move_messages", labelKey: "settings.mcpToolRabbitmqMoveMessages" },
  { name: "dbx_rabbitmq_get_overview", labelKey: "settings.mcpToolRabbitmqGetOverview" },
  { name: "dbx_rabbitmq_list_nodes", labelKey: "settings.mcpToolRabbitmqListNodes" },
  { name: "dbx_rabbitmq_list_consumers", labelKey: "settings.mcpToolRabbitmqListConsumers" },
  { name: "dbx_rabbitmq_list_connections", labelKey: "settings.mcpToolRabbitmqListConnections" },
  { name: "dbx_rabbitmq_list_channels", labelKey: "settings.mcpToolRabbitmqListChannels" },
  { name: "dbx_rabbitmq_health_check", labelKey: "settings.mcpToolRabbitmqHealthCheck" },
  { name: "dbx_rabbitmq_get_quorum_status", labelKey: "settings.mcpToolRabbitmqGetQuorumStatus" },
  { name: "dbx_rabbitmq_list_shovels", labelKey: "settings.mcpToolRabbitmqListShovels" },
  { name: "dbx_rabbitmq_list_federation_links", labelKey: "settings.mcpToolRabbitmqListFederationLinks" },
  { name: "dbx_rabbitmq_close_connection", labelKey: "settings.mcpToolRabbitmqCloseConnection" },
  { name: "dbx_add_connection", labelKey: "settings.mcpToolAddConnection" },
  { name: "dbx_update_connection", labelKey: "settings.mcpToolUpdateConnection" },
  { name: "dbx_duplicate_connection", labelKey: "settings.mcpToolDuplicateConnection" },
  { name: "dbx_remove_connection", labelKey: "settings.mcpToolRemoveConnection" },
  { name: "dbx_open_table", labelKey: "settings.mcpToolOpenTable" },
  { name: "dbx_execute_and_show", labelKey: "settings.mcpToolExecuteAndShow" },
  { name: "dbx_plugin_list", labelKey: "settings.mcpToolPluginList" },
  { name: "dbx_plugin_tools", labelKey: "settings.mcpToolPluginTools" },
  { name: "dbx_plugin_call", labelKey: "settings.mcpToolPluginCall" },
] as const;

export interface McpExecutionPolicyFields {
  readOnly: boolean;
  allowDangerousSql: boolean;
}

export interface McpPolicyMutationState {
  loading: boolean;
  saving: boolean;
  loadError: string;
}

export interface McpScopeConnectionLike {
  id: string;
}

export interface McpScopeConnectionGroups<T extends McpScopeConnectionLike> {
  allowed: T[];
  available: T[];
  unavailableAllowedIds: string[];
}

export function isMcpPolicyMutationBlocked(state: McpPolicyMutationState): boolean {
  return state.loading || state.saving || state.loadError.length > 0;
}

export function matchesMcpSearchQuery(rawQuery: string, values: readonly unknown[]): boolean {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (!query) return true;
  return values.some((value) => value !== null && value !== undefined && String(value).toLocaleLowerCase().includes(query));
}

export function groupMcpScopeConnections<T extends McpScopeConnectionLike>(connections: readonly T[], allowedConnectionIds: readonly string[] | null): McpScopeConnectionGroups<T> {
  if (allowedConnectionIds === null) {
    return {
      allowed: [...connections],
      available: [],
      unavailableAllowedIds: [],
    };
  }

  const allowedIds = new Set(allowedConnectionIds);
  const connectionIds = new Set(connections.map((connection) => connection.id));
  return {
    allowed: connections.filter((connection) => allowedIds.has(connection.id)),
    available: connections.filter((connection) => !allowedIds.has(connection.id)),
    unavailableAllowedIds: allowedConnectionIds.filter((id) => !connectionIds.has(id)),
  };
}

export function mcpExecutionModeFromPolicy(policy: McpExecutionPolicyFields): McpExecutionMode {
  if (policy.readOnly) return "read_only";
  return policy.allowDangerousSql ? "high_risk_write" : "safe_write";
}

export function mcpPolicyFieldsForExecutionMode(mode: McpExecutionMode): McpExecutionPolicyFields {
  switch (mode) {
    case "read_only":
      return { readOnly: true, allowDangerousSql: false };
    case "safe_write":
      return { readOnly: false, allowDangerousSql: false };
    case "high_risk_write":
      return { readOnly: false, allowDangerousSql: true };
  }
}

export function toggleMcpAllowedConnectionId(current: readonly string[] | null, availableConnectionIds: readonly string[], connectionId: string, allowed: boolean): string[] {
  return updateMcpAllowedConnectionIds(current, availableConnectionIds, [connectionId], allowed);
}

/**
 * Allowlist entry that exposes every discovered plugin tool (`dbx_<prefix>__*`
 * scopes to one plugin). Plugin tool names come from sidecars at runtime, so
 * the static options above cannot name them; the backend matcher expands the
 * wildcard, and static tool names never contain the `__` separator.
 */
export const MCP_PLUGIN_TOOLS_WILDCARD = "dbx_*__*";

export function toggleMcpAllowedToolName(current: readonly string[] | null, toolName: string, allowed: boolean): string[] {
  // A null allowlist means "everything", including every discovered plugin
  // tool. The first toggle materializes the list: seed the plugin wildcard so
  // checking one static tool does not silently strip every dynamic plugin
  // tool — removing the wildcard is an explicit settings action.
  const selected = new Set<string>(current === null ? [...MCP_TOOL_OPTIONS.map((tool) => tool.name), MCP_PLUGIN_TOOLS_WILDCARD] : current);
  if (allowed) selected.add(toolName);
  else selected.delete(toolName);
  return [...selected];
}

/** Adds a free-form allowlist entry (a plugin tool name or a `dbx_<prefix>__*` wildcard). */
export function addMcpAllowedToolName(current: readonly string[] | null, rawName: string): { names: string[]; added: boolean } {
  const name = rawName.trim();
  if (!name) return { names: [...(current ?? MCP_TOOL_OPTIONS.map((tool) => tool.name))], added: false };
  const selected = new Set<string>(current === null ? MCP_TOOL_OPTIONS.map((tool) => tool.name) : current);
  const added = !selected.has(name);
  if (added) selected.add(name);
  return { names: [...selected], added };
}

/** Saved allowlist entries beyond the static options: plugin tool names and wildcards. */
export function customMcpAllowedToolNames(current: readonly string[] | null): string[] {
  const staticNames = new Set<string>(MCP_TOOL_OPTIONS.map((tool) => tool.name));
  return (current ?? []).filter((name) => !staticNames.has(name));
}

export function updateMcpAllowedConnectionIds(current: readonly string[] | null, availableConnectionIds: readonly string[], connectionIds: readonly string[], allowed: boolean): string[] {
  const selected = new Set(current === null ? availableConnectionIds : current);
  for (const connectionId of connectionIds) {
    if (allowed) selected.add(connectionId);
    else selected.delete(connectionId);
  }
  return [...selected];
}
