import type { QueryTab } from "@/types/database";

export const TAB_OVERFLOW_SCOPES = ["group", "group-and-sql", "group-and-query", "all"] as const;
export type TabOverflowScope = (typeof TAB_OVERFLOW_SCOPES)[number];
export const DEFAULT_TAB_OVERFLOW_SCOPE: TabOverflowScope = "group";

export function normalizeTabOverflowScope(value: unknown): TabOverflowScope {
  return TAB_OVERFLOW_SCOPES.includes(value as TabOverflowScope) ? (value as TabOverflowScope) : DEFAULT_TAB_OVERFLOW_SCOPE;
}

/** Database-object SQL tabs opened from the sidebar's Edit Object action (procedures, functions, triggers, events, views, DDL, ...). */
function isObjectSourceSqlTab(tab: QueryTab): boolean {
  return !!tab.objectSource || tab.sourceView === true;
}

/** Tabs shown by the tab-list dropdown; always keeps the pane's original relative order. */
export function filterTabsByOverflowScope(tabs: readonly QueryTab[], scope: TabOverflowScope, selectedGroupKey: string | null, groupKeyOf: (tab: QueryTab) => string): QueryTab[] {
  if (scope === "all" || selectedGroupKey === null) return [...tabs];
  if (scope === "group") return tabs.filter((tab) => groupKeyOf(tab) === selectedGroupKey);
  if (scope === "group-and-query") return tabs.filter((tab) => groupKeyOf(tab) === selectedGroupKey || tab.mode === "query");
  // group-and-sql skips other groups' object-source SQL tabs opened via Edit Object.
  return tabs.filter((tab) => groupKeyOf(tab) === selectedGroupKey || (tab.mode === "query" && !isObjectSourceSqlTab(tab)));
}
