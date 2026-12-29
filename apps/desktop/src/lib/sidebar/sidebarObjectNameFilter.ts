import type { TreeNode, TreeNodeType } from "@/types/database";

const sidebarObjectNameFilterGroupTypes: ReadonlySet<TreeNodeType> = new Set(["group-tables", "group-views", "group-materialized-views", "group-procedures", "group-functions", "group-function-kinds"]);

/**
 * SQL Server separates functions into folders, but the name filter stays one
 * setting for all functions, shared with the object browser and with filters
 * saved before the folders existed.
 */
export function tableNameFilterNodeKind(nodeKind: string | null | undefined): string | null | undefined {
  return nodeKind === "group-function-kinds" || nodeKind === "group-table-valued-functions" || nodeKind === "group-scalar-functions" ? "group-functions" : nodeKind;
}

type SidebarObjectNameFilterTarget = {
  type: TreeNodeType;
  parentType?: TreeNode["parentType"];
};

export function supportsSidebarObjectNameFilter(node: SidebarObjectNameFilterTarget): boolean {
  return node.parentType !== "package" && sidebarObjectNameFilterGroupTypes.has(node.type);
}

/** The saved filters another folder of the same kind can copy from. */
export function sidebarObjectNameFilterKeysForKind(keys: readonly string[], nodeKind: string): string[] {
  const kind = tableNameFilterNodeKind(nodeKind);
  return keys.filter((key) => parseSidebarObjectNameFilterScopeKey(key)?.kind === kind);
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
