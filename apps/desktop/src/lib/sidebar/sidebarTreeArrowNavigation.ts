import type { FlatTreeNode } from "@/composables/useFlatTree";
import type { DatabaseType, TreeNode } from "@/types/database";
import { canSidebarTreeNodeShowExpander } from "@/lib/sidebar/sidebarTreeItemLayout";

export type SidebarTreeArrowAction = { kind: "select"; nodeId: string } | { kind: "toggle"; nodeId: string; expanded: boolean } | { kind: "none" };

export interface SidebarTreeArrowActionOptions {
  databaseType?: DatabaseType;
  isChildrenLoaded?: (nodeId: string) => boolean;
  hasActiveChildSearch?: (nodeId: string) => boolean;
}

/**
 * Resolves the standard tree-navigation action (VS Code / file explorer
 * semantics) for an arrow key pressed on the row identified by
 * `currentNodeId`. Callers pass the visible rows they render, excluding
 * non-selectable pseudo rows (e.g. per-database table search controls), so
 * vertical movement naturally skips them. `databaseType` and `isChildrenLoaded`
 * mirror the chevron expandability gates.
 */
export function sidebarTreeArrowAction(rows: readonly FlatTreeNode[], currentNodeId: string, key: string, options?: SidebarTreeArrowActionOptions): SidebarTreeArrowAction {
  const currentIndex = rows.findIndex((row) => row.id === currentNodeId);
  if (currentIndex < 0) return { kind: "none" };

  const current = rows[currentIndex]!;
  const node = current.node;

  if (key === "ArrowUp") {
    return currentIndex > 0 ? { kind: "select", nodeId: rows[currentIndex - 1]!.id } : { kind: "none" };
  }
  if (key === "ArrowDown") {
    return currentIndex < rows.length - 1 ? { kind: "select", nodeId: rows[currentIndex + 1]!.id } : { kind: "none" };
  }
  if (key === "ArrowRight") {
    const next = rows[currentIndex + 1];
    if (node.isExpanded && next && next.depth === current.depth + 1) return { kind: "select", nodeId: next.id };
    if (!node.isExpanded && isArrowExpandable(node, options)) return { kind: "toggle", nodeId: node.id, expanded: true };
    return { kind: "none" };
  }
  if (key === "ArrowLeft") {
    if (node.isExpanded && (node.children?.length || (node.type === "table-vgroup" && node.hasMembers))) return { kind: "toggle", nodeId: node.id, expanded: false };
    for (let index = currentIndex - 1; index >= 0; index -= 1) {
      if (rows[index]!.depth < current.depth) return { kind: "select", nodeId: rows[index]!.id };
    }
    return { kind: "none" };
  }
  return { kind: "none" };
}

function isArrowExpandable(node: TreeNode, options?: SidebarTreeArrowActionOptions): boolean {
  return canSidebarTreeNodeShowExpander(node, {
    databaseType: options?.databaseType,
    childrenLoaded: options?.isChildrenLoaded?.(node.id) ?? false,
    hasActiveChildSearch: options?.hasActiveChildSearch?.(node.id) ?? false,
  });
}
