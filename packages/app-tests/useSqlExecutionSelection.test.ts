import assert from "node:assert/strict";
import { computed, nextTick, ref } from "vue";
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

function manualDdlExecution(sql: string, { dbType = "oracle", autoCommit = false, production = false } = {}) {
  const config = { ...connection(), db_type: dbType, is_production: production };
  const tab = { id: "ddl", connectionId: config.id, database: "app", mode: "query", title: "DDL", sql, autoCommit };
  const store = useQueryStore();
  store.tabs.push(tab as any);
  useConnectionStore().connections = [config] as any;
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  const run = vi.spyOn(store, "executeCurrentSql").mockResolvedValue(undefined);
  const settled = vi.fn();
  const execution = useSqlExecution({
    activeTab: computed(() => store.tabs[0]),
    activeConnection: computed(() => useConnectionStore().connections[0]),
    executableSql: computed(() => sql),
    activeOutputView: ref("result"),
    onDeferredExecutionSettled: settled,
  });
  return { execution, run, settled };
}

test("Oracle manual CREATE waits for confirmation and dismissing it sends no SQL", async () => {
  const sql = "/* migration */ CREATE TABLE invoices (id NUMBER)";
  const { execution, run, settled } = manualDdlExecution(sql);
  assert.deepEqual(await execution.tryExecute(sql), { status: "deferred", reason: "danger", tabId: "ddl" });
  assert.equal(execution.dangerDialogMode.value, "oracle-manual-ddl");
  assert.equal(execution.dangerSql.value, sql);
  assert.equal(run.mock.calls.length, 0);
  execution.showDangerDialog.value = false;
  await nextTick();
  assert.deepEqual(settled.mock.calls, [[{ status: "not-started", reason: "cancelled", tabId: "ddl" }]]);
  assert.equal(run.mock.calls.length, 0);
});

test("Oracle manual batch with DDL resumes the original SQL exactly once", async () => {
  const sql = "UPDATE invoices SET amount = 0; ALTER TABLE invoices ADD paid NUMBER";
  const { execution, run } = manualDdlExecution(sql);
  await execution.tryExecute(sql);
  assert.equal(execution.dangerDialogMode.value, "oracle-manual-ddl");
  assert.equal(run.mock.calls.length, 0);
  await execution.onDangerConfirm();
  assert.equal(run.mock.calls.length, 1);
  assert.equal(run.mock.calls[0]![0], sql);
  assert.equal(run.mock.calls[0]![1]!.tabId, "ddl");
});

test.each([
  { dbType: "oracle", autoCommit: true, sql: "CREATE TABLE invoices (id NUMBER)" },
  { dbType: "postgres", autoCommit: false, sql: "CREATE TABLE invoices (id INT)" },
  { dbType: "oracle", autoCommit: false, sql: "SELECT 'CREATE TABLE invoices' FROM dual /* DROP TABLE invoices */" },
])("does not warn for $dbType autoCommit=$autoCommit $sql", async ({ dbType, autoCommit, sql }) => {
  const { execution, run } = manualDdlExecution(sql, { dbType, autoCommit });
  await execution.tryExecute(sql);
  assert.equal(execution.showDangerDialog.value, false);
  assert.equal(run.mock.calls.length, 1);
});

test("Oracle manual DDL respects the existing DDL block and confirmation preferences", async () => {
  const sql = "CREATE TABLE invoices (id NUMBER)";
  const { execution, run } = manualDdlExecution(sql);
  const settings = useSettingsStore().editorSettings;
  settings.blockDdlExecution = true;
  await execution.tryExecute(sql);
  assert.equal(execution.dangerDialogMode.value, "ddl-blocked");
  assert.equal(run.mock.calls.length, 0);
  execution.showDangerDialog.value = false;
  await nextTick();
  settings.confirmDangerousSqlExecution = false;
  await execution.tryExecute(sql);
  assert.equal(execution.showDangerDialog.value, false);
  assert.equal(run.mock.calls.length, 1);
});

test("Oracle manual DDL ignores stale suppression and rechecks a newly enabled DDL block", async () => {
  const sql = "CREATE TABLE invoices (id NUMBER)";
  const { execution, run } = manualDdlExecution(sql);
  await execution.tryExecute(sql);
  assert.equal(execution.dangerDialogMode.value, "oracle-manual-ddl");
  execution.suppressDangerConfirm.value = true;
  const settings = useSettingsStore().editorSettings;
  settings.blockDdlExecution = true;
  await execution.onDangerConfirm();
  assert.equal(settings.confirmDangerousSqlExecution, true);
  assert.equal(settings.blockDdlExecution, true);
  assert.equal(execution.dangerDialogMode.value, "ddl-blocked");
  assert.equal(run.mock.calls.length, 0);
});

test("Oracle manual DDL cannot bypass a denied read-only unlock", async () => {
  const { useReadOnlyUnlockStore } = await import("../../apps/desktop/src/stores/readOnlyUnlockStore.ts");
  const sql = "CREATE TABLE invoices (id NUMBER)";
  const { execution, run } = manualDdlExecution(sql);
  useConnectionStore().connections[0]!.read_only = true;
  const unlock = vi.spyOn(useReadOnlyUnlockStore(), "requestUnlock").mockResolvedValue(false);
  await execution.tryExecute(sql);
  assert.equal(unlock.mock.calls.length, 1);
  assert.equal(execution.showDangerDialog.value, false);
  assert.equal(run.mock.calls.length, 0);
});

test("Oracle manual DDL keeps production confirmation even when ordinary warnings are off", async () => {
  const { useProductionSafetyStore } = await import("../../apps/desktop/src/stores/productionSafetyStore.ts");
  const sql = "CREATE TABLE invoices (id NUMBER)";
  const { execution, run } = manualDdlExecution(sql, { production: true });
  useSettingsStore().editorSettings.confirmDangerousSqlExecution = false;
  const production = vi.spyOn(useProductionSafetyStore(), "requestConfirmation").mockResolvedValue(false);
  await execution.tryExecute(sql);
  assert.equal(production.mock.calls.length, 1);
  assert.equal(production.mock.calls[0]![0].oracleManualDdl, true);
  assert.equal(execution.showDangerDialog.value, false);
  assert.equal(run.mock.calls.length, 0);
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

test.each(["selection", "parameter"])("a %s cannot introduce connection routing into an ordinary batch", async (origin) => {
  const config = connection();
  const fragment = "-- @dbx connection=Local\nSELECT 1;";
  const tab = { id: "source", connectionId: config.id, database: "app", title: "SQL", sql: "SELECT 'header\n" + fragment + "\nfooter'; SELECT 2;", mode: "query" };
  useQueryStore().tabs.push(tab as any);
  useConnectionStore().connections = [config] as any;
  const selected = ref("SELECT 2;");
  const execution = useSqlExecution({ activeTab: computed(() => tab as any), activeConnection: computed(() => config as any), executableSql: computed(() => selected.value), activeOutputView: ref("result") });
  const launch = vi.fn();
  await execution.prepareMultiExecute(launch);
  assert.deepEqual(launch.mock.calls, [["SELECT 2;", undefined]]);
  selected.value = origin === "selection" ? fragment : "SELECT :amount;";
  await execution.prepareMultiExecute(launch);
  if (origin === "parameter") {
    assert.equal(execution.showSqlParameterDialog.value, true);
    await execution.onSqlParametersConfirm(fragment);
  }
  assert.equal(launch.mock.calls.length, 1);
  assert.equal(toastMock.mock.calls.at(-1)?.[0], "multiDbExecute.scriptInvalid");
});

test.each(["edit", "target", "close"])("a parameterized script remains bound to its original tab across focus changes until %s", async (change) => {
  const config = connection();
  const sql = "-- @dbx connection=Local\nSELECT :amount;";
  const store = useQueryStore();
  const source = { id: "source", connectionId: config.id, database: "app", title: "Source", sql, mode: "query" };
  store.tabs.push(source as any, { ...source, id: "other", sql: "SELECT 2;" } as any);
  useConnectionStore().connections = [config] as any;
  const activeTab = computed(() => store.tabs.find((tab) => tab.id === store.activeTabId));
  store.activeTabId = source.id;
  const execution = useSqlExecution({ activeTab, activeConnection: computed(() => config as any), executableSql: computed(() => activeTab.value!.sql), activeOutputView: ref("result") });
  const launch = vi.fn();
  assert.equal(await execution.prepareMultiExecute(launch), true);
  assert.equal(launch.mock.calls.length, 0);
  store.activeTabId = "other";
  const expanded = sql.replace(":amount", "17");
  await execution.onSqlParametersConfirm(expanded);
  const [preview, , sourceValid] = launch.mock.calls[0]!;
  assert.equal(preview, expanded);
  assert.equal(sourceValid(), true);
  if (change === "edit") store.tabs[0]!.sql = "SELECT 42;";
  if (change === "target") store.tabs[0]!.database = "another";
  if (change === "close") store.tabs.splice(0, 1);
  assert.equal(sourceValid(), false);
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
  const sourceSql = tab.sql;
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
    tab.sql = "SELECT 3;"; // A later edit cannot undo this write or erase its history.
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
  const result = await execution.executeTargetSql({ ...request, scriptSourceValid: () => tab.sql === sourceSql });
  assert.equal(result.status, "success", result.errorMessage);
  assert.equal(result.affectedRows, 4);
  assert.equal(run.mock.calls.length, 1);
  assert.equal(history.mock.calls[0]?.[0].connection_id, "c2");
  assert.equal(history.mock.calls[0]?.[0].sql, sql);
  assert.equal(history.mock.calls[0]?.[0].affected_rows, 4);
});

test.each(["unchanged", "replace", "duplicate", "delete", "pagination", "source"])("a routed worker validates its destination after async preparation (%s)", async (scenario) => {
  const sql = "USE tenant; UPDATE items SET value=2 WHERE id=1;";
  const source = connection();
  const target = { ...connection(), id: "c2", name: "Destination" };
  const tab = { id: "tab-1", connectionId: source.id, database: "app", mode: "query", sql: "-- @dbx connection=Destination\n" + sql, title: "Script" };
  const connections = useConnectionStore();
  connections.connections = [source, target] as any;
  useQueryStore().tabs.push(tab as any);
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  const sourceSql = tab.sql;
  const ensure = vi.spyOn(connections, "ensureConnected").mockImplementation(async () => {
    if (scenario === "source") tab.sql = "SELECT 3;";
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
  const result = await execution.executeTargetSql({ tab: tab as any, connection: target as any, sql, executionTarget: { connectionId: target.id, database: "other" }, scopeId: "s1", connectionScript: true, scriptSourceValid: () => tab.sql === sourceSql });
  assert.equal(ensure.mock.calls.length, 1);
  const calls = apiMock.executeMultiWithProgress.mock.calls.length + apiMock.executeMulti.mock.calls.length;
  assert.equal(calls, scenario === "unchanged" ? 1 : 0);
  assert.equal(result.status, scenario === "unchanged" ? "success" : "failed", result.errorMessage);
});

test.each([
  ["postgres", "SELECT $变量$a; SELECT 42; b$变量$"],
  ["postgres", "SELECT 1 AS col$1$"],
  ["mysql", "SELECT 1--1"],
])("routed %s pagination plans the same statements as the preview for %s", async (db_type, first) => {
  const sql = first + "; SELECT 2;";
  const config = { ...connection(), db_type };
  const tab = { id: "tab-1", connectionId: config.id, database: "app", mode: "query", sql: "-- @dbx connection=Local\n" + sql, title: "Script" };
  const connections = useConnectionStore();
  connections.connections = [config] as any;
  useQueryStore().tabs.push(tab as any);
  vi.spyOn(connections, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  const execution = useSqlExecution({ activeTab: computed(() => tab as any), activeConnection: computed(() => config as any), executableSql: computed(() => tab.sql), activeOutputView: ref("result") });
  const result = await execution.executeTargetSql({ tab: tab as any, connection: config as any, sql, executionTarget: { connectionId: config.id, database: "app" }, scopeId: "s1", connectionScript: true });
  assert.equal(result.status, "success", result.errorMessage);
  assert.deepEqual(
    apiMock.prepareQueryPaginationExecutionPlan.mock.calls.map(([request]) => request.sql),
    [sql, first, "SELECT 2"],
  );
});

test.each([
  ["dm", "", true],
  ["dm", "", false],
  ["dm6-custom", "__DBX_SAVED_CREDENTIAL__:jdbc", true],
  ["dm6-custom", "__DBX_SAVED_CREDENTIAL__:jdbc", false],
] as const)("keeps %s blocks intact for URL %s with routing %s", async (driver_profile, connection_string, connectionScript) => {
  const block = "BEGIN x := 1; y := 2; END;";
  const sql = block + "\nSELECT 2;";
  const config = { ...connection(), db_type: "jdbc" as const, driver_profile, connection_string };
  const tab = { id: "tab-1", connectionId: config.id, database: "app", mode: "query", sql: connectionScript ? "-- @dbx connection=Local\n" + sql : sql, title: "Script" };
  const connections = useConnectionStore();
  connections.connections = [config] as any;
  useQueryStore().tabs.push(tab as any);
  vi.spyOn(connections, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  const rows = [0, 1].map((statement_index) => ({ statement_index, columns: [], rows: [], affected_rows: 0, execution_time_ms: 0, sourceStatement: undefined }));
  apiMock.executeMultiWithProgress.mockResolvedValueOnce(rows);
  const execution = useSqlExecution({ activeTab: computed(() => tab as any), activeConnection: computed(() => config as any), executableSql: computed(() => tab.sql), activeOutputView: ref("result") });
  const result = await execution.executeTargetSql({ tab: tab as any, connection: config as any, sql, executionTarget: { connectionId: config.id, database: "app" }, scopeId: "s1", connectionScript, syntaxDialect: "mysql" });
  assert.equal(result.status, "success", result.errorMessage);
  assert.equal(apiMock.executeMultiWithProgress.mock.calls[0]?.[2], sql);
  assert.deepEqual(
    rows.map((row) => row.sourceStatement),
    [block, "SELECT 2"],
  );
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

test.each([
  ["PRINT 'hello'", "summary", false, "summary"],
  ["PRINT 'hello'", "messages", false, "messages"],
  ["PRINT 'hello'; PRINT 'more'", "summary", false, "messages"],
  ["PRINT 'hello'", "messages", true, "summary"],
] as const)("respects single-statement message preferences and explicit views for %s (%s, manual %s)", async (sql, preference, manual, expected) => {
  const config = { ...connection(), db_type: "sqlserver" };
  const store = useQueryStore();
  const settings = useSettingsStore();
  settings.editorSettings.nonTabularOutput = preference;
  settings.editorSettings.multiStatementDefaultView = "result";
  store.tabs.push({ id: "tab-print", connectionId: config.id, database: "app", title: "SQL", sql, mode: "query", isExecuting: false } as any);
  const tab = store.tabs.at(-1)!;
  vi.spyOn(useConnectionStore(), "getConfig").mockReturnValue(config as any);
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  const activeOutputView = ref<"result" | "summary" | "messages">("result");
  vi.spyOn(store, "executeCurrentSql").mockImplementation(async (_sql, options) => {
    tab.resultOutput = options?.resultOutput;
    options?.onExecutionStarted?.(tab);
    if (manual) {
      tab.resultOutput!.selectedViewWhileRunning = "summary";
      activeOutputView.value = "summary";
    }
    tab.result = { server_message: true, columns: ["Message"], rows: [["hello"]], affected_rows: 0, execution_time_ms: 2 };
    tab.results = [tab.result];
    tab.activeResultIndex = 0;
    return undefined;
  });
  const execution = useSqlExecution({ activeTab: computed(() => tab), activeConnection: computed(() => config as any), executableSql: computed(() => sql), activeOutputView });
  await execution.tryExecute({ fullSql: sql, selectedSql: sql, cursorPos: 0, manualSelection: true });
  assert.equal(tab.resultOutput?.statementCount, sql.includes(";") ? 2 : 1);
  assert.equal(activeOutputView.value, expected);
});

test("a request rejected by the execution store leaves the selected output alone", async () => {
  const sql = "SELECT 2";
  const config = connection();
  const store = useQueryStore();
  store.tabs.push({ id: "tab-busy", connectionId: config.id, database: "app", title: "SQL", sql, mode: "query", isExecuting: false } as any);
  const tab = store.tabs.at(-1)!;
  vi.spyOn(useConnectionStore(), "getConfig").mockReturnValue(config as any);
  const execute = vi.spyOn(store, "executeCurrentSql").mockResolvedValue(false);
  const activeOutputView = ref<"result" | "summary">("summary");
  const execution = useSqlExecution({ activeTab: computed(() => tab), activeConnection: computed(() => config as any), executableSql: computed(() => sql), activeOutputView });

  const result = await execution.tryExecute({ fullSql: sql, selectedSql: sql, cursorPos: 0, manualSelection: true });
  assert.equal(execute.mock.calls.length, 1);
  assert.equal(result.status, "not-started");
  assert.equal(activeOutputView.value, "summary");
});
