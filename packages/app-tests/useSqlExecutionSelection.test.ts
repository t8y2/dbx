import assert from "node:assert/strict";
import { computed, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, test, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  saveEditorSettings: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(async ({ sql }: { sql: string }) => ({ sqlToExecute: sql })),
  executeMultiWithProgress: vi.fn().mockResolvedValue([]),
  executeMulti: vi.fn().mockResolvedValue([]),
  beginManualTransaction: vi.fn().mockResolvedValue("script-session"),
  executeInManualTransaction: vi.fn().mockResolvedValue([{ rows: [], columns: [], affected_rows: 0 }]),
  rollbackManualTransaction: vi.fn().mockResolvedValue(undefined),
  closeClientConnectionSession: vi.fn().mockResolvedValue(null),
  saveHistory: vi.fn(),
  unlockConnectionWrites: vi.fn(),
  lockConnectionWrites: vi.fn(),
  connectionWriteUnlockState: vi.fn().mockResolvedValue(0),
}));
const toastMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/backend/api", () => apiMock);
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: toastMock }) }));
vi.mock("vue-i18n", () => ({
  createI18n: () => ({ global: { locale: { value: "en" }, setLocaleMessage: vi.fn(), t: (key: string) => key } }),
  useI18n: () => ({ t: (key: string) => key }),
}));

const { useSqlExecution } = await import("../../apps/desktop/src/composables/useSqlExecution.ts");
const { useQueryStore } = await import("../../apps/desktop/src/stores/queryStore.ts");
const { useConnectionStore } = await import("../../apps/desktop/src/stores/connectionStore.ts");
const { useHistoryStore } = await import("../../apps/desktop/src/stores/historyStore.ts");
const { useSettingsStore } = await import("../../apps/desktop/src/stores/settingsStore.ts");

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function connection() {
  return { id: "conn-1", name: "Local", db_type: "mysql", host: "localhost", port: 3306, username: "root", password: "" };
}

beforeEach(() => {
  installLocalStorage();
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

test.each([
  {
    scope: "contiguous SQL",
    prefix: "-- Unselected title\n",
    selectedSql: "SELECT * FROM orders",
    expectedSql: "SELECT * FROM orders",
  },
  {
    scope: "disjoint SQL",
    prefix: "-- Unselected title\n",
    selectedSql: "SELECT * FROM orders;\nSELECT * FROM customers",
    expectedSql: "SELECT * FROM orders;\nSELECT * FROM customers",
    disjointSelection: true as const,
  },
  {
    scope: "expanded SQL",
    prefix: "@set table_name = orders;\n-- Unselected title\n",
    selectedSql: "SELECT * FROM @table_name",
    expectedSql: "SELECT * FROM orders",
  },
])("passes through manual selection origin for $scope", async ({ prefix, selectedSql, expectedSql, disjointSelection }) => {
  const fullSql = prefix + (disjointSelection ? selectedSql.replace("\n", "\n-- Unselected SQL gap\n") : selectedSql) + ";";
  const selectionFrom = prefix.length;
  const tab = { id: "tab-1", connectionId: "conn-1", database: "app", schema: undefined, title: "SQL", sql: fullSql, mode: "query", isDirty: false, isExecuting: false, isCancelling: false, isExplaining: false };
  const config = connection();
  const store = useQueryStore();
  store.tabs.push(tab as any);
  vi.spyOn(useConnectionStore(), "getConfig").mockReturnValue(config as any);
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  vi.spyOn(useSettingsStore(), "updateEditorSettings").mockImplementation(() => undefined);
  const executeCurrentSql = vi.spyOn(store, "executeCurrentSql").mockResolvedValue(undefined);
  const execution = useSqlExecution({
    activeTab: computed(() => tab as any),
    activeConnection: computed(() => config as any),
    executableSql: computed(() => selectedSql),
    resolveExecutableSql: async () => selectedSql,
    activeOutputView: ref("result"),
  });

  await execution.tryExecute({ fullSql, selectedSql, cursorPos: selectionFrom, selectionFrom, selectionTo: fullSql.length - 1, manualSelection: true, disjointSelection });

  assert.equal(executeCurrentSql.mock.calls.length, 1);
  assert.equal(executeCurrentSql.mock.calls[0]![0], expectedSql);
  assert.equal(executeCurrentSql.mock.calls[0]![1]!.sourceOffset, disjointSelection || selectedSql !== expectedSql ? undefined : selectionFrom);
  assert.equal(executeCurrentSql.mock.calls[0]![1]!.manualSelection, true);
});

test("a cursor/target snapshot without manualSelection keeps document comment naming", async () => {
  const fullSql = "-- SELECT * FROM commented_out_table\nSELECT * FROM orders;";
  const selectionFrom = fullSql.indexOf("SELECT * FROM orders");
  const selectedSql = fullSql.slice(selectionFrom, fullSql.length - 1);
  const tab = { id: "tab-1", connectionId: "conn-1", database: "app", schema: undefined, title: "SQL", sql: fullSql, mode: "query", isDirty: false, isExecuting: false, isCancelling: false, isExplaining: false };
  const config = connection();
  const store = useQueryStore();
  store.tabs.push(tab as any);
  vi.spyOn(useConnectionStore(), "getConfig").mockReturnValue(config as any);
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  vi.spyOn(useSettingsStore(), "updateEditorSettings").mockImplementation(() => undefined);
  const executeCurrentSql = vi.spyOn(store, "executeCurrentSql").mockResolvedValue(undefined);
  const execution = useSqlExecution({
    activeTab: computed(() => tab as any),
    activeConnection: computed(() => config as any),
    executableSql: computed(() => selectedSql),
    resolveExecutableSql: async () => selectedSql,
    activeOutputView: ref("result"),
  });

  await execution.tryExecute({ fullSql, selectedSql, cursorPos: selectionFrom, selectionFrom, selectionTo: fullSql.length - 1 });

  assert.equal(executeCurrentSql.mock.calls[0]![1]!.sourceOffset, selectionFrom);
  assert.equal(executeCurrentSql.mock.calls[0]![1]!.manualSelection, undefined);
});

test("connection directives cannot leak a current statement to the active connection (#17996)", async () => {
  const selectedSql = "SELECT * FROM sensitive";
  const fullSql = "-- @dbx connection=other\n" + selectedSql + ";\n-- @dbx connection=Local\nSELECT 2;";
  const tab = { id: "tab-1", connectionId: "conn-1", database: "app", title: "SQL", sql: fullSql, mode: "query", isDirty: false, isExecuting: false };
  const config = connection();
  const store = useQueryStore();
  store.tabs.push(tab as any);
  vi.spyOn(useConnectionStore(), "getConfig").mockReturnValue(config as any);
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  const run = vi.spyOn(store, "executeCurrentSql").mockResolvedValue(undefined);
  const execution = useSqlExecution({
    activeTab: computed(() => tab as any),
    activeConnection: computed(() => config as any),
    executableSql: computed(() => selectedSql),
    resolveExecutableSql: async () => selectedSql,
    activeOutputView: ref("result"),
  });
  const selectionFrom = fullSql.indexOf(selectedSql);
  await execution.tryExecute({ fullSql, selectedSql, cursorPos: selectionFrom, selectionFrom, selectionTo: selectionFrom + selectedSql.length, manualSelection: true });
  await execution.tryExecuteInNewResultTab();
  assert.equal(run.mock.calls.length, 0);
  assert.equal(toastMock.mock.calls.at(-1)?.[0], "multiDbExecute.scriptRequired");
  const prepare = vi.fn();
  await execution.prepareMultiExecute(prepare);
  assert.equal(prepare.mock.calls[0]?.[0], fullSql);
});

test("a routed section runs the destination's guards before creating a worker and records only its own SQL", async () => {
  const { useReadOnlyUnlockStore } = await import("../../apps/desktop/src/stores/readOnlyUnlockStore.ts");
  const { useProductionSafetyStore } = await import("../../apps/desktop/src/stores/productionSafetyStore.ts");
  const sql = "USE tenant; UPDATE items SET value=2 WHERE id=1;";
  const source = connection();
  const target = { ...connection(), id: "c2", name: "Production", read_only: true, is_production: true };
  const tab = { id: "tab-1", connectionId: source.id, database: "app", mode: "query", sql: "-- @dbx connection=Production\n" + sql, title: "Script" };
  const store = useQueryStore();
  store.tabs.push(tab as any);
  useConnectionStore().connections = [source, target] as any;
  const history = vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  const writes = vi.spyOn(useReadOnlyUnlockStore(), "requestUnlock").mockResolvedValue(false);
  const production = vi.spyOn(useProductionSafetyStore(), "requestConfirmation").mockResolvedValue(false);
  const worker = vi.spyOn(store, "createMultiDbExecutionWorker");
  const run = vi.spyOn(store, "executeTabSql").mockImplementation(async (id, text, options) => {
    const targetTab = store.getExecutionTab(id)!;
    assert.equal(targetTab.connectionId, "c2");
    assert.equal(targetTab.database, "other");
    assert.equal(text, sql);
    assert.equal(options?.stopOnStatementError, true);
    targetTab.results = [
      { affected_rows: 0, rows: [], columns: [] },
      { affected_rows: 4, rows: [], columns: [] },
    ] as any;
    targetTab.result = targetTab.results![0];
  });
  const execution = useSqlExecution({ activeTab: computed(() => tab as any), activeConnection: computed(() => source as any), executableSql: computed(() => tab.sql), activeOutputView: ref("result"), requestDangerConfirmation: async () => true });
  const request = { tab: tab as any, connection: target as any, sql, executionTarget: { connectionId: target.id, database: "other" }, scopeId: "s1", connectionScript: true };
  assert.equal((await execution.executeTargetSql(request)).status, "skipped");
  assert.equal(writes.mock.calls[0]?.[0].connectionId, "c2");
  assert.equal(production.mock.calls.length, 0);
  writes.mockResolvedValue(true);
  assert.equal((await execution.executeTargetSql(request)).status, "skipped");
  assert.equal(production.mock.calls[0]?.[0].sql, sql);
  assert.equal(production.mock.calls[0]?.[0].connectionName, "Production");
  assert.equal(worker.mock.calls.length, 0);
  assert.equal(history.mock.calls.length, 0);
  // Confirming an old prompt must not authorize a replacement server.
  production.mockImplementationOnce(async () => {
    useConnectionStore().connections = [source, { ...target, host: "other" }] as any;
    return true;
  });
  assert.equal((await execution.executeTargetSql(request)).status, "failed");
  assert.equal(worker.mock.calls.length, 0);
  useConnectionStore().connections = [source, target] as any;
  production.mockResolvedValue(true);
  const result = await execution.executeTargetSql(request);
  assert.equal(result.status, "success", result.errorMessage);
  assert.equal(result.affectedRows, 4);
  assert.equal(run.mock.calls.length, 1);
  assert.equal(history.mock.calls[0]?.[0].connection_id, "c2");
  assert.equal(history.mock.calls[0]?.[0].sql, sql);
  assert.equal(history.mock.calls[0]?.[0].affected_rows, 4);
});

test.each(["unchanged", "replace", "duplicate", "delete", "pagination"])("a routed worker validates its destination after async preparation (%s)", async (scenario) => {
  const sql = "USE tenant; UPDATE items SET value=2 WHERE id=1;";
  const source = connection();
  const target = { ...connection(), id: "c2", name: "Destination" };
  const tab = { id: "tab-1", connectionId: source.id, database: "app", mode: "query", sql: "-- @dbx connection=Destination\n" + sql, title: "Script" };
  const connections = useConnectionStore();
  connections.connections = [source, target] as any;
  useQueryStore().tabs.push(tab as any);
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  const ensure = vi.spyOn(connections, "ensureConnected").mockImplementation(async () => {
    if (scenario === "replace") connections.connections = [source, { ...target, host: "replacement" }] as any;
    if (scenario === "duplicate") connections.connections = [source, target, { ...target, id: "another" }] as any;
    if (scenario === "delete") connections.connections = [source] as any;
  });
  if (scenario === "pagination") {
    apiMock.prepareQueryPaginationExecutionPlan.mockImplementationOnce(async ({ sql }) => {
      connections.connections = [source, { ...target, host: "replacement" }] as any;
      return { sqlToExecute: sql };
    });
  }
  const execution = useSqlExecution({ activeTab: computed(() => tab as any), activeConnection: computed(() => source as any), executableSql: computed(() => tab.sql), activeOutputView: ref("result"), requestDangerConfirmation: async () => true });
  const result = await execution.executeTargetSql({ tab: tab as any, connection: target as any, sql, executionTarget: { connectionId: target.id, database: "other" }, scopeId: "s1", connectionScript: true });
  assert.equal(ensure.mock.calls.length, 1);
  const calls = apiMock.executeMultiWithProgress.mock.calls.length + apiMock.executeMulti.mock.calls.length;
  assert.equal(calls, scenario === "unchanged" ? 1 : 0);
  assert.equal(result.status, scenario === "unchanged" ? "success" : "failed", result.errorMessage);
});

test.each(["SELECT 1--1", "SELECT a$tag$ FROM t", 'SELECT "a\\"b"'])("a routed manual transaction executes every previewed statement after %s", async (first) => {
  const sql = first + "; SELECT 2;";
  const config = connection();
  const tab = { id: "tab-1", connectionId: config.id, database: "app", mode: "query", sql: "-- @dbx connection=Local\n" + sql, title: "Script" };
  useConnectionStore().connections = [config] as any;
  useQueryStore().tabs.push(tab as any);
  const execution = useSqlExecution({ activeTab: computed(() => tab as any), activeConnection: computed(() => config as any), executableSql: computed(() => tab.sql), activeOutputView: ref("result") });
  const result = await execution.executeTargetSql({ tab: tab as any, connection: config as any, sql, executionTarget: { connectionId: config.id, database: "app" }, scopeId: "s1", connectionScript: true, manualTransaction: true });
  assert.equal(result.status, "pending_commit", result.errorMessage);
  await result.transaction!.finish("rollback");
  assert.deepEqual(
    apiMock.executeInManualTransaction.mock.calls.map((args) => args.slice(0, 2)),
    [
      ["script-session", first],
      ["script-session", "SELECT 2"],
    ],
  );
});
