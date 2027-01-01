import { createPinia, setActivePinia } from "pinia";
import { beforeEach, expect, it, vi } from "vitest";
import { restoreOpenTabsPayload, serializeOpenTabs } from "@/lib/app/openTabsPersistence";
import { assignTabWorkspace, tabWorkspace, workspaceTabs } from "@/lib/tabs/tabWorkspace";
import { useQueryStore } from "@/stores/queryStore";

vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  closeClientConnectionSession: vi.fn(async () => undefined),
}));

beforeEach(() => {
  setActivePinia(createPinia());
});

function example() {
  const store = useQueryStore();
  const original = store.createTab("dev", "sales", "default", "query", undefined, "SELECT 0");
  const named = store.createTab("dev", "sales", "orders", "query", undefined, "SELECT 1");
  const first = store.getExecutionTab(named)!;
  first.uiState = { resultPaneOpen: false, page: { query: { mode: "sql" } } };
  assignTabWorkspace(first, "  月报  ");
  const extra = store.createTab("test", "sales", "detail", "query", undefined, "SELECT 2");
  return { store, original, named, extra, first };
}

it("keeps independent drafts in one connection, inherits the focused task, and restores the same workspace", () => {
  const { store, original, named, extra, first } = example();
  expect(tabWorkspace(first)).toBe("月报");
  expect(workspaceTabs(store.tabs, extra).map((t) => t.id)).toEqual([named, extra]);
  expect(workspaceTabs(store.tabs, original).map((t) => t.id)).toEqual([original]);
  expect(first.uiState?.page?.query).toEqual({ mode: "sql" });
  expect(first.uiState?.resultPaneOpen).toBe(false);
  const restored = restoreOpenTabsPayload({ tabs: serializeOpenTabs(store.tabs), activeTabId: named });
  expect(workspaceTabs(restored.tabs, named).map((t) => t.id)).toEqual([named, extra]);
  store.duplicateTab(named);
  expect(tabWorkspace(store.getExecutionTab(store.activeTabId!))).toBe("月报");
  assignTabWorkspace(first, "");
  expect(workspaceTabs(store.tabs, named).map((t) => t.id)).toEqual([original, named]);
  expect(first.sql).toBe("SELECT 1");
});

it("never closes or cancels hidden work through the pane close commands", () => {
  const { store, original, named, extra } = example();
  const hidden = store.getExecutionTab(original)!;
  hidden.sql = "SELECT 42";
  hidden.isExecuting = true;
  const group = store.groups[0]!.id;
  store.closeOtherTabsInGroup(group, named);
  expect(store.tabs.map((t) => t.id)).toEqual([original, named]);
  expect(store.reopenClosedTab()).toBe(extra);
  expect(tabWorkspace(store.getExecutionTab(extra))).toBe("月报");
  store.closeAllTabsInGroup(group, extra);
  expect(store.tabs.map((t) => t.id)).toEqual([original]);
  expect(hidden.sql).toBe("SELECT 42");
  expect(hidden.isExecuting).toBe(true);
});

it("prefers another tab in the same task on close even if a different workspace was just viewed", () => {
  const { store, original, named, extra } = example();
  store.switchTab(original);
  store.switchTab(named);
  store.closeTab(named);
  expect(store.activeTabId).toBe(extra);
});

it("keeps hidden workspaces when closing all regular tabs from the app shortcut", () => {
  const { store, original } = example();
  store.closeRegularTabs();
  expect(store.tabs.map((tab) => tab.id)).toEqual([original]);
});

it("reuses ordinary queries only in their own workspace", () => {
  const { store, original, named } = example();
  store.switchTab(original);
  const id = store.createTab("dev", "sales", "orders");
  expect(id).not.toBe(named);
  expect(tabWorkspace(store.getExecutionTab(id))).toBe("");
  store.switchTab(named);
  expect(store.createTab("dev", "sales", "orders")).toBe(named);
});
