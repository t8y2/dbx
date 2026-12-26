import { isNativePostgresProfile } from "@/lib/connection/postgresProfile";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { isSystemSchemaName } from "@/lib/database/visibleDatabases";
import { findDatabaseTreeNode } from "@/lib/sidebar/treeRefreshTarget";
import { matchesSidebarActionTarget, type SidebarActionTarget } from "@/lib/sidebar/sidebarActionTarget";
import type { ConnectionConfig, TreeNode } from "@/types/database";

export function canRenamePostgresSchema(node: TreeNode, config: ConnectionConfig | undefined): boolean {
  return node.type === "schema" && !!node.connectionId && !!node.database && !!node.schema && isNativePostgresProfile(config?.db_type, config?.driver_profile) && !connectionIsEffectivelyReadOnly(config) && !isSystemSchemaName("postgres", node.schema);
}

export function resolvePostgresSchemaRenameNode(tree: readonly TreeNode[], target: SidebarActionTarget): TreeNode | undefined {
  const matches = new Set<TreeNode>();
  const visit = (nodes: readonly TreeNode[]) => {
    for (const node of nodes) {
      if (node.connectionId && node.connectionId !== target.connectionId) continue;
      if (node.type === "database" && (node.database !== target.database || node.catalog !== target.catalog)) continue;
      if (node.type === "schema") {
        if (matchesSidebarActionTarget(node, target)) matches.add(node);
      } else if (node.children) visit(node.children);
    }
  };
  visit(tree);
  return matches.size === 1 ? matches.values().next().value : undefined;
}

export function postgresScopeRenameTargets(node: TreeNode, tree: TreeNode[], config: ConnectionConfig | undefined): TreeNode[] {
  const container = node.relationalNavigationContainer;
  const selection = node.relationalNavigationSelection;
  if (node.type !== "relational-scope" || config?.db_type !== "postgres" || container?.kind !== "schema" || !container.database || container.linkedServer || !selection) return [];

  const database = findDatabaseTreeNode(tree, container.connectionId, container.database, container.catalog);
  const visibleNames = new Set(node.relationalNavigationOptions);
  return (database?.children ?? []).filter(
    (schema) =>
      schema.connectionId === container.connectionId && schema.database === container.database && schema.catalog === container.catalog && !!schema.schema && visibleNames.has(schema.schema) && (selection.kind === "all" || schema.schema === selection.name) && canRenamePostgresSchema(schema, config),
  );
}
