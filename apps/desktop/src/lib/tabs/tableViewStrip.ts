import type { QueryTab } from "@/types/database";
import { normalizeSidebarObjectKind } from "@/lib/database/databaseObjectCapabilities";

export function tableStructureKind(type?: string | null): QueryTab["structureTableType"] {
  switch (normalizeSidebarObjectKind(type || "table")) {
    case "TABLE":
      return "table";
    case "VIEW":
      return "view";
    case "MATERIALIZED_VIEW":
      return "materialized_view";
    default:
      return undefined;
  }
}

export function tableViewSlotIndex(section: readonly QueryTab[], pairs: ReadonlyMap<string, QueryTab>, id: string) {
  return section.findIndex((item) => item.id === id || pairs.get(item.id)?.id === id);
}

function tableIdentity(tab: QueryTab) {
  if (!tab.connectionId || (tab.mode !== "data" && tab.mode !== "structure")) return;
  const meta = tab.mode === "data" ? tab.tableMeta : undefined;
  const name = tab.mode === "data" ? meta?.tableName : tab.structureTableName;
  if (!name || tab.structureExactIdentity) return;
  const kind = tableStructureKind(meta?.tableType || tab.structureTableType);
  if (!kind) return;
  return JSON.stringify([tab.connectionId, meta?.database || tab.database, meta?.catalog || tab.catalog || "", meta?.schema || tab.schema || "", name, kind]);
}

/**
 * Share one strip slot between the two views of a single table in one pane.
 * The underlying tabs must stay distinct: each owns its mounted surface,
 * draft, undo stack, close confirmation and in-flight request generations.
 * Never guess which data tab to use when the same object was opened twice.
 */
export function tableViewStrip(tabs: QueryTab[], activeId: string | null, recentIds: readonly string[]) {
  const byTable = new Map<string, QueryTab[]>();
  for (const tab of tabs) {
    const key = tableIdentity(tab);
    if (!key) continue;
    const group = byTable.get(key);
    if (group) group.push(tab);
    else byTable.set(key, [tab]);
  }
  const recent = new Map(recentIds.map((id, index) => [id, index]));
  const pairs = new Map<string, QueryTab>();
  const hidden = new Set<string>();
  const replacements = new Map<string, QueryTab>();
  for (const group of byTable.values()) {
    const [first, second] = group;
    if (group.length !== 2 || !first || !second || first.mode === second.mode || first.customTitle || second.customTitle || first.pinned || second.pinned) continue;
    const showSecond = second.id === activeId || (first.id !== activeId && (recent.get(second.id) ?? -1) > (recent.get(first.id) ?? -1));
    const shown = showSecond ? second : first;
    pairs.set(shown.id, showSecond ? first : second);
    replacements.set(first.id, shown);
    hidden.add(second.id);
  }
  return { tabs: tabs.filter((tab) => !hidden.has(tab.id)).map((tab) => replacements.get(tab.id) ?? tab), pairs };
}
