import type { TreeNode, TreeNodeType } from "@/types/database";
import { sidebarDatabaseOpenKey } from "@/lib/sidebar/sidebarDatabaseOpenState";
import { findNodePathByIdentity } from "@/lib/sidebar/sidebarSearchTree";

// Database-level containers whose objects the sidebar search walker may load.
// Mirrors the sidebar "database opened" indicator (sidebarDatabaseOpenState):
// a database participates in the automatic search only when the user actually
// opened it — children loaded in the tree or referenced by an open editor tab.
const searchScopeDatabaseTypes = new Set<TreeNodeType>(["database", "mongo-db", "vector-database", "linked-server-catalog"]);

export function resolveSelectedSidebarSearchDatabase(nodes: readonly TreeNode[], selectedId: string, ancestorDatabase?: TreeNode): TreeNode | undefined {
  for (const node of nodes) {
    const database = searchScopeDatabaseTypes.has(node.type) ? node : ancestorDatabase;
    if (node.id === selectedId) return database;
    const selected = node.children && resolveSelectedSidebarSearchDatabase(node.children, selectedId, database);
    if (selected) return selected;
  }
}

export function restrictSidebarSearchTreeToDatabase(nodes: TreeNode[], database: TreeNode): TreeNode[] {
  if (!database.connectionId || database.database == null) return [];
  const path = findNodePathByIdentity(nodes, database.id, { connectionId: database.connectionId, database: database.database, catalog: database.catalog, schema: database.schema, nodeType: database.type });
  if (!path?.length) return [];

  let branch = path[path.length - 1]!;
  for (let index = path.length - 2; index >= 0; index--) {
    branch = { ...path[index]!, children: [branch] };
  }
  return [branch];
}

export interface SidebarSearchDatabaseScopeOptions {
  enabled: boolean;
  isChildrenLoaded: (nodeId: string) => boolean;
  openDatabaseKeys: ReadonlySet<string>;
}

function isOpenedDatabaseNode(node: TreeNode, options: SidebarSearchDatabaseScopeOptions): boolean {
  if (!node.connectionId) return false;
  // Linked-server catalogs store the local SQL Server runtime database (e.g.
  // "master") in `node.database`, not the remote catalog name. Matching
  // `openDatabaseKeys` against that runtime database would falsely mark every
  // remote catalog as opened whenever a local tab is open.
  if (node.type === "linked-server-catalog") return options.isChildrenLoaded(node.id);
  return node.database != null && (options.isChildrenLoaded(node.id) || options.openDatabaseKeys.has(sidebarDatabaseOpenKey(node.connectionId, node.database)));
}

function collectOpenedDatabaseNodeIds(node: TreeNode, opened: Set<string>, options: SidebarSearchDatabaseScopeOptions): void {
  for (const child of node.children ?? []) {
    if (searchScopeDatabaseTypes.has(child.type)) {
      if (isOpenedDatabaseNode(child, options)) opened.add(child.id);
      // Nothing below a database-level node is itself database-level, so the
      // subtree never contributes another scope entry.
      continue;
    }
    // Pass-through containers (connection groups, Doris catalogs, linked
    // servers) keep their nested database nodes scannable.
    collectOpenedDatabaseNodeIds(child, opened, options);
  }
}

/**
 * Node ids of database-level nodes the sidebar search may load for one
 * connection, or null when the setting allows searching every database.
 * An empty set must stay restricted: searching before opening a database
 * must not load every database on the user's behalf. Schema-mode trees
 * remain searchable because only database-level nodes are pruned.
 */
export function resolveSidebarSearchDatabaseScope(connectionNode: TreeNode, options: SidebarSearchDatabaseScopeOptions): ReadonlySet<string> | null {
  if (!options.enabled) return null;
  const opened = new Set<string>();
  collectOpenedDatabaseNodeIds(connectionNode, opened, options);
  return opened;
}

/**
 * Whether the search walker must skip a node: a database-level node outside
 * the opened scope. Containers and non-database nodes are never pruned, and a
 * null scope (unrestricted) prunes nothing.
 */
export function isSidebarSearchPrunedDatabaseNode(node: TreeNode, scope: ReadonlySet<string> | null): boolean {
  if (!scope) return false;
  return searchScopeDatabaseTypes.has(node.type) && !scope.has(node.id);
}
