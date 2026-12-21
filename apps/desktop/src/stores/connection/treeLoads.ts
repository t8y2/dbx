import { reactive, type Ref } from "vue";
import type { TreeNode } from "@/types/database";
import { findSidebarActionTarget } from "@/lib/sidebar/sidebarActionTarget";
import { TreeNodeLoadRegistry, type TreeNodeLoadHandle } from "@/lib/metadata/treeNodeLoadHandle";

export interface LoadTreeOptions {
  background?: boolean;
  isCurrent?: () => boolean;
  force?: boolean;
  connectedOnly?: boolean;
  expectedSidebarSearchQuery?: string;
  searchFilter?: string;
  // Set by the sidebar search walker: the load runs in the background, so a connection that
  // cannot be reached must not leave the raw driver error on the node (see
  // withSidebarSearchLoad).
  sidebarSearch?: boolean;
  visibilityOnly?: boolean;
  // Explicit actions can load the unfiltered backing group while the global search
  // continues to control presentation; normal watcher refreshes still reject mismatches.
  allowGlobalSearchMismatch?: boolean;
  onChildrenApplied?: (node: TreeNode) => void;
  sidebarTableSearchParentId?: string;
  expectedSidebarTableSearchQuery?: string;
  tableNameFilterScopeKey?: string;
  expectedTableNameFilterRevision?: number;
  preserveCollapsedChildren?: boolean;
}

interface TreeLoadsOptions {
  treeNodes: Ref<TreeNode[]>;
  connectedIds: Ref<Set<string>>;
}

export function createTreeLoads({ treeNodes, connectedIds }: TreeLoadsOptions) {
  const treeNodeLoads = new TreeNodeLoadRegistry();
  // Indexed hits may exist outside the loaded table page. Their details belong
  // to the current search and must not change the paginated tree or its cache.
  const sidebarSearchDetailTables = reactive(new Map<string, TreeNode>());
  const sidebarSearchDetailLoads = new WeakMap<TreeNodeLoadHandle, TreeNode>();

  function treeNodeInSidebarTree(node: TreeNode): TreeNode | null {
    return findNode(treeNodes.value, node.id);
  }

  function sidebarSearchDetailKey(node: TreeNode): string {
    return JSON.stringify([node.id, node.type, node.connectionId, node.database, node.schema, node.catalog]);
  }

  function retainSidebarSearchDetailTable(node: TreeNode) {
    if (!node.connectionId || !connectedIds.value.has(node.connectionId) || findSidebarActionTarget(treeNodes.value, node)) return;
    const key = sidebarSearchDetailKey(node);
    if (!sidebarSearchDetailTables.has(key)) sidebarSearchDetailTables.set(key, { ...node });
  }

  function resolveSidebarSearchDetailTable(node: TreeNode): TreeNode {
    if (!sidebarSearchDetailTables.size) return node;
    return sidebarSearchDetailTables.get(sidebarSearchDetailKey(node)) ?? node;
  }

  function findSidebarSearchDetailNode(node: TreeNode): TreeNode | null {
    if (!sidebarSearchDetailTables.size) return null;
    return findSidebarActionTarget([...sidebarSearchDetailTables.values()], node);
  }

  function clearSidebarSearchDetailTables() {
    for (const table of sidebarSearchDetailTables.values()) treeNodeLoads.cancelPrefix(table.id);
    sidebarSearchDetailTables.clear();
  }

  function findTableDetailNode(id: string, connectionId: string, database: string, schema?: string, catalog?: string): TreeNode | null {
    const liveNode = findNode(treeNodes.value, id);
    if (!sidebarSearchDetailTables.size) return liveNode;
    const matchesScope = (node: TreeNode) => node.connectionId === connectionId && node.database === database && node.schema === schema && node.catalog === catalog;
    if (liveNode && matchesScope(liveNode)) return liveNode;
    return findNode([...sidebarSearchDetailTables.values()], id, matchesScope) ?? liveNode;
  }

  function beginTreeNodeLoad(node: TreeNode): TreeNodeLoadHandle {
    const load = treeNodeLoads.begin(node);
    if (findSidebarSearchDetailNode(node) === node) sidebarSearchDetailLoads.set(load, node);
    return load;
  }

  function reclaimTreeNodeLoad(load: TreeNodeLoadHandle, node: TreeNode): TreeNodeLoadHandle {
    if (sidebarSearchDetailLoads.has(load)) return load;
    return load.reclaim(treeNodeInSidebarTree(node) ?? node);
  }

  function treeNodeForLoad(load: TreeNodeLoadHandle): TreeNode | null {
    const searchNode = sidebarSearchDetailLoads.get(load);
    if (searchNode) return findSidebarSearchDetailNode(searchNode) === searchNode ? searchNode : null;
    return findNode(treeNodes.value, load.nodeId);
  }

  function treeNodeLoadTarget(load: TreeNodeLoadHandle): TreeNode | null {
    return load.targetNode(
      () => treeNodeForLoad(load),
      (connectionId) => connectedIds.value.has(connectionId),
    ) as TreeNode | null;
  }

  function finishTreeNodeLoad(load: TreeNodeLoadHandle) {
    load.finish(() => treeNodeForLoad(load));
  }

  /** Apply to a related node only while this load handle is still current. */
  function treeNodeLoadRelatedTarget(load: TreeNodeLoadHandle, related: TreeNode): TreeNode | null {
    if (!load.isCurrent()) return null;
    const current = treeNodeInSidebarTree(related);
    if (!current) return null;
    if (current.connectionId && !connectedIds.value.has(current.connectionId)) return null;
    return current;
  }

  function findNode(nodes: TreeNode[], id: string, matches?: (node: TreeNode) => boolean): TreeNode | null {
    for (const node of nodes) {
      if (node.id === id && (!matches || matches(node))) return node;
      if (node.children) {
        const found = findNode(node.children, id, matches);
        if (found) return found;
      }
    }
    return null;
  }

  /** 查连接根节点：沿 connection-group 层级下钻但不穿透连接的整棵子树
   * （原通用 DFS 找第 N 个连接前要完整遍历前 N-1 个连接的数千个表/列节点）。
   * 不能用"同层优先"版 findNode 代替通用 DFS——节点 id 并非全树唯一
   * （如数据库 "a:b" 与数据库 "a" 下 schema "b" 同为 connectionId:a:b，
   * 见 pinnedItems 对 colliding node IDs 的处理），改变遍历顺序会让深层
   * 调用选中错误节点；连接根节点的 id 就是 connectionId，且只出现在
   * 顶层或连接组内，无歧义。 */
  function findConnectionNode(connectionId: string, nodes: TreeNode[] = treeNodes.value): TreeNode | null {
    for (const node of nodes) {
      if (node.id === connectionId && node.type !== "connection-group") return node;
      if (node.type === "connection-group" && node.children) {
        const found = findConnectionNode(connectionId, node.children);
        if (found) return found;
      }
    }
    return null;
  }

  function cancelTreeNodeLoad(nodeId: string): void {
    // Supersede any in-flight loader for this node so a collapse issued while
    // the load is still running (or a loader that never resolves) cannot
    // reclaim ownership after connection recovery or re-expand the node.
    treeNodeLoads.cancelPrefix(nodeId);
    const node = findNode(treeNodes.value, nodeId) ?? findNode([...sidebarSearchDetailTables.values()], nodeId);
    if (node) node.isLoading = false;
  }

  return {
    findNode,
    findConnectionNode,
    treeNodeLoads,
    beginTreeNodeLoad,
    reclaimTreeNodeLoad,
    finishTreeNodeLoad,
    findSidebarSearchDetailNode,
    treeNodeLoadTarget,
    treeNodeInSidebarTree,
    treeNodeLoadRelatedTarget,
    findTableDetailNode,
    retainSidebarSearchDetailTable,
    resolveSidebarSearchDetailTable,
    cancelTreeNodeLoad,
    clearSidebarSearchDetailTables,
  };
}
