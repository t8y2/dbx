import type { ConnectionConfig, TreeNode } from "@/types/database";
import type { SqlServerServerObjectSupport, SqlServerServerTriggerDefinition, SqlServerServerTriggerInfo } from "@/types/sqlServerServerObjects";
import { quoteSqlServerIdentifier } from "@/lib/database/sqlServerLinkedServers";
import { sqlServerUsesLegacyCompatibility } from "@/lib/connection/sqlServerLegacyCompatibility";

/** Used when the capability probe fails: an instance is far more likely than a cloud database. */
export const SQLSERVER_FULL_SERVER_OBJECT_SUPPORT: SqlServerServerObjectSupport = { linked_servers: true, server_triggers: true };

export function sqlServerServerObjectsNodeId(connectionId: string): string {
  return `${connectionId}:__server_objects`;
}

export function sqlServerServerTriggersNodeId(connectionId: string): string {
  return `${connectionId}:__server_triggers`;
}

/**
 * Nodes that offer "New Linked Server". Both only exist where the server
 * supports linked servers, except in simple mode, where the dialog checks. The
 * creation script needs the native driver.
 */
export function canCreateSqlServerLinkedServer(node: Pick<TreeNode, "type">, config: Pick<ConnectionConfig, "db_type" | "driver_profile"> | undefined): boolean {
  return (node.type === "linked-server-root" || node.type === "sqlserver-server-objects") && config?.db_type === "sqlserver" && !sqlServerUsesLegacyCompatibility(config);
}

/** Properties, connection test and deletion need the native driver, like creating a server. */
export function canManageSqlServerLinkedServer(node: Pick<TreeNode, "type">, config: Pick<ConnectionConfig, "db_type" | "driver_profile"> | undefined): boolean {
  return node.type === "linked-server" && config?.db_type === "sqlserver" && !sqlServerUsesLegacyCompatibility(config);
}

/** The legacy driver and simple mode keep linked servers directly below the connection. */
export function usesSqlServerServerObjectsFolder(config: Pick<ConnectionConfig, "db_type" | "driver_profile"> | undefined, sidebarObjectDisplay: string): boolean {
  return config?.db_type === "sqlserver" && !sqlServerUsesLegacyCompatibility(config) && sidebarObjectDisplay !== "simple";
}

export function sqlServerServerObjectChildren(linkedRoot: TreeNode, support: SqlServerServerObjectSupport): TreeNode[] {
  const { connectionId, database } = linkedRoot;
  return [
    ...(support.linked_servers ? [linkedRoot] : []),
    ...(support.server_triggers
      ? [
          {
            id: sqlServerServerTriggersNodeId(connectionId!),
            label: "tree.serverTriggers",
            type: "sqlserver-server-triggers" as const,
            connectionId,
            database,
            isExpanded: false,
            children: [],
          },
        ]
      : []),
  ];
}

/**
 * Connection-level nodes for a server. The linked-server node keeps its id in
 * every layout, so pins, search indexes and cached children survive the move.
 */
export function arrangeSqlServerServerObjects(linkedRoot: TreeNode, support?: SqlServerServerObjectSupport): TreeNode[] {
  if (!support) return [linkedRoot];
  const children = sqlServerServerObjectChildren(linkedRoot, support);
  // Without triggers the folder would only wrap linked servers.
  if (!support.server_triggers) return children;
  const { connectionId, database } = linkedRoot;
  return [{ id: sqlServerServerObjectsNodeId(connectionId!), label: "tree.serverObjects", type: "sqlserver-server-objects", connectionId, database, isExpanded: false, children }];
}

export function buildSqlServerServerTriggerNodes(parent: Pick<TreeNode, "id" | "connectionId" | "database">, triggers: readonly SqlServerServerTriggerInfo[]): TreeNode[] {
  return triggers.map((trigger) => ({
    id: `${parent.id}:${encodeURIComponent(trigger.name)}`,
    label: trigger.name,
    type: "sqlserver-server-trigger" as const,
    connectionId: parent.connectionId,
    database: parent.database,
    meta: trigger,
  }));
}

export function sqlServerServerTriggerStatement(action: "ENABLE" | "DISABLE" | "DROP", name: string): string {
  return `${action} TRIGGER ${quoteSqlServerIdentifier(name)} ON ALL SERVER;`;
}

/** Message key explaining why a trigger has no readable definition. */
export function sqlServerServerTriggerDefinitionMessageKey(definition: SqlServerServerTriggerDefinition): string | null {
  switch (definition.status) {
    case "available":
      return null;
    case "encrypted":
      return "tree.serverTrigger.encrypted";
    case "permission_denied":
      return "tree.serverTrigger.permissionDenied";
    case "clr":
      return "tree.serverTrigger.clr";
    case "not_found":
      return "tree.serverTrigger.notFound";
  }
}
