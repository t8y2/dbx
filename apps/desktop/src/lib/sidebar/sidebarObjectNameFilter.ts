import type { TreeNode, TreeNodeType } from "@/types/database";

const sidebarObjectNameFilterGroupTypes: ReadonlySet<TreeNodeType> = new Set(["group-tables", "group-views", "group-materialized-views", "group-procedures", "group-functions"]);

type SidebarObjectNameFilterTarget = {
  type: TreeNodeType;
  parentType?: TreeNode["parentType"];
};

export function supportsSidebarObjectNameFilter(node: SidebarObjectNameFilterTarget): boolean {
  return node.parentType !== "package" && sidebarObjectNameFilterGroupTypes.has(node.type);
}

/** Read the five URI-encoded parts used by connectionStore.tableNameFilterScopeKey. */
export function parseSidebarObjectNameFilterScopeKey(key: string) {
  const parts = key.split(":");
  if (parts.length !== 5) return undefined;
  try {
    const [connectionId, catalog, database, schema, kind] = parts.map((part) => decodeURIComponent(part));
    if (!connectionId || (kind !== "database" && !sidebarObjectNameFilterGroupTypes.has(kind as TreeNodeType))) return undefined;
    return { connectionId, catalog, database, schema, kind };
  } catch {
    return undefined;
  }
}
