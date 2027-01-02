import { appendFlatTreeRenderKey, type FlatTreeNode } from "@/composables/useFlatTree";
import type { TreeNode } from "@/types/database";

export function filterConnectionNacosNamespaces(nodes: readonly TreeNode[], connectionIds: ReadonlySet<string>, queries: Readonly<Record<string, string | undefined>>): TreeNode[] {
  return nodes.map((node) => {
    if (node.type === "connection-group" && node.children?.length) {
      const originalChildren = node.children;
      const children = filterConnectionNacosNamespaces(originalChildren, connectionIds, queries);
      if (children.some((child, index) => child !== originalChildren[index])) return { ...node, children };
      return node;
    }
    const connectionId = node.connectionId ?? node.id;
    if (node.type !== "connection" || !connectionIds.has(connectionId)) return node;
    const query = queries[connectionId]?.trim().toLocaleLowerCase();
    if (!query || !node.children) return node;
    return {
      ...node,
      children: node.children.filter((child) => child.type !== "nacos-namespace" || [child.label, child.nacosNamespace || "public", child.nacosNamespaceName || ""].some((value) => value.toLocaleLowerCase().includes(query))),
    };
  });
}

export function insertConnectionNacosNamespaceSearchControls(flatNodes: readonly FlatTreeNode[], connectionIds: ReadonlySet<string>): FlatTreeNode[] {
  const result: FlatTreeNode[] = [];
  for (const item of flatNodes) {
    result.push(item);
    const parent = item.node;
    const connectionId = parent.connectionId ?? parent.id;
    if (parent.type !== "connection" || !connectionIds.has(connectionId) || !parent.isExpanded || parent.children === undefined) continue;
    const node: TreeNode = {
      id: `${connectionId}:nacos-namespace-search`,
      label: "nacos.nacosSearchNamespaces",
      type: "nacos-namespace-search-control",
      connectionId,
      nacosNamespaceSearchParentId: connectionId,
    };
    result.push({
      node,
      depth: item.depth + 1,
      id: node.id,
      renderKey: appendFlatTreeRenderKey(item.renderKey, node),
      type: node.type,
      poolType: `${node.type}:${node.id}`,
    });
  }
  return result;
}
