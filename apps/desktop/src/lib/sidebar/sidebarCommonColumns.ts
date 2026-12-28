import type { ColumnInfo, TreeNode } from "@/types/database";

export function hideSidebarCommonColumns(nodes: TreeNode[], names: readonly string[], comparisonKey: (name: string, connectionId: string) => string): TreeNode[] {
  if (!names.length) return nodes;
  const hiddenKeysByConnection = new Map<string, Set<string>>();

  function filterNodes(current: TreeNode[]): TreeNode[] {
    let changed = false;
    const visible = current.map((node) => {
      if (!node.children?.length) return node;
      let children = node.children;
      if (node.type === "group-columns" && node.connectionId) {
        const connectionId = node.connectionId;
        let hiddenKeys = hiddenKeysByConnection.get(connectionId);
        if (!hiddenKeys) {
          hiddenKeys = new Set(names.map((name) => comparisonKey(name, connectionId)));
          hiddenKeysByConnection.set(connectionId, hiddenKeys);
        }
        children = children.filter((child) => {
          const name = child.type === "column" ? (child.meta as ColumnInfo | undefined)?.name : undefined;
          return !name || !hiddenKeys.has(comparisonKey(name, connectionId));
        });
        if (children.length === node.children.length) return node;
      } else {
        children = filterNodes(children);
        if (children === node.children) return node;
      }
      changed = true;
      return { ...node, children };
    });
    return changed ? visible : current;
  }

  return filterNodes(nodes);
}
