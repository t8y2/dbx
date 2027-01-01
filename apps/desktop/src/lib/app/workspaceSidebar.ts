import type { OpenTabsRestoreMode } from "@/stores/settingsStore";
import type { TreeNode } from "@/types/database";

export type WorkspaceSidebar = Array<[string, string[]]>;

// Connection and virtual folder layouts have their own persistence. Record
// only visible, expanded paths under a connection, never its cached metadata.
export function workspaceSidebarSnapshot(nodes: TreeNode[], pending: ReadonlyMap<string, string[]>): WorkspaceSidebar {
  const result: WorkspaceSidebar = [];
  function visit(nodes: TreeNode[], expanded?: string[]) {
    for (const node of nodes) {
      if (node.type === "connection-group") {
        if (node.children) visit(node.children);
      } else if (node.type === "connection" && node.connectionId) {
        const waiting = pending.get(node.connectionId);
        if (waiting) result.push([node.connectionId, waiting]);
        else if (node.isExpanded && node.children) {
          const ids: string[] = [];
          visit(node.children, ids);
          if (ids.length) result.push([node.connectionId, ids]);
        }
      } else if (expanded && node.isExpanded) {
        expanded.push(node.id);
        if (node.children) visit(node.children, expanded);
      }
    }
  }
  visit(nodes);
  return result;
}

export function pendingWorkspaceSidebar(snapshot: unknown): Map<string, string[]> {
  const paths = new Map<string, string[]>();
  if (Array.isArray(snapshot)) {
    for (const entry of snapshot) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Array.isArray(entry[1])) continue;
      paths.set(
        entry[0],
        entry[1].filter((id): id is string => typeof id === "string"),
      );
    }
  }
  return paths;
}

export function shouldRestoreWorkspaceSidebar(detachedWorkspace: boolean, mode: OpenTabsRestoreMode) {
  return detachedWorkspace || mode !== "none";
}
