import type { TableInfo, TreeNode, TreeNodeType } from "@/types/database";
import { nodeMatchesRegexScopeIdentity, type SidebarRegexIndexScope } from "@/lib/sidebar/sidebarSearchTree";
import { isSidebarSearchPrunedDatabaseNode } from "@/lib/sidebar/sidebarSearchDatabaseScope";

// Only table-ish groups: the indexed builder emits table/view/materialized_view
// rows, so indexing package bodies would turn them into tables (wrong icon, table
// structure on open). Bodies are covered by remote object-group search instead.
export const sidebarIndexedObjectGroupTypes = new Set<TreeNodeType>(["group-tables", "group-dolt-system-tables", "group-views", "group-materialized-views"]);
const containerTypes = new Set<TreeNodeType>(["database", "schema", "linked-server-schema", "doris-catalog"]);
const linkedContainerTypes = new Set<TreeNodeType>(["linked-server-root", "linked-server", "linked-server-catalog"]);

export interface SidebarGlobalSearchIndexLoader {
  loadCachedScopes(): Promise<SidebarRegexIndexScope[]>;
  isIndexParent(node: TreeNode): boolean;
  includeScope?(node: TreeNode): boolean;
  discover(node: TreeNode): Promise<readonly TreeNode[]>;
  loadIndex(node: TreeNode, options?: { refresh?: boolean }): Promise<TableInfo[] | null>;
  onError(node: TreeNode, error: unknown): void;
}

export async function collectSidebarGlobalSearchIndexes(
  loader: SidebarGlobalSearchIndexLoader,
  roots: readonly TreeNode[],
  connectionId: string,
  databaseScope: ReadonlySet<string> | null,
  shouldCancel: () => boolean,
  onProgress?: (scopes: SidebarRegexIndexScope[]) => void,
): Promise<SidebarRegexIndexScope[]> {
  const cached = await loader.loadCachedScopes();
  if (shouldCancel()) return [];
  const scopedCache = cached.filter((scope) => scope.connectionId === connectionId && (!databaseScope || scope.path?.every((node) => !isSidebarSearchPrunedDatabaseNode(node as TreeNode, databaseScope))));
  const results: SidebarRegexIndexScope[] = [...scopedCache];
  if (results.length) onProgress?.([...results]);
  const upsert = (scope: SidebarRegexIndexScope) => {
    const index = results.findIndex(
      (candidate) => candidate.parentNodeId === scope.parentNodeId && candidate.nodeType === scope.nodeType && candidate.connectionId === scope.connectionId && candidate.database === scope.database && candidate.schema === scope.schema && candidate.catalog === scope.catalog,
    );
    if (index >= 0) results[index] = scope;
    else results.push(scope);
    onProgress?.([...results]);
  };
  const visit = async (node: TreeNode, ancestors: TreeNode[]): Promise<void> => {
    if (shouldCancel() || isSidebarSearchPrunedDatabaseNode(node, databaseScope)) return;
    if (node.connectionId && node.connectionId !== connectionId) return;
    if (loader.includeScope && !loader.includeScope(node)) return;
    // Virtual folders are presentation only; saved index paths must survive regrouping.
    const path = node.type === "table-vgroup" ? ancestors : [...ancestors, node];
    try {
      if (loader.isIndexParent(node)) {
        const cachedScope = scopedCache.find((scope) => nodeMatchesRegexScopeIdentity(node, scope.parentNodeId, scope));
        // Rebuild only when the persisted index is actually stale. Forcing a refresh on
        // every keystroke re-listed every table/view of the scope, which made sidebar
        // search take seconds on large databases.
        const entries = cachedScope ? await loader.loadIndex(node, { refresh: cachedScope.stale === true }) : await loader.loadIndex(node);
        if (entries && !shouldCancel()) {
          upsert({
            parentNodeId: node.id,
            connectionId,
            database: node.database ?? "",
            schema: node.schema,
            catalog: node.catalog,
            nodeType: node.type,
            path: path.map(({ id, label, type, connectionId, database, schema, catalog, linkedServer, linkedCatalog, linkedSchema }) => ({ id, label, type, connectionId, database, schema, catalog, linkedServer, linkedCatalog, linkedSchema })),
            entries,
          });
        }
        return;
      }
      const children = node.type === "connection" || containerTypes.has(node.type) ? await loader.discover(node) : (node.children ?? []);
      for (const child of children) {
        if (child.type === "connection-group" || child.type === "connection" || (child.type === "table-vgroup" && child.vgroupKind === "databases") || containerTypes.has(child.type) || linkedContainerTypes.has(child.type) || sidebarIndexedObjectGroupTypes.has(child.type)) await visit(child, path);
      }
    } catch (error) {
      if (!shouldCancel()) loader.onError(node, error);
    }
  };
  for (const root of roots) await visit(root, []);
  return results;
}
