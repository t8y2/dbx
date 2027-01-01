import type { QueryTab } from "@/types/database";
import { sanitizeTabPageUiState } from "./tabUiState";

export function tabWorkspace(tab?: QueryTab): string {
  const name = tab?.uiState?.page?.tabWorkspace?.name;
  return typeof name === "string" && name.length <= 80 ? name.trim() : "";
}

export function assignTabWorkspace(tab: QueryTab, workspace: string): boolean {
  const name = workspace.trim();
  if (name.length > 80) return false;
  if (name === tabWorkspace(tab)) return true;
  // 只在页签已有的恢复快照里记录工作区名称，不复制 SQL、结果或会话。
  const page = { ...tab.uiState?.page, tabWorkspace: { name } };
  if (!sanitizeTabPageUiState(page)) return false;
  tab.uiState = { ...tab.uiState, page };
  return true;
}

export function workspaceTabs(tabs: QueryTab[], activeId: string | null): QueryTab[] {
  if (!tabs.some((tab) => tabWorkspace(tab))) return tabs;
  const name = tabWorkspace(tabs.find((tab) => tab.id === activeId) ?? tabs[0]);
  return tabs.filter((tab) => tabWorkspace(tab) === name);
}
