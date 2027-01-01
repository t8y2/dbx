import type { QueryTab, TreeNode, TreeNodeType } from "@/types/database";
import { activeTabSidebarTarget, matchesTarget } from "@/lib/sidebar/sidebarActiveTabTarget";
import { sidebarDatabaseOpenKey } from "@/lib/sidebar/sidebarDatabaseOpenState";
import { findNodePathByIdentity } from "@/lib/sidebar/sidebarSearchTree";

// Database-level containers whose objects the sidebar search walker may load.
// Mirrors the sidebar "database opened" indicator (sidebarDatabaseOpenState):
// a database participates in the automatic search only when the user actually
// opened it — children loaded in the tree or referenced by an open editor tab.
const searchScopeDatabaseTypes = new Set<TreeNodeType>(["database", "mongo-db", "vector-database", "linked-server-catalog"]);

// The database type filter also covers navigation entries that do not expose
// searchable object trees. Keep them out of automatic metadata discovery.
export const sidebarDatabaseSearchNodeTypes: ReadonlySet<TreeNodeType> = new Set<TreeNodeType>([...searchScopeDatabaseTypes, "redis-db", "mq-tenant", "nacos-namespace", "consul-root"]);

export function resolveSelectedSidebarSearchDatabase(nodes: readonly TreeNode[], selectedId: string, ancestorDatabase?: TreeNode): TreeNode | undefined {
  return resolveSearchAncestor(nodes, selectedId, searchScopeDatabaseTypes, ancestorDatabase);
}

const schemaTypes = new Set<TreeNodeType>(["schema"]);

export function resolveSelectedSidebarSearchSchema(nodes: readonly TreeNode[], selectedId: string): TreeNode | undefined {
  return resolveSearchAncestor(nodes, selectedId, schemaTypes);
}

function resolveSearchAncestor(nodes: readonly TreeNode[], selectedId: string, types: ReadonlySet<TreeNodeType>, ancestor?: TreeNode): TreeNode | undefined {
  for (const node of nodes) {
    const database = types.has(node.type) ? node : ancestor;
    if (node.id === selectedId) return database;
    const selected = node.children && resolveSearchAncestor(node.children, selectedId, types, database);
    if (selected) return selected;
  }
}

export function matchesSidebarSearchScope(scope: Pick<TreeNode, "connectionId" | "database" | "schema" | "catalog">, selected: TreeNode): boolean {
  return scope.connectionId === selected.connectionId && scope.database === selected.database && scope.catalog === selected.catalog && (selected.type !== "schema" || scope.schema === selected.schema);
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

function isOpenedDatabaseNode(node: TreeNode, options: Omit<SidebarSearchDatabaseScopeOptions, "enabled">): boolean {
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

interface InactiveSidebarOptions extends Omit<SidebarSearchDatabaseScopeOptions, "enabled"> {
  connectedIds: ReadonlySet<string>;
  collapsedIds: ReadonlySet<string>;
  expandedIds: ReadonlySet<string>;
  showConnectedOnly: boolean;
  searchableNodeTypes?: ReadonlySet<TreeNodeType>;
  openTabs: readonly QueryTab[];
}

// Only walk paths that can lead to a database. Never reinsert stale tables,
// saved queries or utility children from an unopened database or offline root.
const databaseContainers = new Set<TreeNodeType>(["connection-group", "connection", "doris-catalog", "linked-server-root", "linked-server"]);

export function retainInactiveSidebarNodes(roots: readonly TreeNode[], matches: TreeNode[], options: InactiveSidebarOptions): TreeNode[] {
  const types = options.searchableNodeTypes;
  const retainDatabases = !types || [...types].some((type) => sidebarDatabaseSearchNodeTypes.has(type));
  const retainConnections = !options.showConnectedOnly && (!types || types.has("connection"));
  if (!retainConnections && !retainDatabases) return matches;

  // These tabs use the connection's default database or an empty string.
  // Match the actual tenant, namespace or KV browser instead of that key.
  const openTargets = options.openTabs.filter((tab) => tab.mode === "mq" || tab.mode === "nacos" || tab.mode === "consul").map(activeTabSidebarTarget);
  function isOpened(node: TreeNode): boolean {
    if (node.type === "mq-tenant" || node.type === "nacos-namespace" || node.type === "consul-root") return openTargets.some((target) => target && matchesTarget(node, target));
    return isOpenedDatabaseNode(node, options);
  }

  // A qualified search may project an indexed database directly at the root.
  const rootDatabases = new Set(matches.filter((node) => sidebarDatabaseSearchNodeTypes.has(node.type)).map((node) => node.id));

  function merge(nodes: readonly TreeNode[], hits: TreeNode[]): TreeNode[] {
    const positions = new Map(hits.map((node, index) => [node.id, index]));
    const result = [...hits];
    for (const node of nodes) {
      const index = positions.get(node.id);
      const offline = node.type === "connection" && (!node.connectionId || !options.connectedIds.has(node.connectionId));
      if (offline || sidebarDatabaseSearchNodeTypes.has(node.type)) {
        if (index !== undefined || (types && !types.has(node.type))) continue;
        if (offline ? !retainConnections : rootDatabases.has(node.id) || isOpened(node)) continue;
        result.push({ ...node, isExpanded: false, children: [] });
        continue;
      }
      const databaseFolder = node.type === "table-vgroup" && node.vgroupKind === "databases";
      if ((!databaseFolder && !databaseContainers.has(node.type)) || !node.children?.length || (!retainDatabases && node.type === "connection")) continue;
      const hit = index === undefined ? undefined : hits[index];
      const children = merge(node.children, hit?.children ?? []);
      if (!children.length) continue;
      // A fallback path starts in its live state. An explicit search toggle
      // must be able to open it without loading or expanding the live tree.
      const isExpanded = hit?.children?.length ? hit.isExpanded : !options.collapsedIds.has(node.id) && (options.expandedIds.has(node.id) || !!node.isExpanded);
      const projected = { ...(hit ?? node), children, isExpanded };
      if (index === undefined) result.push(projected);
      else result[index] = projected;
    }
    return result;
  }

  return merge(roots, matches);
}
