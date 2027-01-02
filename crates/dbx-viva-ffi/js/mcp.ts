// The entry of mcp.js: the web client's rules for the MCP settings, for mcp.rs to run. Every
// function takes and returns JSON.
import { buildMcpAccessTreeRows, countMcpTreeExceptions, selectMcpConnections } from "@/lib/mcp/mcpAccessTree";
import {
  buildMcpCherryStudioConfig,
  buildMcpCodexConfig,
  buildMcpDeepSeekHarnessConfig,
  buildMcpHttpClientConfig,
  buildMcpJsonConfig,
  buildMcpOpenCodeConfig,
  buildMcpPiConfig,
  buildMcpTraeConfig,
  buildMcpQoderConfig,
  buildMcpVsCodeConfig,
  buildMcpWorkBuddyConfig,
  buildMcpAntigravityConfig,
  mcpProfileEnv,
  preferMcpNativeLaunch,
  type McpHttpClientTab,
} from "@/lib/mcp/mcpConfigTemplates";
import { addMcpAllowedToolName, customMcpAllowedToolNames } from "@/lib/mcp/mcpPolicySelection";
import { mcpCapabilityCategories, mcpToolAllowed, mcpToolsetAccessLevels, mcpToolsetHasCoverage, mcpToolsetState, setMcpToolsEnabled, summarizeMcpToolsetCoverage, type McpCoverageConnection } from "@/lib/mcp/mcpToolCatalog";
import type { McpToolCatalog } from "@/types/mcpCatalog";
import { databaseConnectionRow, editableDatabaseAccess, mergeDatabaseAccess, type McpDatabaseAccess } from "@/lib/mcp/mcpDatabaseAccess";

type Policy = Parameters<typeof buildMcpAccessTreeRows>[0];
type Layout = Parameters<typeof buildMcpAccessTreeRows>[1];
type Connections = Parameters<typeof buildMcpAccessTreeRows>[2];

/** The rows of the tree of access control, and what the line over it counts. */
export function tree({
  policy,
  layout,
  connections,
  expandedGroups,
  expandedConnections,
  query,
  exceptionsOnly,
  scopeExceptions,
}: {
  policy: Policy;
  layout: Layout;
  connections: Connections;
  expandedGroups: string[];
  expandedConnections: string[];
  query: string;
  exceptionsOnly: boolean;
  scopeExceptions: string[];
}) {
  const selectable = selectMcpConnections(connections);
  const scopeExceptionIds = new Set(scopeExceptions);
  const rows = buildMcpAccessTreeRows(policy, layout, selectable, {
    expandedGroupIds: new Set(expandedGroups),
    expandedConnectionIds: new Set(expandedConnections),
    query,
    exceptionsOnly,
    scopeExceptionIds,
  });
  const all = buildMcpAccessTreeRows(policy, layout, selectable, { expandedGroupIds: new Set(layout.groups.map((group) => group.id)), expandedConnectionIds: new Set() });
  return {
    rows: rows.map((row) => (row.type === "connection" ? { ...row, connection: undefined, name: row.connection.name, dbType: row.connection.db_type, pluginId: row.connection.plugin_id ?? "" } : row)),
    visible: all.filter((row) => row.type === "connection" && row.visible).length,
    total: selectable.length,
    exceptions: countMcpTreeExceptions(policy, selectable, scopeExceptionIds),
  };
}

/** What the dialog of one connection's databases starts from. */
export function databaseAccess({ policy, connectionId, layout, connections }: { policy: Policy; connectionId: string; layout: Layout; connections: Connections }) {
  const row = databaseConnectionRow(policy, connectionId, layout, selectMcpConnections(connections));
  return {
    access: editableDatabaseAccess(policy, connectionId, layout, connections),
    effective: row?.effective ?? "read_only",
    source: row?.source ?? { kind: "global" },
    visible: row?.visible ?? false,
  };
}

/** The connection rules with that of one connection's databases changed. */
export function mergeDatabases({ policy, connectionId, access, layout, connections }: { policy: Policy; connectionId: string; access: McpDatabaseAccess; layout: Layout; connections: Connections }) {
  return mergeDatabaseAccess(policy, connectionId, access, layout, connections);
}
export { mergeDatabases as mergeDatabaseAccess };

/** The configuration an MCP client takes to start `dbx-mcp` against this client's data. */
export function clientConfig({ client, dataDir, localKeyPolicy, command }: { client: string; dataDir: string; localKeyPolicy: "platform" | "managed"; command: string }) {
  const env = mcpProfileEnv({ data_dir: dataDir, local_key_policy: localKeyPolicy });
  const launch = preferMcpNativeLaunch({ command: "dbx-mcp-server", env }, command || null);
  switch (client) {
    case "vscode":
      return buildMcpVsCodeConfig(launch);
    case "codex":
      return buildMcpCodexConfig(launch);
    case "deepseek-harness":
      return buildMcpDeepSeekHarnessConfig(launch);
    case "opencode":
      return buildMcpOpenCodeConfig(launch);
    case "pi":
      return buildMcpPiConfig(launch);
    case "cherry-studio":
      return buildMcpCherryStudioConfig(launch);
    case "trae":
      return buildMcpTraeConfig(launch, command || undefined);
    case "qoder":
      return buildMcpQoderConfig(launch, command || undefined);
    case "workbuddy":
      return buildMcpWorkBuddyConfig(launch);
    case "antigravity":
      return buildMcpAntigravityConfig(launch);
    default:
      return buildMcpJsonConfig(launch);
  }
}

export function httpClientConfig({ client, endpoint, accessToken }: { client: McpHttpClientTab; endpoint: string; accessToken: string }) {
  return buildMcpHttpClientConfig(client, { endpoint, accessToken });
}

/** The categories of the capability tab, and how far each toolset is switched on. */
export function catalog({ catalog, allowed, connections }: { catalog: McpToolCatalog; allowed: string[] | null; connections: { id: string; name: string; db_type: string }[] }) {
  const covered = connections.map((connection) => ({ id: connection.id, name: connection.name, dbType: connection.db_type })) as McpCoverageConnection[];
  return mcpCapabilityCategories(catalog).map((category) => ({
    id: category.id,
    toolsets: category.toolsets.map((toolset) => ({
      id: toolset.id,
      state: mcpToolsetState(allowed, toolset),
      levels: mcpToolsetAccessLevels(toolset),
      // A toolset that is not bound to connections has no coverage to tell.
      connections: mcpToolsetHasCoverage(toolset) ? summarizeMcpToolsetCoverage(toolset, covered).usableConnections.length : -1,
      tools: toolset.tools.map((tool) => ({ name: tool.name, allowed: mcpToolAllowed(allowed, tool.name) })),
    })),
  }));
}

/** The allowlist with some tools switched on or off. */
export function toggleTools({ catalog, allowed, tools, enabled }: { catalog: McpToolCatalog; allowed: string[] | null; tools: string[]; enabled: boolean }) {
  return setMcpToolsEnabled(allowed, catalog, tools, enabled);
}

/** The allowlist with a typed entry added, and whether it was new. */
export function addToolName({ catalog, allowed, name }: { catalog: McpToolCatalog; allowed: string[] | null; name: string }) {
  return addMcpAllowedToolName(allowed ?? setMcpToolsEnabled(null, catalog, [], true), name);
}

/** The entries of the allowlist that are no built-in tool. */
export function customToolNames({ allowed }: { allowed: string[] | null }) {
  return customMcpAllowedToolNames(allowed);
}
