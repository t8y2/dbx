import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { isSystemSchemaName } from "@/lib/database/visibleDatabases";
import { findDatabaseTreeNode } from "@/lib/sidebar/treeRefreshTarget";
import type { ConnectionConfig, TreeNode } from "@/types/database";

export function canRenamePostgresSchema(node: TreeNode, config: ConnectionConfig | undefined): boolean {
  return node.type === "schema" && !!node.connectionId && !!node.database && !!node.schema && config?.db_type === "postgres" && (!config.driver_profile || config.driver_profile === "postgres") && !connectionIsEffectivelyReadOnly(config) && !isSystemSchemaName("postgres", node.schema);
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
