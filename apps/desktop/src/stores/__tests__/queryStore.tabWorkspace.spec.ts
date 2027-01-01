import { createPinia, setActivePinia } from "pinia";
import { beforeEach, expect, it, vi } from "vitest";
import { restoreOpenTabsPayload, serializeOpenTabs } from "@/lib/app/openTabsPersistence";
import { findExistingDataTabCandidate, isSameTable } from "@/lib/sidebar/dataTabOpenPolicy";
import { assignTabWorkspace, tabWorkspace, workspaceTabs } from "@/lib/tabs/tabWorkspace";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import type { ConnectionConfig } from "@/types/database";
import { target } from "./routineExecutionFixtures";

vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  closeClientConnectionSession: vi.fn(async () => undefined),
  getObjectSource: vi.fn(async (_connection, _database, _schema, name, objectType) => ({ name, object_type: objectType, source: "SELECT 2" })),
  buildEditableObjectSource: vi.fn(async ({ source }) => source),
  loadSavedSqlEditorPositions: vi.fn(async () => []),
  saveSavedSqlEditorPositions: vi.fn(async () => undefined),
  loadSqlDocumentBookmarks: vi.fn(async () => null),
  saveSqlDocumentBookmarks: vi.fn(async () => undefined),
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

it("keeps table data candidates and non-query identities in the active workspace", () => {
  const { store, named, original } = example();
  const table = { connectionId: "dev", database: "sales", tableName: "orders" };
  const hidden = store.createTab("dev", "sales", "orders", "data");
  store.switchTab(original);
  const visible = store.createTab("dev", "sales", "orders", "data");
  expect(visible).not.toBe(hidden);
  expect(store.reusableTabs.find((tab) => isSameTable(tab, table))?.id).toBe(visible);
  store.switchTab(named);
  expect(findExistingDataTabCandidate(store.reusableTabs, table, { openMode: "default", reuseMode: "same-table" })?.tab.id).toBe(hidden);
  expect(store.createTab("dev", "sales", "orders", "data")).toBe(hidden);
});

it.each(["openUserAdmin", "openProcessList", "openMysqlDashboard", "openDamengJobAdmin"] as const)("scopes %s reuse to the visible workspace", (open) => {
  const { store, original, named } = example();
  const hidden = store[open]("dev");
  store.switchTab(original);
  expect(store[open]("dev")).not.toBe(hidden);
  store.switchTab(named);
  expect(store[open]("dev")).toBe(hidden);
});

it("keeps structure navigation and source text separate when opening the same object", () => {
  const { store, original, named } = example();
  const source = { connectionId: "dev", database: "sales", title: "order_total", sql: "SELECT 1", objectSource: { name: "order_total", objectType: "FUNCTION" as const } };
  const structure = store.openTableStructure("dev", "sales", "public", "orders", "columns");
  const definition = store.openObjectSourceTab(source);
  store.switchTab(original);
  const nextStructure = store.openTableStructure("dev", "sales", "public", "orders", "indexes");
  expect.soft(nextStructure).not.toBe(structure);
  expect.soft(store.getExecutionTab(structure)?.structureInitialTab).toBe("columns");
  const nextDefinition = store.openObjectSourceTab({ ...source, sql: "SELECT 2" });
  expect(nextDefinition).not.toBe(definition);
  expect(store.getExecutionTab(definition)?.sql).toBe("SELECT 1");
  store.switchTab(named);
  expect(store.openTableStructure("dev", "sales", "public", "orders")).toBe(structure);
  expect(store.openObjectSourceTab(source)).toBe(definition);
});

it.each(["FUNCTION", "SEQUENCE"] as const)("scopes pending and loaded %s sources to the requesting workspace", async (objectType) => {
  const { store, original, named } = example();
  const connection = useConnectionStore();
  vi.spyOn(connection, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(connection, "getConfig").mockReturnValue({ id: "dev", db_type: "oracle" } as ConnectionConfig);
  const options = { connectionId: "dev", database: "sales", schema: "public", title: "seq", request: { name: "seq", objectType }, initialEditing: false };
  const first = store.openObjectSourceTabPending(options);
  expect(store.openObjectSourceTabPending(options)).toBe(first);
  store.switchTab(original);
  const second = store.openObjectSourceTabPending(options);
  expect(second).not.toBe(first);
  store.switchTab(named);
  await vi.waitFor(() => expect(store.getExecutionTab(second)?.sql).toBe("SELECT 2"));
  expect(store.activeTabId).toBe(named);
  expect(store.getExecutionTab(first)?.sql).toBe("SELECT 2");
  store.switchTab(original);
  expect(store.openObjectSourceTabPending(options)).toBe(second);
});

it("keeps default cross-pane reuse and explicit navigation, but skips hidden tabs in another pane", () => {
  const store = useQueryStore();
  const left = store.createTab("dev", "sales");
  const right = store.openDatabaseSearch("dev", "sales");
  store.splitTabRight(right);
  store.switchTab(left);
  expect(store.openDatabaseSearch("dev", "sales")).toBe(right);
  const other = store.createTab("dev", "sales");
  assignTabWorkspace(store.getExecutionTab(other)!, "审计");
  store.switchTab(left);
  expect(store.openDatabaseSearch("dev", "sales")).not.toBe(right);
  store.switchTab(right);
  expect(store.activeTabId).toBe(right);
  expect(store.focusedGroupId).toBe(store.groups[1]!.id);
});

const defaultFile = { id: "default", name: "default.sql", connectionId: "dev", database: "sales", sql: "SELECT 1", isDefaultQuery: true, createdAt: "", updatedAt: "" };
const debugTarget = { connectionId: "dev", database: "sales", title: "debug" };

it.each(["", "月报"])("restores workspace %j for newly rebuilt debug, routine and default query tabs", async (workspace) => {
  const { store, named, original } = example();
  const from = workspace ? named : original;
  const to = workspace ? original : named;
  store.switchTab(from);
  const debug = store.openPlDebugTab(debugTarget);
  store.closeTab(debug);
  store.switchTab(to);
  const reopenedDebug = store.getExecutionTab(store.reopenClosedTab()!);
  expect(reopenedDebug?.mode).toBe("pl-debug");
  expect.soft(tabWorkspace(reopenedDebug)).toBe(workspace);

  store.switchTab(from);
  const routine = store.openRoutineExecution(target);
  store.closeTab(routine);
  await vi.waitFor(() => expect(store.getExecutionTab(routine)).toBeUndefined());
  store.switchTab(to);
  const reopenedRoutine = store.getExecutionTab(store.reopenClosedTab()!);
  expect(reopenedRoutine?.mode).toBe("pl-routine");
  expect.soft(tabWorkspace(reopenedRoutine)).toBe(workspace);

  store.switchTab(from);
  const id = store.openSavedSql(defaultFile);
  store.closeTab(id);
  vi.spyOn(useSavedSqlStore(), "ensureDefaultQuery").mockResolvedValue({ ...defaultFile, sql: "SELECT 2" });
  store.switchTab(to);
  expect(store.reopenClosedTab()).toBeNull();
  await vi.waitFor(() => expect(store.getExecutionTab(store.activeTabId!)?.savedSqlId).toBe(defaultFile.id));
  const reopened = store.getExecutionTab(store.activeTabId!)!;
  expect(reopened.sql).toBe("SELECT 2");
  expect(tabWorkspace(reopened)).toBe(workspace);
});

it("does not overwrite or move a different live debugger when reopening a closed one", () => {
  const { store, original } = example();
  store.closeTab(store.openPlDebugTab(debugTarget));
  store.switchTab(original);
  const current = store.openPlDebugTab({ ...debugTarget, connectionId: "test", title: "other" });
  store.reopenClosedTab();
  expect(store.tabs.filter((tab) => tab.mode === "pl-debug")).toHaveLength(1);
  expect(store.getExecutionTab(current)).toMatchObject({ connectionId: "test", title: "other" });
  expect(tabWorkspace(store.getExecutionTab(current))).toBe("");
});

it("keeps a routine already opened in another workspace bound to its live tab", async () => {
  const { store, original, named } = example();
  const closed = store.openRoutineExecution(target);
  store.closeTab(closed);
  await vi.waitFor(() => expect(store.getExecutionTab(closed)).toBeUndefined());
  store.switchTab(original);
  const live = store.openRoutineExecution(target);
  store.switchTab(named);
  store.reopenClosedTab();
  expect(store.tabs.filter((tab) => tab.mode === "pl-routine").map((tab) => tab.id)).toEqual([live]);
  expect(tabWorkspace(store.getExecutionTab(live))).toBe("");
  expect(store.activeTabId).toBe(named);
});

it("does not take over a default query opened while its closed snapshot is loading", async () => {
  const { store, original, named } = example();
  store.closeTab(store.openSavedSql(defaultFile));
  vi.spyOn(useSavedSqlStore(), "ensureDefaultQuery").mockResolvedValue(defaultFile);
  store.reopenClosedTab();
  store.switchTab(original);
  const live = store.openSavedSql({ ...defaultFile, sql: "SELECT 3" });
  store.switchTab(named);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(store.tabs.filter((tab) => tab.savedSqlId === defaultFile.id).map((tab) => tab.id)).toEqual([live]);
  expect(store.getExecutionTab(live)?.sql).toBe("SELECT 3");
  expect(tabWorkspace(store.getExecutionTab(live))).toBe("");
  expect(store.activeTabId).toBe(named);
});

it("keeps the active pane and task when a group close suggests a global fallback", () => {
  const { store, original, named, extra } = example();
  store.closeTabsByIds([extra], original);
  expect(store.activeTabId).toBe(named);
  store.closeTabsByIds([named], original);
  expect(store.activeTabId).toBe(original);
});

it("prefers a visible pinned tab over a hidden pinned tab after closing regular tabs", () => {
  const { store, original, named, extra } = example();
  store.togglePinnedTab(original);
  store.togglePinnedTab(named);
  store.closeRegularTabs();
  expect(store.activeTabId).toBe(named);
  expect(store.getExecutionTab(extra)).toBeUndefined();
  expect(store.getExecutionTab(original)).toBeDefined();
});

it("stays in the originating pane when a sibling pane has a matching workspace", () => {
  const { store, named, extra } = example();
  store.splitTabRight(named);
  store.switchTab(extra);
  const closing = store.createTab("dev", "sales", "closing");
  store.closeTabsByIds([closing], named);
  expect(store.activeTabId).toBe(extra);
  expect(store.focusedGroupId).toBe(store.groups[0]!.id);
});

it("returns to the originating task after confirming a dirty tab from a different task", () => {
  const { store, original, named, extra } = example();
  store.switchTab(original);
  const dirty = store.createTab("dev", "sales", "draft");
  store.updateSql(dirty, "SELECT 42");
  store.switchTab(extra);
  store.closeTabsByIds([extra, dirty]);
  expect(store.pendingCloseTabId).toBe(dirty);
  store.forceClosePendingTab();
  expect(store.activeTabId).toBe(named);
});

it("prefers a visible tab when connection closure would otherwise select a hidden neighbor", () => {
  const { store, original, named, extra } = example();
  store.switchTab(original);
  store.createTab("dev", "sales", "neighbor");
  store.switchTab(extra);
  store.closeConnectionTabs("test", { force: true });
  expect(store.activeTabId).toBe(named);
});
