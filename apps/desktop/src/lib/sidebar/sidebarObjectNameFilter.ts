import type { TableNameFilter, TreeNode, TreeNodeType } from "@/types/database";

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

// 规则组与当前生效的过滤器共用作用域前缀，随库改名、连接移除一起迁移或清理。
export interface SidebarFilterGroup extends TableNameFilter {
  name: string;
}

export function sidebarFilterGroups(filters: Record<string, TableNameFilter>, scope: string): SidebarFilterGroup[] {
  const prefix = scope + ":group:";
  return Object.entries(filters).flatMap(([key, filter]) => {
    if (!key.startsWith(prefix)) return [];
    try {
      const name = decodeURIComponent(key.slice(prefix.length));
      return name ? [{ name, ...filter }] : [];
    } catch {
      return [];
    }
  });
}

export function replaceSidebarFilterGroups(filters: Record<string, TableNameFilter>, scope: string, groups: SidebarFilterGroup[]) {
  const prefix = scope + ":group:";
  for (const key of Object.keys(filters)) {
    if (key.startsWith(prefix)) delete filters[key];
  }
  for (const { name, includePatterns, excludePatterns } of groups) {
    filters[prefix + encodeURIComponent(name)] = { includePatterns, excludePatterns };
  }
}
