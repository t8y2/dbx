import type { useQueryStore } from "@/stores/queryStore";
import type { QueryTab } from "@/types/database";
import { dedupeResultColumnNames } from "@/lib/sql/resultColumnNames";
import { TAB_TITLE_SUFFIX_MAX_LENGTH } from "./tabPresentation";

export const MAX_QUERY_GROUP_TABS = 100;
type GroupEntry = Pick<QueryTab, "title" | "sql">;
interface QueryTabGroup {
  name: string;
  tabs: GroupEntry[];
}

export function serializeQueryTabGroup(name: string, tabs: GroupEntry[]): string {
  return JSON.stringify({ format: "dbx-query-group", version: 1, name: name.trim(), tabs: tabs.map(({ title, sql }) => ({ title, sql })) });
}

export function parseQueryTabGroup(text: string): QueryTabGroup | null {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value?.format !== "dbx-query-group" || value.version !== 1 || typeof value.name !== "string") return null;
  const name = value.name.trim();
  if (!name || name.length > TAB_TITLE_SUFFIX_MAX_LENGTH) return null;
  if (!Array.isArray(value.tabs) || !value.tabs.length || value.tabs.length > MAX_QUERY_GROUP_TABS) return null;
  const tabs: GroupEntry[] = [];
  for (const entry of value.tabs) {
    if (typeof entry?.title !== "string" || !entry.title.trim() || typeof entry.sql !== "string") return null;
    tabs.push({ title: entry.title, sql: entry.sql });
  }
  return { name, tabs };
}

export function openQueryTabGroup(store: ReturnType<typeof useQueryStore>, group: QueryTabGroup) {
  // 组名占用自定义后缀后，标签栏不会再自动编号，需避开同组中已打开的标题。
  const existing = store.tabs.filter((tab) => tab.mode === "query" && tab.titleSuffix === group.name).map((tab) => tab.title.trim());
  const titles = dedupeResultColumnNames([...existing, ...group.tabs.map((tab) => tab.title.trim())]).slice(existing.length);
  // 文件只携带文本，不能将导入内容绑定到当前连接或覆盖同名标签。
  const ids = group.tabs.map(({ sql }, index) => {
    const id = store.createTab("", "", titles[index], "query", undefined, sql, undefined, { forceNew: true, activate: false });
    store.setTabTitleSuffix(id, group.name);
    return id;
  });
  store.switchTab(ids[0]);
}
