import type { TreeNode, TreeNodeType } from "@/types/database";
import { objectTypesForGroupNode } from "@/lib/table/tableTree";
import { sidebarIndexedObjectGroupTypes } from "@/lib/sidebar/sidebarGlobalSearchIndex";
import { isSidebarSearchPrunedDatabaseNode } from "@/lib/sidebar/sidebarSearchDatabaseScope";
import { nodeMatchesRegexScopeIdentity, type SidebarRegexScopeIdentity } from "@/lib/sidebar/sidebarSearchTree";
import { exactOracleTriggerNodeMetadata } from "@/lib/database/oracleTriggerIdentity";

export interface SidebarRemoteSearchResult extends SidebarRegexScopeIdentity {
  parentNodeId: string;
  children: TreeNode[];
}

const containerTypes = new Set<TreeNodeType>(["connection-group", "connection", "database", "schema", "doris-catalog", "linked-server-schema"]);
// Linked-server branches proxy remote SQL Server instances whose catalogs and
// schemas can be slow or unreachable. Never auto-discover them during search;
// only traverse children already loaded in the tree (matching sidebarGlobalSearchIndex).
const linkedContainerTypes = new Set<TreeNodeType>(["linked-server-root", "linked-server", "linked-server-catalog"]);

export async function collectSidebarRemoteSearchResults(options: {
  root: TreeNode;
  connectionId: string;
  databaseScope: ReadonlySet<string> | null;
  signal: AbortSignal;
  includeScope?: (node: TreeNode) => boolean;
  isSimpleParent: (node: TreeNode) => boolean;
  discover: (node: TreeNode) => Promise<readonly TreeNode[]>;
  search: (node: TreeNode, onProgress: (children: TreeNode[]) => void) => Promise<TreeNode[]>;
  onProgress?: (results: SidebarRemoteSearchResult[]) => void;
  onError: (error: unknown) => void;
}): Promise<SidebarRemoteSearchResult[]> {
  const results: SidebarRemoteSearchResult[] = [];
  const resultFor = (node: TreeNode, children: TreeNode[]): SidebarRemoteSearchResult => ({ parentNodeId: node.id, nodeType: node.type, connectionId: options.connectionId, database: node.database ?? "", schema: node.schema, catalog: node.catalog, children });
  const publish = (result: SidebarRemoteSearchResult) => {
    const index = results.findIndex(
      (candidate) => candidate.parentNodeId === result.parentNodeId && candidate.nodeType === result.nodeType && candidate.connectionId === result.connectionId && candidate.database === result.database && candidate.schema === result.schema && candidate.catalog === result.catalog,
    );
    if (index >= 0) results[index] = result;
    else results.push(result);
    options.onProgress?.([...results]);
  };
  const visit = async (node: TreeNode): Promise<void> => {
    if (options.signal.aborted || isSidebarSearchPrunedDatabaseNode(node, options.databaseScope)) return;
    if (node.connectionId && node.connectionId !== options.connectionId) return;
    if (options.includeScope && !options.includeScope(node)) return;
    if (sidebarIndexedObjectGroupTypes.has(node.type)) return;
    try {
      if (options.isSimpleParent(node) || (!node.tableName && objectTypesForGroupNode(node.type))) {
        let published = false;
        const children = await options.search(node, (partial) => {
          if (!options.signal.aborted) {
            published = true;
            publish(resultFor(node, partial));
          }
        });
        if (!options.signal.aborted && !published) publish(resultFor(node, children));
        return;
      }
      if ((node.type === "table-vgroup" && node.vgroupKind === "databases") || linkedContainerTypes.has(node.type)) {
        for (const child of node.children ?? []) await visit(child);
        return;
      }
      if (!containerTypes.has(node.type)) return;
      const children = await options.discover(node);
      if (options.signal.aborted) return;
      for (const child of children) await visit(child);
    } catch (error) {
      if (!options.signal.aborted) options.onError(error);
    }
  };
  await visit(options.root);
  return results;
}

export function mergeSidebarRemoteSearchResults(nodes: TreeNode[], results: readonly SidebarRemoteSearchResult[]): TreeNode[] {
  if (!results.length) return nodes;
  // IDs can repeat across catalogs. Narrow the candidates once, then keep the
  // full scope check without scanning every searched group for every tree row.
  const byParent = new Map<string, SidebarRemoteSearchResult[]>();
  for (const result of results) {
    const id = result.parentNodeId;
    const group = byParent.get(id);
    if (group) group.push(result);
    else byParent.set(id, [result]);
  }
  return mergeLevel(nodes);

  function mergeLevel(level: TreeNode[]): TreeNode[] {
    let changed = false;
    const mergedNodes = level.map((node) => {
      const children = node.children ? mergeLevel(node.children) : undefined;
      const result = byParent.get(node.id)?.find((candidate) => nodeMatchesRegexScopeIdentity(node, candidate.parentNodeId, candidate));
      let merged = children;
      if (result) {
        const identities = new Set((children ?? []).map((child) => child.id));
        for (const child of result.children) {
          if (!identities.has(child.id)) {
            if (merged === children) merged = [...(children ?? [])];
            merged!.push(child);
            identities.add(child.id);
          }
        }
      }
      if (merged === node.children) return node;
      changed = true;
      return { ...node, children: merged };
    });
    return changed ? mergedNodes : level;
  }
}

export function removeVerifiedSidebarTriggerSearchResult(results: readonly SidebarRemoteSearchResult[], node: TreeNode): SidebarRemoteSearchResult[] {
  const expected = exactOracleTriggerNodeMetadata(node);
  if (!expected?.objectId) return [...results];
  return results.map((result) => ({
    ...result,
    children: result.children.filter((child) => {
      const actual = exactOracleTriggerNodeMetadata(child);
      return child.connectionId !== node.connectionId || child.database !== node.database || child.catalog !== node.catalog || actual?.owner !== expected.owner || actual?.name !== expected.name || actual?.objectId !== expected.objectId;
    }),
  }));
}
