// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, reactive, type Component } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import { emptyDataCompareSyncPlan, type DataCompareSession } from "@/composables/useDataCompareSession";
import { createDataCompareSelection } from "@/lib/dataGrid/dataCompareSelection";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { DEFAULT_MYSQL_OPTIONS } from "@/types/schemaDiff";
import { useCompareSyncHistory, finishSyncRun } from "../compareSyncHistory";
import DataCompareDialog from "../DataCompareDialog.vue";
import SchemaDiffDdlPanel from "../SchemaDiffDdlPanel.vue";
import SchemaDiffDeployStep from "../SchemaDiffDeployStep.vue";
import SchemaDiffDialog from "../SchemaDiffDialog.vue";

const { save, exportQueryResultsXlsx, getDataCompareSession, getSchemaDiffSession, generateSchemaSyncPlan, executeQuery, executeMulti, executeScriptWith2pc } = vi.hoisted(() => ({
  save: vi.fn(),
  exportQueryResultsXlsx: vi.fn(),
  getDataCompareSession: vi.fn(),
  getSchemaDiffSession: vi.fn(),
  generateSchemaSyncPlan: vi.fn(),
  executeQuery: vi.fn(),
  executeMulti: vi.fn(),
  executeScriptWith2pc: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ save }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/backend/api", async (importOriginal) => ({ ...(await importOriginal<object>()), exportQueryResultsXlsx, generateSchemaSyncPlan, executeQuery, executeMulti, executeScriptWith2pc }));
vi.mock("@/composables/useSchemaDiffSession", async (importOriginal) => ({ ...(await importOriginal<object>()), getSchemaDiffSession }));
vi.mock("@/composables/useDataCompareSession", async (importOriginal) => ({ ...(await importOriginal<object>()), getDataCompareSession }));

// The suite runs in Asia/Shanghai, where this instant is already 02:47 on the next day.
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T18:47:09Z") }));
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

function mountDiffComponent(component: Component, props: Record<string, unknown>) {
  const root = document.body.appendChild(document.createElement("div"));
  const app = createApp({ render: () => h(component, props) });
  const pinia = createPinia();
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    disposePinia(pinia);
    setActivePinia(undefined);
    root.remove();
  });
  return root;
}

async function clickExport(component: Component, props: Record<string, unknown>, label: string) {
  mountDiffComponent(component, props);
  const button = await vi.waitFor(() => {
    const el = Array.from(document.querySelectorAll("button")).find((candidate) => candidate.textContent?.trim() === label);
    expect(el).toBeTruthy();
    return el!;
  });
  button.click();
}

it("suggests a schema deploy script name in local time", async () => {
  await clickExport(SchemaDiffDeployStep, { deploySql: "SELECT 1;", selectedObjects: [], targetConnectionId: "c1", targetDatabase: "app", targetSchema: "public", executing: false }, en.diff.exportSql);
  await vi.waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "app_deploy_2026-12-28T02-47-09.sql" })));
});

function dataSession(): DataCompareSession {
  return {
    id: "s1",
    version: 1,
    status: "completed",
    progress: null,
    error: null,
    startedAt: 0,
    syncPlan: emptyDataCompareSyncPlan(),
    config: {
      sourceConnectionId: "",
      sourceDatabase: "",
      sourceSchema: "",
      sourceDatabases: [],
      sourceSchemas: [],
      sourceTables: [],
      selectedSourceTables: [],
      targetConnectionId: "",
      targetDatabase: "",
      targetSchema: "",
      targetDatabases: [],
      targetSchemas: [],
      targetTables: [],
      targetTable: "",
      keyColumnsByTable: {},
      label: "items",
    },
    batchResults: [
      {
        sourceTable: "items",
        targetTable: "items",
        keyColumns: ["id"],
        columns: ["id"],
        columnInfo: [],
        status: "different",
        added: 1,
        removed: 0,
        modified: 0,
        ignoredOnlyCount: 0,
        sourceRowCount: 1,
        targetRowCount: 0,
        sourceTruncated: false,
        targetTruncated: false,
        rowBudget: 100,
        syncEligible: false,
        diff: { added: [{ key: "1", keyValues: { id: 1 }, values: { id: 1 } }], removed: [], modified: [] },
        selection: { added: createDataCompareSelection(false), removed: createDataCompareSelection(false), modified: createDataCompareSelection(false) },
        expanded: false,
        showAll: { added: false, removed: false, modified: false },
      },
    ],
  } satisfies DataCompareSession;
}

it("dates the exported data differences with the local day", async () => {
  const session = dataSession();
  getDataCompareSession.mockImplementation((id: string) => (id === session.id ? session : undefined));
  await clickExport(DataCompareDialog, { open: true, sessionId: "s1" }, en.dataCompare.exportDiff);
  await vi.waitFor(() => expect(exportQueryResultsXlsx).toHaveBeenCalledWith("data-compare-diffs-2026-12-28.xlsx", expect.anything(), false, undefined));
});

it("renders table-level and column-level version compatibility warnings cleanly", async () => {
  const host = mountDiffComponent(SchemaDiffDdlPanel, {
    selectedObject: { id: "table-orders", operationType: "create", objectKind: "table", name: "orders", selected: true },
    deploySql: "",
    deploySqlAll: "",
    compatibilityWarnings: [
      {
        table: "orders",
        column: "",
        sourceType: "utf8mb4_0900_ai_ci",
        targetType: "utf8mb4_unicode_ci",
        risk: "low",
        message: "Target MySQL 5.7.44 does not support collation 'utf8mb4_0900_ai_ci'; mapped to 'utf8mb4_unicode_ci'.",
      },
      {
        table: "orders",
        column: "id",
        sourceType: "DEFAULT (uuid())",
        targetType: "omitted",
        risk: "high",
        message: "Target MySQL 5.7.44 does not support expression defaults.",
      },
    ],
  });
  await nextTick();

  const warningsTab = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes(en.diff.compatibilityWarnings));
  expect(warningsTab).toBeDefined();
  warningsTab!.click();
  await nextTick();

  expect(host.textContent).toContain("orders:");
  expect(host.textContent).not.toContain("orders.:");
  expect(host.textContent).toContain("orders.id:");
  expect(host.textContent).toContain("utf8mb4_0900_ai_ci → utf8mb4_unicode_ci");
  expect(host.textContent).toContain("DEFAULT (uuid()) → omitted");
});

it("keeps deploy edits made while the JDBC MySQL version refresh is pending", async () => {
  const { EditorView } = await import("@codemirror/view");
  const props = reactive({ open: false, sessionId: "mysql" });
  mountDiffComponent(SchemaDiffDialog, props);
  const connections = useConnectionStore();
  connections.connections = [{ id: "target", name: "Target", db_type: "jdbc", driver_profile: "jdbc-mysql", host: "localhost", port: 3306, username: "", password: "" }];
  vi.spyOn(connections, "ensureConnected").mockResolvedValue(undefined);
  useSettingsStore().editorSettings.generateSqlIncludeDatabaseName = true;
  getSchemaDiffSession.mockReturnValue({
    id: "mysql",
    status: "completed",
    config: {
      sourceConnectionId: "source",
      sourceDatabase: "src",
      sourceSchema: "",
      targetConnectionId: "target",
      targetDatabase: "dest",
      targetSchema: "",
      sourceDbType: "mysql",
      targetDbType: "jdbc",
      targetEngineDbType: "mysql",
      options: { ...DEFAULT_MYSQL_OPTIONS, functions: false },
    },
    result: { diffs: [{ type: "added", objectType: "table", name: "orders" }], syncSql: "" },
  });
  executeQuery.mockResolvedValue({ rows: [["5.7.44"]] });
  const initial = "CREATE TABLE `dest`.`orders` (id int);";
  const refresh = Promise.withResolvers<{ syncSql: string }>();
  generateSchemaSyncPlan.mockImplementation((_input, options) => (options.targetServerVersion ? refresh.promise : Promise.resolve({ syncSql: initial })));
  props.open = true;
  await vi.waitFor(() => expect(generateSchemaSyncPlan).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ databaseType: "mysql", targetSchema: "dest", includeDatabaseName: true, targetServerVersion: "5.7.44" })));
  const deploy = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === en.diff.nextStepDeploy);
  expect(deploy).toBeDefined();
  deploy!.click();
  await vi.waitFor(() => expect(document.querySelector(".deploy-sql-editor .cm-content")).toBeTruthy());
  const editor = EditorView.findFromDOM(document.querySelector(".deploy-sql-editor .cm-content")!)!;
  expect(editor.state.doc.toString()).toBe(initial);
  editor.dispatch({ changes: { from: 0, insert: "-- reviewed\n" } });
  await nextTick();
  refresh.resolve({ syncSql: "-- regenerated" });
  await refresh.promise;
  await nextTick();
  expect(editor.state.doc.toString()).toBe("-- reviewed\n" + initial);
});

async function openDeployConfirmation(dbType: "clickhouse" | "mysql" = "clickhouse") {
  const props = reactive({ open: false, sessionId: "deploy-target" });
  mountDiffComponent(SchemaDiffDialog, props);
  const connections = useConnectionStore();
  connections.connections = [{ id: "target", name: "Destination", db_type: dbType, host: "localhost", port: 8123, username: "", password: "" }];
  vi.spyOn(connections, "ensureConnected").mockResolvedValue(undefined);
  getSchemaDiffSession.mockReturnValue({
    id: props.sessionId,
    status: "completed",
    config: {
      sourceConnectionId: "source",
      sourceDatabase: "src",
      sourceSchema: "",
      targetConnectionId: "target",
      targetDatabase: "dest",
      targetSchema: "",
      sourceDbType: dbType,
      targetDbType: dbType,
      options: { ...DEFAULT_MYSQL_OPTIONS, functions: false },
    },
    result: { diffs: ["orders", "products", "items"].map((name) => ({ type: "added", objectType: "table", name })), syncSql: "" },
  });
  const definition = dbType === "clickhouse" ? "(id UInt32) ENGINE=Memory" : "(id INT)";
  const sql = ["orders", "products", "items"].map((name) => `CREATE TABLE ${name} ${definition};`).join("\n");
  executeQuery.mockResolvedValue({ rows: [["24.3.2.23"]] });
  generateSchemaSyncPlan.mockResolvedValue({ syncSql: sql });
  props.open = true;

  const button = (label: string) =>
    vi.waitFor(() => {
      const el = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label);
      expect(el).toBeDefined();
      return el!;
    });
  (await button(en.diff.nextStepDeploy)).click();
  await vi.waitFor(() => expect(document.querySelector(".deploy-sql-editor .cm-content")).toBeTruthy());
  (await button(en.diff.deployToServer)).click();
  const confirm = await button(en.diff.confirmDeploy);
  return { sql, confirm, connections };
}

it("requires explicit approval before deploying native ClickHouse statements outside a transaction", async () => {
  const { confirm, sql } = await openDeployConfirmation();
  expect(confirm.disabled).toBe(true);
  confirm.click();
  await nextTick();
  expect(executeMulti).not.toHaveBeenCalled();
  expect(executeScriptWith2pc).not.toHaveBeenCalled();

  const checkbox = confirm.closest('[role="dialog"]')?.querySelector<HTMLInputElement>("input[data-clickhouse-autocommit]");
  expect(checkbox?.checked).toBe(false);
  checkbox!.click();
  await nextTick();
  expect(confirm.disabled).toBe(false);
  executeMulti.mockResolvedValue([{ statement_index: 0 }, { statement_index: 1 }, { statement_index: 2 }]);
  confirm.click();
  await vi.waitFor(() => expect(executeMulti).toHaveBeenCalledWith("target", "dest", sql, undefined, undefined, { continueOnError: false, maxRows: 1 }));
  expect(executeMulti).toHaveBeenCalledTimes(1);
  expect(executeScriptWith2pc).not.toHaveBeenCalled();
});

it.each([false, true])("only reports continued execution when ClickHouse continue-on-error is selected (%s)", async (allowContinue) => {
  const { confirm } = await openDeployConfirmation();
  const dialog = confirm.closest('[role="dialog"]')!;
  const consent = dialog.querySelector<HTMLInputElement>("input[data-clickhouse-autocommit]")!;
  const resume = dialog.querySelector<HTMLInputElement>("input[type=checkbox]:not([data-clickhouse-autocommit])")!;
  if (allowContinue) resume.click();
  await nextTick();
  expect(confirm.disabled).toBe(true);
  consent.click();
  await nextTick();
  executeMulti.mockResolvedValue([{ statement_index: 0 }, { statement_index: 1, execution_error: true }, ...(allowContinue ? [{ statement_index: 2 }] : [])]);

  confirm.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Statement failed"));
  expect(executeMulti).toHaveBeenCalledTimes(1);
  expect(executeMulti.mock.calls[0]?.[5].continueOnError).toBe(allowContinue);
  expect(executeScriptWith2pc).not.toHaveBeenCalled();
  expect(document.body.textContent?.includes(en.diff.deployCompletedWithErrorsTitle)).toBe(allowContinue);
  if (!allowContinue) expect(document.body.textContent).toContain("#2: Statement failed");
});

it("rejects an approved ClickHouse deploy after its destination changes", async () => {
  const { confirm, connections } = await openDeployConfirmation();
  confirm.closest('[role="dialog"]')!.querySelector<HTMLInputElement>("input[data-clickhouse-autocommit]")!.click();
  connections.connections[0]!.host = "other.invalid";
  await nextTick();
  confirm.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain(en.processList.oracleConnectionChanged));
  expect(executeMulti).not.toHaveBeenCalled();
  expect(executeScriptWith2pc).not.toHaveBeenCalled();
});

it("retains the normal deploy channel for other engines", async () => {
  const { confirm } = await openDeployConfirmation("mysql");
  expect(confirm.disabled).toBe(false);
  expect(document.querySelector("input[data-clickhouse-autocommit]")).toBeNull();
  executeScriptWith2pc.mockResolvedValue({ status: "committed" });
  confirm.click();
  await vi.waitFor(() => expect(executeScriptWith2pc).toHaveBeenCalledTimes(1));
  expect(executeMulti).not.toHaveBeenCalled();
});

async function showSyncHistory() {
  const button = document.querySelector<HTMLButtonElement>("[data-compare-history]");
  expect(button).toBeTruthy();
  button!.click();
  await nextTick();
  return document.querySelector<HTMLElement>("[data-compare-run]")!;
}

it("reports the actual transaction outcome and counts without retaining script text", async () => {
  const { confirm } = await openDeployConfirmation("mysql");
  executeScriptWith2pc.mockResolvedValue({ status: "rolled_back", executed_count: 1, statement_count: 3, error: "sensitive detail" });
  confirm.click();
  await vi.waitFor(() => expect(executeScriptWith2pc).toHaveBeenCalledOnce());
  const row = await showSyncHistory();
  expect(row.dataset.status).toBe("rolledBack");
  expect(row.textContent).toContain("Destination");
  expect(row.textContent).toContain("1/3");
  expect(row.textContent).not.toMatch(/CREATE TABLE|sensitive detail/);
});

it.each(["rollback", "rollbackError", "commitError"])("tracks a data batch and finishes its history after %s", async (action) => {
  const session = dataSession();
  Object.assign(session.config, { sourceConnectionId: "src", sourceDatabase: "orders", targetConnectionId: "target", targetDatabase: "backup" });
  session.syncPlan = { ...emptyDataCompareSyncPlan(), statementCount: 1, syncStatements: ["INSERT INTO items VALUES ('private sample')"], syncSql: "INSERT INTO items VALUES ('private sample');" };
  getDataCompareSession.mockReturnValue(session);
  const props = reactive({ open: false, sessionId: session.id });
  mountDiffComponent(DataCompareDialog, props);
  const store = useConnectionStore();
  store.connections = [{ id: "target", name: "Archive", db_type: "mysql", host: "localhost", port: 3306, username: "", password: "" }];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const begin = vi.spyOn(api, "beginManualTransaction").mockResolvedValue("transaction");
  let complete!: () => void;
  const execute = vi.spyOn(api, "executeInManualTransaction").mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = () => resolve([]);
      }),
  );
  const rollback = vi.spyOn(api, "rollbackManualTransaction").mockResolvedValue({ columns: [], rows: [], execution_time_ms: 0, affected_rows: 0 });
  const commit = vi.spyOn(api, "commitManualTransaction").mockRejectedValue(new Error("commit timeout"));
  if (action === "rollbackError") rollback.mockRejectedValueOnce(new Error("rollback timeout"));
  onTestFinished(() => {
    commit.mockRestore();
    begin.mockRestore();
    execute.mockRestore();
    rollback.mockRestore();
  });
  props.open = true;
  const button = (label: string) => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)!;
  await vi.waitFor(() => expect(button(en.diff.executeSync)?.disabled).toBe(false));
  const toggle = [...document.querySelectorAll("label")].find((item) => item.textContent?.trim() === en.toolbar.manualTransaction)!.querySelector("input")!;
  if (!toggle.checked) toggle.click();
  await nextTick();
  button(en.diff.executeSync).click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  const row = await showSyncHistory();
  expect(row.dataset.status).toBe("running");
  complete();
  await vi.waitFor(() => expect(row.dataset.status).toBe("pendingCommit"));
  expect(row.textContent).toContain("1/1");
  expect(row.textContent).not.toContain("private sample");
  const history = useCompareSyncHistory();
  button(action === "commitError" ? en.toolbar.commit : en.toolbar.rollback).click();
  await vi.waitFor(() => expect(row.dataset.status).toBe(action === "rollback" ? "rolledBack" : "unknown"));
  expect(commit).toHaveBeenCalledTimes(action === "commitError" ? 1 : 0);
  expect(rollback).toHaveBeenCalledTimes(action === "commitError" ? 0 : 1);
  expect(history.runs[0].ended).toBeDefined();
  history.clear();
  expect(history.runs).toEqual([]);
});

it("retains unresolved entries through the rolling window and clear without crossing app instances", () => {
  const pinia = createPinia();
  const history = useCompareSyncHistory(pinia);
  const endpoints = { source: "orders", target: "reports" };
  const active = history.start("data", endpoints, 10);
  const pending = history.start("data", endpoints, 1);
  pending.state = "pendingCommit";
  for (let i = 0; i < 55; i++) finishSyncRun(history.start("schema", endpoints), "done");
  expect(history.runs).toHaveLength(52);
  history.clear();
  expect(history.runs.map((r) => r.state)).toEqual(["pendingCommit", "running"]);
  finishSyncRun(active, "failed");
  finishSyncRun(pending, "committed");
  const other = createPinia();
  expect(useCompareSyncHistory(other).runs).toHaveLength(0);
  history.clear();
  expect(history.runs).toEqual([]);
  disposePinia(pinia);
  disposePinia(other);
  setActivePinia(undefined);
});
