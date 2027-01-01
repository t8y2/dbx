// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, disposePinia, getActivePinia, setActivePinia } from "pinia";
import { useNavigationTargets } from "@/composables/useNavigationTargets";
import { useSidebarDataOpenRuntime } from "@/composables/useSidebarDataOpenRuntime";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { clearTableMetadataCache } from "@/lib/metadata/tableMetadataCache";
import { saveTableDataQueryDefaults } from "@/lib/table/tableDataQueryDefaults";
import { assignTabWorkspace, tabWorkspace } from "@/lib/tabs/tabWorkspace";
import { canShareMysqlTableRead } from "@/lib/table/mysqlTableOpen";
import type { ConnectionConfig, QueryTab } from "@/types/database";

const config: ConnectionConfig = { id: "test", name: "MySQL", db_type: "mysql", driver_profile: "mysql", host: "localhost", port: 3306, username: "test", password: "" };
const target = { connectionId: config.id, database: "db", tableName: "items", tableType: "TABLE" };
const openers = {
  sidebar: () => useSidebarDataOpenRuntime().openData({ ...target, id: "node", type: "table", label: target.tableName }),
  navigation: () => useNavigationTargets({ showDatabaseSearchDialog: { value: false }, showDiagramDialog: { value: false }, showFieldLineageDialog: { value: false } }).openTableTarget(target),
};

function mockServer(declaredKey = false, batch: boolean | "failed" | "mismatch" = false) {
  const selections: Array<{ columnTypes?: string[]; largeValuePreviewSize?: number; primaryKeys?: string[] }> = [];
  const requests: string[] = [];
  const executions: Array<{ clientSessionId?: string; maxResultBytes?: number; resultKeyColumns?: string[] }> = [];
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const indexes = vi.fn(async () => Response.json([{ name: "PRIMARY", columns: ["id"], is_primary: true, is_unique: true }]));
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const path = String(input).split("?")[0];
    requests.push(path);
    if (path === "/api/schema/table-metadata-batch") {
      if (batch === "failed") return Response.json("not supported", { status: 422 });
      if (!batch) return Response.json([]);
      const body = JSON.parse(String(init?.body));
      if (!body.columnsAndIndexesOnly) return Response.json([]);
      return Response.json([
        {
          table: batch === "mismatch" ? { ...body.tables[0], name: "other" } : body.tables[0],
          columns: [
            { name: "id", data_type: "int", is_primary_key: false, is_nullable: false },
            { name: "payload", data_type: "longblob", is_primary_key: false, is_nullable: true },
          ],
          indexes: [{ name: "PRIMARY", columns: ["id"], is_primary: true, is_unique: true }],
          foreignKeys: [],
        },
      ]);
    }
    if (path === "/api/query/build-table-select-sql") {
      selections.push(JSON.parse(String(init?.body)).options);
      return Response.json("SELECT * FROM items LIMIT 1000");
    }
    if (path === "/api/query/prepare-pagination-plan") return Response.json({ sqlToExecute: "SELECT * FROM items LIMIT 1000", pageSql: "SELECT * FROM items LIMIT 1000", pageLimit: 1000, pageOffset: 0, useAgentResultSession: false });
    if (path === "/api/query/execute-multi") {
      executions.push(JSON.parse(String(init?.body)));
      return Response.json([{ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    }
    if (path === "/api/schema/columns") {
      return Response.json([
        { name: "id", data_type: "int", is_primary_key: declaredKey, is_nullable: false },
        { name: "payload", data_type: "longblob", is_primary_key: false, is_nullable: true },
      ]);
    }
    if (path === "/api/schema/indexes") {
      await barrier;
      return indexes();
    }
    return Response.json(null);
  });
  return { requests, selections, executions, release, indexes };
}

beforeEach(() => {
  setActivePinia(createPinia());
  useConnectionStore().addEphemeralConnection(config);
  useSettingsStore().updateEditorSettings({ tableOpenPageSize: 1000, tableOpenSortMode: "none", dataTabReuseMode: "always-new" });
});

afterEach(() => {
  clearTableMetadataCache();
  disposePinia(getActivePinia()!);
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("opens a separate sidebar table in each workspace and reuses only its visible data tab", async () => {
  const server = mockServer(false, true);
  server.release();
  useSettingsStore().updateEditorSettings({ dataTabReuseMode: "same-table" });
  const store = useQueryStore();
  const original = store.createTab(config.id, target.database, "original");
  const named = store.createTab(config.id, target.database, "named");
  expect(assignTabWorkspace(store.getExecutionTab(named)!, "audit")).toBe(true);
  await openers.sidebar();
  const first = store.activeTabId!;
  expect(tabWorkspace(store.getExecutionTab(first))).toBe("audit");
  store.switchTab(original);
  await openers.sidebar();
  const second = store.activeTabId!;
  expect(second).not.toBe(first);
  expect(tabWorkspace(store.getExecutionTab(second))).toBe("");
  await openers.sidebar();
  expect(store.activeTabId).toBe(second);
  store.switchTab(named);
  await openers.sidebar();
  expect(store.activeTabId).toBe(first);
  expect(store.tabs.filter((tab) => tab.mode === "data")).toHaveLength(2);
});

describe.each(Object.entries(openers))("MySQL %s", (_, open) => {
  it("combines cold metadata on one request while preserving the large-value projection and warm cache", async () => {
    const server = mockServer(false, true);
    server.release();
    await open();
    await open();
    expect(server.requests.filter((path) => path === "/api/schema/table-metadata-batch")).toHaveLength(1);
    expect(server.requests).not.toContain("/api/schema/columns");
    expect(server.requests).not.toContain("/api/schema/indexes");
    expect(server.selections[0]).toMatchObject({ columnTypes: ["int", "longblob"], primaryKeys: ["id"] });
    expect(server.selections[0].largeValuePreviewSize).toBeGreaterThan(0);
    expect(useQueryStore().tabs[0].tableMetaPending).toBe(false);
  });

  it.each(["failed", "mismatch"] as const)("uses independent reads on a %s batch without losing the key", async (batch) => {
    const server = mockServer(false, batch);
    server.release();
    await open();
    expect(server.requests.filter((path) => path === "/api/schema/table-metadata-batch")).toHaveLength(1);
    expect(server.requests.filter((path) => path === "/api/schema/columns")).toHaveLength(1);
    expect(server.requests.filter((path) => path === "/api/schema/indexes")).toHaveLength(1);
    expect(server.executions).toHaveLength(1);
    expect(server.executions[0].resultKeyColumns).toEqual(["id"]);
  });

  it("uses a declared key for SQL previews before indexes finish, then enables edits without a second SELECT", async () => {
    const server = mockServer(true);
    const store = useQueryStore();
    const opening = open();
    await vi.waitFor(() => expect(server.executions).toHaveLength(1));
    const tab = store.tabs[0]!;
    expect(tab.result?.rows).toEqual([[1]]);
    expect(tab.tableMetaPending).toBe(true);
    expect(server.selections[0]).toMatchObject({ columnTypes: ["int", "longblob"], primaryKeys: ["id"] });
    expect(server.selections[0].largeValuePreviewSize).toBeGreaterThan(0);
    expect(server.executions[0].resultKeyColumns).toEqual(["id"]);
    expect(server.executions[0].clientSessionId).toBeUndefined();
    expect(server.executions[0].maxResultBytes).toBeGreaterThan(0);
    server.release();
    await opening;
    await vi.waitFor(() => expect(tab.tableMetaPending).toBe(false));
    expect(tab.tableMeta?.primaryKeys).toEqual(["id"]);
    expect(server.executions).toHaveLength(1);
    await open();
    expect(server.executions).toHaveLength(2);
    expect(server.executions[1].clientSessionId).toBeUndefined();
    expect(server.executions[1].resultKeyColumns).toEqual(["id"]);
    expect(server.indexes).toHaveBeenCalledOnce();
    expect(server.requests).not.toContain("/api/connection/prewarm");
  });

  it("waits for index discovery when a large column needs a key for SQL previews", async () => {
    const server = mockServer();
    const opening = open();
    await vi.waitFor(() => expect(server.requests).toContain("/api/schema/indexes"));
    expect(server.selections).toHaveLength(0);
    server.release();
    await opening;
    expect(server.selections[0]).toMatchObject({ columnTypes: ["int", "longblob"], primaryKeys: ["id"] });
    expect(server.selections[0].largeValuePreviewSize).toBeGreaterThan(0);
    expect(server.executions[0].clientSessionId).toBeUndefined();
  });

  it("keeps the page read-only when index discovery fails without a declared key", async () => {
    const server = mockServer();
    server.indexes.mockResolvedValue(Response.json("unavailable", { status: 500 }));
    server.release();
    await open();
    const tab = useQueryStore().tabs[0]!;
    await vi.waitFor(() => expect(tab.tableMeta?.columns).toHaveLength(2));
    expect(tab.tableMetaPending).toBe(true);
    expect(tab.result?.rows).toEqual([[1]]);
  });

  it("discards late metadata after the tab is reused for another table", async () => {
    const server = mockServer();
    const opening = open();
    await vi.waitFor(() => expect(server.requests).toContain("/api/schema/columns"));
    const store = useQueryStore();
    const tab = store.tabs[0]!;
    store.setTableMeta(tab.id, { ...tab.tableMeta!, tableName: "replacement", columns: [], primaryKeys: [] });
    server.release();
    await opening;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(tab.tableMeta?.tableName).toBe("replacement");
    expect(tab.tableMetaPending).toBe(true);
    expect(tab.tableMeta?.columns).toEqual([]);
  });

  it("preserves a tab session for saved predicates", async () => {
    saveTableDataQueryDefaults(target, { whereInput: "id = @my_id" });
    const server = mockServer();
    server.release();
    await open();
    expect(server.executions[0].clientSessionId).toBe(useQueryStore().tabs[0].id);
    expect(server.requests).not.toContain("/api/schema/table-metadata-batch");
  });
});

it("excludes transaction state, views, sorting, editor tabs and compatibility drivers", () => {
  const tab = { mode: "data" } as QueryTab;
  for (const change of [{ autoCommit: false }, { txnSessionId: "txn" }, { autoCommitOpenTransaction: true }, { mode: "query" as const }]) {
    expect(canShareMysqlTableRead(config, "mysql", { ...tab, ...change }, "TABLE", "none")).toBe(false);
  }
  expect(canShareMysqlTableRead(config, "mysql", tab, "VIEW", "none")).toBe(false);
  expect(canShareMysqlTableRead(config, "mysql", tab, "TABLE", "database")).toBe(false);
  expect(canShareMysqlTableRead(config, "mysql", tab, "TABLE", "none", undefined, "id DESC")).toBe(false);
  expect(canShareMysqlTableRead({ ...config, db_type: "jdbc" }, "mysql", tab, "TABLE", "none")).toBe(false);
  expect(canShareMysqlTableRead({ ...config, driver_profile: "tidb" }, "mysql", tab, "TABLE", "none")).toBe(false);
});
