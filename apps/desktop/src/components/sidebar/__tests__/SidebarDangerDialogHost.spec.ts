// @vitest-environment happy-dom
import { EditorView } from "@codemirror/view";
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { BackendErrorException, type BackendError } from "@/lib/backend/errorUtils";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { openSidebarDangerDialog, findConflictingPendingSidebarEntries, findConflictingPendingSidebarTarget } from "@/lib/sidebar/sidebarDangerDialog";
import { buildTableTreeNodes } from "@/lib/table/tableTree";
import { useToast } from "@/composables/useToast";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { QueryResult, QueryTab, TreeNode } from "@/types/database";
import ObjectSourceDialog from "@/components/objects/ObjectSourceDialog.vue";
import SidebarDangerDialogHost from "../SidebarDangerDialogHost.vue";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";
import { pendingSidebarTableMutations, resetSidebarTreeDialogState, sidebarDangerRunningDismiss } from "../sidebarTreeDialogState";

const t = i18n.global.t;
const dialog = () => document.querySelector('[role="dialog"]');
const close = () => dialog()!.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!.click();
function button(key: string) {
  return [...dialog()!.querySelectorAll("button")].find((el) => el.textContent?.trim() === t(key))!;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetSidebarTreeDialogState();
  useToast().dismissToast();
  useToast().message.value = "";
  useToast().persistentMessages.value = [];
});

function mountSidebar() {
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  vi.spyOn(api, "closeClientConnectionSession").mockResolvedValue(undefined);
  const pinia = createPinia();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const connection: TreeNode = { id: "pg", type: "connection", connectionId: "pg", label: "Test" };
  const app = createApp({
    render: () => [h(SidebarTreeRuntimeHost, { ref: host, node: connection, depth: 0, onOpenDangerDialog: openSidebarDangerDialog }), h(SidebarDangerDialogHost)],
  })
    .use(pinia)
    .use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "pg", name: "Test", db_type: "postgres", host: "localhost", port: 5432, username: "test", password: "" }];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const remove = vi.spyOn(store, "removeTreeNode");
  const history = vi.spyOn(api, "saveHistory").mockResolvedValue(undefined);
  vi.spyOn(api, "buildEmptyTableSql").mockImplementation(async ({ tableName }) => `DELETE FROM "lab"."${tableName}";`);
  vi.spyOn(api, "buildTruncateTableSql").mockImplementation(async ({ tableName }) => `TRUNCATE TABLE "lab"."${tableName}";`);
  vi.spyOn(api, "buildDropTableSql").mockImplementation(async ({ tableName }) => `DROP TABLE "lab"."${tableName}";`);
  vi.spyOn(api, "buildDropSchemaSql").mockImplementation(async ({ schema }) => `DROP SCHEMA "${schema}";`);
  const query = Promise.withResolvers<QueryResult>();
  const execute = vi.spyOn(api, "executeQuery").mockReturnValue(query.promise);
  const cancel = vi.spyOn(api, "cancelQuery").mockResolvedValue(false);
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());

  async function requestNode(node: TreeNode, action = "dropTable") {
    const menu = host.value!.buildContextMenu(node);
    const item = menu.flatMap((entry) => entry.children ?? [entry]).find((entry) => entry.sidebarActionId === `contextMenu.${action}`);
    await item!.action!();
    await nextTick();
  }
  async function request(label: string, action = "dropTable") {
    await requestNode({ id: label, type: "table", connectionId: "pg", database: "test", schema: "lab", label, tableName: label }, action);
  }
  async function open(label: string, action = "dropTable") {
    await request(label, action);
    await vi.waitFor(() => expect(dialog()?.textContent).toContain(label));
  }
  return { host, open, request, requestNode, execute, query, cancel, remove, history, store, queryStore: useQueryStore(pinia), safety: useProductionSafetyStore(pinia) };
}

function dorisView(database: string): TreeNode {
  return { id: database + ":sales", type: "materialized_view", connectionId: "pg", database, label: "sales", objectName: "sales" };
}

it("previews a qualified Doris materialized view before keyboard deletion", async () => {
  const { host, store, execute } = mountSidebar();
  store.connections[0].db_type = "mysql";
  store.connections[0].driver_profile = "selectdb";
  const sql = "DROP MATERIALIZED VIEW `app`.`sales`;";
  const build = vi.spyOn(api, "buildDropObjectSql").mockResolvedValue(sql);
  const node = dorisView("app");
  store.selectedTreeNodeId = node.id;
  host.value!.handleRowKeydown(node, new KeyboardEvent("keydown", { key: "Delete" }));
  await vi.waitFor(() => expect(dialog()?.textContent).toContain(sql));
  expect(build.mock.calls[0]![0].schema).toBe("app");
  expect(execute).not.toHaveBeenCalled();
  close();
});

it("keeps a dismissed Doris MV preview from changing the SQL of a same-name view in another database", async () => {
  const { requestNode, store, execute } = mountSidebar();
  store.connections[0].db_type = "doris";
  const first = Promise.withResolvers<string>();
  const currentSql = "DROP MATERIALIZED VIEW `current_db`.`sales`;";
  const build = vi.spyOn(api, "buildDropObjectSql").mockReturnValueOnce(first.promise).mockResolvedValue(currentSql);

  await requestNode(dorisView("old_db"), "dropView");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("sales"));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await requestNode(dorisView("current_db"), "dropView");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("sales"));
  expect(build.mock.calls.map(([options]) => options.schema)).toEqual(["old_db", "current_db"]);
  first.resolve("DROP MATERIALIZED VIEW `old_db`.`sales`;");
  await first.promise;
  await nextTick();
  expect(dialog()?.textContent).toContain(currentSql);

  button("contextMenu.dropView").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  expect(execute.mock.calls[0].slice(0, 3)).toEqual(["pg", "current_db", currentSql]);
});

it("waits for the Doris MV preview and retries a failed build for the same target", async () => {
  const { requestNode, store, execute } = mountSidebar();
  store.connections[0].db_type = "doris";
  const preview = Promise.withResolvers<string>();
  const sql = "DROP MATERIALIZED VIEW `current_db`.`sales`;";
  const build = vi.spyOn(api, "buildDropObjectSql").mockReturnValueOnce(preview.promise).mockResolvedValue(sql);

  await requestNode(dorisView("current_db"), "dropView");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("sales"));
  expect(button("contextMenu.dropView").disabled).toBe(true);
  expect(execute).not.toHaveBeenCalled();
  preview.reject(new Error("Preview unavailable"));
  await vi.waitFor(() => expect(button("contextMenu.dropView").disabled).toBe(false));
  button("contextMenu.dropView").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  expect(build.mock.calls.map(([options]) => options.schema)).toEqual(["current_db", "current_db"]);
  expect(execute.mock.calls[0].slice(0, 3)).toEqual(["pg", "current_db", sql]);
});

it("dismisses a pending DROP after unconfirmed cancellation without resubmitting it", async () => {
  const { open, request, execute, cancel, remove, history } = mountSidebar();
  await open("alpha");
  const drop = button("contextMenu.dropTable");
  drop.click();
  drop.click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  const id = execute.mock.calls[0][4];
  expect(execute).toHaveBeenCalledWith("pg", "test", 'DROP TABLE "lab"."alpha";', "lab", expect.any(String), expect.anything());
  button("dangerDialog.cancelRunning").click();
  await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.tableOperationCancelPending", { name: "alpha" })));
  expect(cancel).toHaveBeenCalledWith(id);
  expect(button("dangerDialog.cancelRunning").disabled).toBe(false);
  expect(dialog()!.querySelector<HTMLInputElement>("input[type=checkbox]")?.disabled).toBe(true);
  close();
  await nextTick();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(document.body.style.pointerEvents).not.toBe("none");
  expect(remove).not.toHaveBeenCalled();
  expect(history).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "alpha" }));
  await request("alpha");
  expect(dialog()).toBeNull();
  expect(execute).toHaveBeenCalledTimes(1);
  await open("beta");
});

it("keeps late query and cancel responses scoped to the dismissed table", async () => {
  const { open, execute, query, cancel, remove, history } = mountSidebar();
  const firstCancel = Promise.withResolvers<boolean>();
  const secondCancel = Promise.withResolvers<boolean>();
  const second = Promise.withResolvers<QueryResult>();
  cancel.mockReturnValueOnce(firstCancel.promise).mockReturnValueOnce(secondCancel.promise);
  execute.mockReturnValueOnce(query.promise).mockReturnValueOnce(second.promise);

  await open("alpha");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  const cancelButton = button("dangerDialog.cancelRunning");
  cancelButton.click();
  cancelButton.click();
  expect(cancel).toHaveBeenCalledTimes(1);
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await open("beta");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  expect(execute.mock.calls[1][2]).toBe('DROP TABLE "lab"."beta";');
  expect(execute.mock.calls[1][4]).not.toBe(execute.mock.calls[0][4]);
  button("dangerDialog.cancelRunning").click();
  expect(cancel).toHaveBeenLastCalledWith(execute.mock.calls[1][4]);

  firstCancel.resolve(true);
  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  await vi.waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith("alpha"));
  expect(history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ success: true, target: "alpha" }));
  expect(dialog()?.textContent).toContain("beta");
  expect(button("dangerDialog.cancelRunning").disabled).toBe(true);
  expect(button("contextMenu.dropTable").disabled).toBe(true);

  secondCancel.resolve(false);
  await vi.waitFor(() => expect(button("dangerDialog.cancelRunning").disabled).toBe(false));
  expect(cancel).toHaveBeenLastCalledWith(execute.mock.calls[1][4]);
  second.reject(new Error("permission denied"));
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(remove).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledTimes(2);
});

it("keeps the production confirmation in control before dispatch", async () => {
  const { open, execute, store, safety, history, remove } = mountSidebar();
  store.connections[0].is_production = true;
  await open("alpha");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(safety.pending?.sql).toBe('DROP TABLE "lab"."alpha";'));
  close();
  await nextTick();
  expect(dialog()?.textContent).toContain("alpha");
  safety.cancel();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(execute).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(history).not.toHaveBeenCalled();
});

it.each([false, true])("does not infer cancellation from a timeout and cancel acknowledgement %s", async (acknowledged) => {
  const { open, execute, query, cancel, remove, history } = mountSidebar();
  await open("alpha");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  const detail = "Statement has not returned after 30s. It is still running on the server and its result is unknown — check the data before retrying. Nothing was cancelled.";
  query.reject(new BackendErrorException({ version: 1, code: "DBX-JDBC-2002", messageKey: "backendErrors.jdbc.operationTimedOut", messageParams: { stage: "execute" }, source: "jdbc_agent", operationOutcome: "unknown", detail }));
  await vi.waitFor(() => expect(useToast().persistentMessages.value.map((entry) => entry.message)).toContain(t("contextMenu.tableOperationTimedOut", { name: "alpha", message: detail })));
  expect(cancel).not.toHaveBeenCalled();
  cancel.mockResolvedValue(acknowledged);
  button("dangerDialog.cancelRunning").click();
  if (!acknowledged) {
    await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.tableOperationCancelPending", { name: "alpha" })));
    close();
  }
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(useToast().message.value).not.toBe(t("contextMenu.tableOperationCancelled", { name: "alpha" }));
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "alpha" }));
  expect(execute).toHaveBeenCalledTimes(1);
  expect(history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ success: false, target: "alpha" }));
  expect(remove).not.toHaveBeenCalled();
  // Write timeout retains a reconciliation guard for alpha (even when cancel returned true)
  // without blocking unrelated table beta.
  expect([...pendingSidebarTableMutations.values()]).toEqual([expect.objectContaining({ phase: "reconcile", target: expect.objectContaining({ label: "alpha" }) })]);
  await open("beta");
  expect(document.querySelector('[data-testid="danger-dialog-timeout-reconcile"]')).toBeNull();
  expect(button("contextMenu.dropTable").disabled).toBe(false);
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // Re-opening alpha requires explicit user reconciliation before Confirm is enabled.
  await open("alpha");
  const reconcileBox = document.querySelector<HTMLInputElement>('[data-testid="danger-dialog-timeout-reconcile"] input[type="checkbox"]');
  expect(reconcileBox).not.toBeNull();
  expect(reconcileBox!.checked).toBe(false);
  expect(button("contextMenu.dropTable").disabled).toBe(true);
  button("contextMenu.dropTable").click();
  await nextTick();
  expect(execute).toHaveBeenCalledTimes(1);

  // Closing without reconciling preserves the guard; checking and confirming clears it without deadlocking.
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(pendingSidebarTableMutations.size).toBe(1);

  await open("alpha");
  const retryBox = document.querySelector<HTMLInputElement>('[data-testid="danger-dialog-timeout-reconcile"] input[type="checkbox"]')!;
  retryBox.click();
  await nextTick();
  expect(button("contextMenu.dropTable").disabled).toBe(false);
  execute.mockResolvedValueOnce({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(pendingSidebarTableMutations.size).toBe(0);
});

it("applies the timed-out reconciliation guard to batch targets and skips it for not_started timeouts", async () => {
  const { open, requestNode, execute, query, store } = mountSidebar();
  const alphaNode: TreeNode = { id: "pg:test:lab:tables:lab:alpha", type: "table", connectionId: "pg", database: "test", schema: "lab", label: "alpha", tableName: "alpha" };
  const betaNode: TreeNode = { id: "pg:test:lab:tables:lab:beta", type: "table", connectionId: "pg", database: "test", schema: "lab", label: "beta", tableName: "beta" };
  const labSchema: TreeNode = { id: "pg:test:lab", type: "schema", connectionId: "pg", database: "test", schema: "lab", label: "lab", isExpanded: true, children: [alphaNode, betaNode] };
  store.treeNodes = [
    {
      id: "pg",
      type: "connection",
      connectionId: "pg",
      label: "Test",
      isExpanded: true,
      children: [{ id: "pg:test", type: "database", connectionId: "pg", database: "test", label: "test", isExpanded: true, children: [labSchema] }],
    },
  ];

  // Negative case: a connect-stage timeout (operationOutcome: "not_started") must not leave a stale guard.
  const notStarted = Promise.withResolvers<QueryResult>();
  execute.mockReturnValueOnce(notStarted.promise);
  await open("alpha", "truncateTable");
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  notStarted.reject(new BackendErrorException({ version: 1, code: "DBX-JDBC-2001", messageKey: "backendErrors.jdbc.operationTimedOut", messageParams: { stage: "connect" }, source: "jdbc_agent", operationOutcome: "not_started", detail: "Timed out connecting" }));
  await vi.waitFor(() => expect(dialog()).not.toBeNull());
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(pendingSidebarTableMutations.size).toBe(0);

  // Positive case: write-stage timeout on alpha guards batch TRUNCATE on [alpha, beta] launched from beta.
  execute.mockReturnValueOnce(query.promise);
  await requestNode(alphaNode, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("alpha"));
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  query.reject(new BackendErrorException({ version: 1, code: "DBX-JDBC-2002", messageKey: "backendErrors.jdbc.operationTimedOut", messageParams: { stage: "execute" }, source: "jdbc_agent", operationOutcome: "unknown", detail: "Still running" }));
  await vi.waitFor(() => expect(useToast().persistentMessages.value.length).toBeGreaterThan(0));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  store.selectedTreeNodeIds = [alphaNode.id, betaNode.id];
  await requestNode(betaNode, "truncateTable");
  await vi.waitFor(() => expect(dialog()).not.toBeNull());
  const batchBox = document.querySelector<HTMLInputElement>('[data-testid="danger-dialog-timeout-reconcile"] input[type="checkbox"]');
  expect(batchBox).not.toBeNull();
  const batchConfirm = [...dialog()!.querySelectorAll("button")].find((el) => el.textContent?.trim() === t("contextMenu.batchTruncate", { count: 2 }))!;
  expect(batchConfirm).toBeDefined();
  expect(batchConfirm.disabled).toBe(true);
  batchBox!.click();
  await nextTick();
  expect(batchConfirm.disabled).toBe(false);
});

it("does not let late SQL previews or failures affect the next confirmation", async () => {
  const { open, execute, cancel, query, remove } = mountSidebar();
  const preview = Promise.withResolvers<string>();
  vi.mocked(api.buildDropTableSql).mockReturnValueOnce(preview.promise);
  await open("alpha");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(cancel).not.toHaveBeenCalled();
  await open("beta");
  preview.resolve('DROP TABLE "lab"."alpha";');
  query.reject(new Error("permission denied"));
  await vi.waitFor(() => expect(useToast().persistentMessages.value.map((entry) => entry.message)).toContain(t("contextMenu.tableOperationFailed", { message: "permission denied" })));
  expect(remove).not.toHaveBeenCalled();
  expect(dialog()?.textContent).toContain('DROP TABLE "lab"."beta";');
  execute.mockResolvedValueOnce({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith("beta"));
  expect(execute.mock.calls[1][2]).toBe('DROP TABLE "lab"."beta";');
});

it.each(["emptyTable", "truncateTable"])("keeps %s dismissible while cancellation is pending", async (action) => {
  const { open, execute, cancel, history } = mountSidebar();
  await open("alpha", action);
  button(`contextMenu.${action}`).click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  cancel.mockReturnValue(new Promise(() => {}));
  vi.useFakeTimers();
  try {
    button("dangerDialog.cancelRunning").click();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(useToast().message.value).toBe(t("contextMenu.tableOperationCancelPending", { name: "alpha" }));
    expect(button("dangerDialog.cancelRunning").disabled).toBe(false);
    close();
  } finally {
    vi.useRealTimers();
  }
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(history).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(1);
  await open("beta");
});

it("blocks batch operations and relaid-out table nodes when any affected table has an in-flight dismissed operation", async () => {
  const { requestNode, open, execute, query, store } = mountSidebar();
  const alphaGrouped: TreeNode = { id: "pg:test:lab:tables:lab:alpha", type: "table", connectionId: "pg", database: "test", schema: "lab", label: "alpha", tableName: "alpha" };
  const betaGrouped: TreeNode = { id: "pg:test:lab:tables:lab:beta", type: "table", connectionId: "pg", database: "test", schema: "lab", label: "beta", tableName: "beta" };
  const alphaSimple: TreeNode = { id: "pg:test:lab:lab:alpha", type: "table", connectionId: "pg", database: "test", schema: "lab", label: "alpha", tableName: "alpha" };
  const labSchema: TreeNode = { id: "pg:test:lab", type: "schema", connectionId: "pg", database: "test", schema: "lab", label: "lab", isExpanded: true, children: [alphaGrouped, betaGrouped] };
  store.treeNodes = [
    {
      id: "pg",
      type: "connection",
      connectionId: "pg",
      label: "Test",
      isExpanded: true,
      children: [{ id: "pg:test", type: "database", connectionId: "pg", database: "test", label: "test", isExpanded: true, children: [labSchema] }],
    },
  ];

  await requestNode(alphaGrouped, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("alpha"));
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // Selecting [alpha, beta] and launching batch TRUNCATE/DROP/EMPTY from beta must be blocked by alpha.
  store.selectedTreeNodeIds = [alphaGrouped.id, betaGrouped.id];
  for (const action of ["truncateTable", "dropTable", "emptyTable"] as const) {
    useToast().message.value = "";
    await requestNode(betaGrouped, action);
    await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "alpha" })));
    expect(dialog()).toBeNull();
  }

  // Switching sidebar layout changes alpha's TreeNode id, but stable DB identity still blocks it.
  store.selectedTreeNodeIds = [alphaSimple.id];
  useToast().message.value = "";
  await requestNode(alphaSimple, "dropTable");
  expect(dialog()).toBeNull();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "alpha" }));

  // Dropping the enclosing schema is also blocked while alpha has an unknown outcome.
  store.selectedTreeNodeIds = [labSchema.id];
  useToast().message.value = "";
  await requestNode(labSchema, "dropSchema");
  expect(dialog()).toBeNull();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "alpha" }));
  expect(execute).toHaveBeenCalledTimes(1);

  // Unrelated table beta and same-named table in another schema remain operable.
  const otherSchemaAlpha: TreeNode = { id: "pg:test:other:tables:other:alpha", type: "table", connectionId: "pg", database: "test", schema: "other", label: "alpha", tableName: "alpha" };
  store.selectedTreeNodeIds = [otherSchemaAlpha.id];
  await requestNode(otherSchemaAlpha, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("alpha"));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  store.selectedTreeNodeIds = [betaGrouped.id];
  await open("beta", "truncateTable");
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // Once the background TRUNCATE settles, alpha is unblocked again.
  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.truncateTableSuccess", { name: "alpha" })));
  await requestNode(alphaSimple, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("alpha"));
});

function createDataTab(id: string, tableName: string, extra: Partial<QueryTab> = {}): QueryTab {
  return {
    id,
    title: tableName,
    sql: `SELECT * FROM "lab"."${tableName}"`,
    mode: "data",
    connectionId: "pg",
    database: "test",
    schema: "lab",
    isExecuting: false,
    result: { columns: ["id"], rows: [[1]], affected_rows: 1, execution_time_ms: 5 },
    tableMeta: { tableName, database: "test", schema: "lab", columns: [{ name: "id", data_type: "int4", nullable: false, is_primary_key: true }], primaryKeys: ["id"] },
    tableMetaUpdatedAt: Date.now(),
    tableMetaGeneration: 0,
    ...extra,
  };
}

it.each(["truncateTable", "emptyTable"] as const)("skips dirty data tabs when a dismissed %s finishes in the background", async (action) => {
  const { open, execute, query, queryStore } = mountSidebar();
  const dirtyTab = createDataTab("tab-dirty", "alpha");
  const draftTab = createDataTab("tab-draft", "alpha");
  const cleanTab = createDataTab("tab-clean", "alpha");
  queryStore.tabs = [dirtyTab, draftTab, cleanTab];
  const refreshResult: QueryResult = { columns: ["id"], rows: [], affected_rows: 0, execution_time_ms: 4 };
  const refreshSpy = vi.spyOn(queryStore, "refreshDataTabsForTable");
  const executeMulti = vi.spyOn(api, "executeMulti").mockResolvedValue([refreshResult]);
  vi.spyOn(api, "buildTableSelectSql").mockResolvedValue('SELECT "id" FROM "lab"."alpha" LIMIT 100');

  await open("alpha", action);
  button(`contextMenu.${action}`).click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // User adds pending grid edits after dismissing the blocked operation.
  dirtyTab.pendingDataChangeCount = 1;
  draftTab.hasPendingDataEditorDraft = true;

  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });

  await vi.waitFor(() => expect(refreshSpy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ connectionId: "pg", database: "test", schema: "lab", name: "alpha" }), { skipPendingChanges: true }));
  await vi.waitFor(() => expect(cleanTab.result?.rows).toEqual([]));
  expect(executeMulti).toHaveBeenCalledTimes(1);
  expect(dirtyTab.result?.rows).toEqual([[1]]);
  expect(dirtyTab.pendingDataChangeCount).toBe(1);
  expect(draftTab.result?.rows).toEqual([[1]]);
  expect(draftTab.hasPendingDataEditorDraft).toBe(true);
});

it("preserves dirty data and structure tabs while closing clean tabs after a dismissed DROP finishes", async () => {
  const { open, execute, query, queryStore } = mountSidebar();
  const dirtyDataTab = createDataTab("tab-dirty-data", "alpha");
  const cleanDataTab = createDataTab("tab-clean-data", "alpha");
  const dirtyStructureTab: QueryTab = {
    id: "tab-dirty-structure",
    title: "alpha",
    sql: "",
    mode: "structure",
    connectionId: "pg",
    database: "test",
    schema: "lab",
    structureTableName: "alpha",
    structureDraft: { dirty: true } as QueryTab["structureDraft"],
    isExecuting: false,
  };
  const nestedDraftStructureTab: QueryTab = {
    id: "tab-nested-draft-structure",
    title: "alpha",
    sql: "",
    mode: "structure",
    connectionId: "pg",
    database: "test",
    schema: "lab",
    structureTableName: "alpha",
    structureDraft: { dirty: false } as QueryTab["structureDraft"],
    hasPendingNestedDraft: true,
    isExecuting: false,
  };
  const cleanStructureTab: QueryTab = {
    id: "tab-clean-structure",
    title: "alpha",
    sql: "",
    mode: "structure",
    connectionId: "pg",
    database: "test",
    schema: "lab",
    structureTableName: "alpha",
    structureDraft: { dirty: false } as QueryTab["structureDraft"],
    isExecuting: false,
  };
  queryStore.tabs = [dirtyDataTab, cleanDataTab, dirtyStructureTab, nestedDraftStructureTab, cleanStructureTab];

  await open("alpha", "dropTable");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  dirtyDataTab.pendingDataChangeCount = 1;
  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });

  await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.dropTableSuccess", { name: "alpha" })));
  expect(queryStore.tabs.map((tab) => tab.id)).toEqual(["tab-dirty-data", "tab-dirty-structure", "tab-nested-draft-structure"]);
  expect(dirtyDataTab.pendingDataChangeCount).toBe(1);
});

it("emits dirty-change from ObjectSourceDialog when Oracle trigger Full Source has an unsaved draft", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "ora", name: "Oracle", db_type: "oracle", host: "localhost", port: 1521, username: "hr", password: "" }];
  store.connectedIds.add("ora");
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const triggerSql = 'CREATE OR REPLACE TRIGGER "HR"."TR_ORDERS" BEFORE INSERT ON "HR"."ORDERS" FOR EACH ROW BEGIN NULL; END;';
  vi.spyOn(api, "getObjectSource").mockResolvedValue({
    object_type: "TRIGGER",
    schema: "HR",
    name: "TR_ORDERS",
    source: triggerSql,
    editable: true,
    trigger: {
      name: "TR_ORDERS",
      event: "INSERT",
      timing: "BEFORE",
      enabled: true,
      valid: true,
      oracle_metadata: {
        contractVersion: 1,
        identityMode: "exact",
        engine: "oracle",
        owner: "HR",
        name: "TR_ORDERS",
        objectId: "42",
        scope: "TABLE",
        parent: { owner: "HR", name: "ORDERS", objectType: "TABLE" },
        definition: { origin: "dbms_metadata", format: "full", complete: true },
        errors: [],
        reads: { identity: { state: "available" }, scope: { state: "available" }, parent: { state: "available" }, enabled: { state: "available" }, validity: { state: "available" }, definition: { state: "available" }, errors: { state: "available" } },
      },
    },
  });
  vi.spyOn(api, "prepareOracleTriggerSql").mockResolvedValue({
    definition: triggerSql,
    sql: triggerSql,
    header: {
      scope: "RELATION",
      viewOnly: false,
      parentOwner: "HR",
      parentName: "ORDERS",
      parentObjectType: "TABLE",
    },
    structuredEditable: true,
  } as unknown as Awaited<ReturnType<typeof api.prepareOracleTriggerSql>>);

  const dirtyEvents: boolean[] = [];
  const dialogRef = ref<InstanceType<typeof ObjectSourceDialog>>();
  const app = createApp({
    render: () =>
      h(ObjectSourceDialog, {
        ref: dialogRef,
        open: true,
        connectionId: "ora",
        database: "ORCL",
        schema: "HR",
        executionSchema: "HR",
        name: "TR_ORDERS",
        objectType: "TRIGGER",
        triggerIdentityMode: "exact",
        databaseType: "oracle",
        dialect: "mysql",
        initialEditing: true,
        onDirtyChange: (dirty: boolean) => dirtyEvents.push(dirty),
      }),
  })
    .use(pinia)
    .use(i18n);
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());

  let editor: HTMLElement | null = null;
  await vi.waitFor(() => {
    editor = document.querySelector<HTMLElement>('[role="dialog"] .cm-content');
    expect(editor).not.toBeNull();
  });
  expect(dialogRef.value?.hasUnsavedDraft()).toBe(false);
  const editorView = EditorView.findFromDOM(editor!);
  expect(editorView).not.toBeNull();
  editorView!.dispatch({ changes: { from: editorView!.state.doc.length, insert: "\n-- edit" } });
  await vi.waitFor(() => expect(dialogRef.value?.hasUnsavedDraft()).toBe(true));
  expect(dirtyEvents.at(-1)).toBe(true);

  // Reverting back to the baseline clears dirty-change.
  editorView!.dispatch({ changes: { from: 0, to: editorView!.state.doc.length, insert: triggerSql } });
  await vi.waitFor(() => expect(dialogRef.value?.hasUnsavedDraft()).toBe(false));
  expect(dirtyEvents.at(-1)).toBe(false);

  // Edit again and unmount to verify cleanup emits false.
  editorView!.dispatch({ changes: { from: editorView!.state.doc.length, insert: "\n-- edit" } });
  await vi.waitFor(() => expect(dirtyEvents.at(-1)).toBe(true));
  app.unmount();
  expect(dirtyEvents.at(-1)).toBe(false);
});

it.each([
  ["emptyTable", "contextMenu.emptyTableSuccess"],
  ["truncateTable", "contextMenu.truncateTableSuccess"],
] as const)("keeps the success outcome and releases the modal before a slow grid refresh finishes after %s", async (action, successKey) => {
  const { open, execute, query, queryStore } = mountSidebar();
  const refreshDeferred = Promise.withResolvers<number>();
  const refreshSpy = vi.spyOn(queryStore, "refreshDataTabsForTable").mockReturnValue(refreshDeferred.promise);

  await open("alpha", action);
  button(`contextMenu.${action}`).click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });

  await vi.waitFor(() => expect(refreshSpy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ connectionId: "pg", database: "test", schema: "lab", name: "alpha" }), { skipPendingChanges: true }));
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(sidebarDangerRunningDismiss.value).toBeNull();
  expect(useToast().message.value).toBe(t(successKey, { name: "alpha" }));

  // Even while the slow grid refresh is still pending, alpha is not falsely locked as unknown-outcome.
  await open("alpha", action);
  expect(useToast().message.value).toBe(t(successKey, { name: "alpha" }));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  refreshDeferred.resolve(1);
});

it("does not replace success with unknown-outcome if closed after query completion while history is still saving", async () => {
  const { open, execute, query, history } = mountSidebar();
  const historyDeferred = Promise.withResolvers<void>();
  history.mockReturnValueOnce(historyDeferred.promise);

  await open("alpha", "truncateTable");
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  await vi.waitFor(() => expect(history).toHaveBeenCalledTimes(1));

  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(useToast().message.value).not.toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "alpha" }));

  historyDeferred.resolve(undefined);
  await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.truncateTableSuccess", { name: "alpha" })));
});

it("protects edits in a second tab and skips tabs repurposed via active-tab reuse during a stalled refresh", async () => {
  const { open, execute, query, queryStore } = mountSidebar();
  const firstTab = createDataTab("tab-first", "alpha");
  const editedTab = createDataTab("tab-edited", "alpha");
  const reusedTab = createDataTab("tab-reused", "alpha");
  queryStore.tabs = [firstTab, editedTab, reusedTab];

  const firstRefresh = Promise.withResolvers<QueryResult[]>();
  const executeMulti = vi.spyOn(api, "executeMulti").mockReturnValueOnce(firstRefresh.promise);
  vi.spyOn(api, "buildTableSelectSql").mockResolvedValue('SELECT "id" FROM "lab"."alpha" LIMIT 100');

  await open("alpha", "truncateTable");
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

  // Normal (non-dismissed) TRUNCATE closes the dialog before refreshing tabs.
  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await vi.waitFor(() => expect(executeMulti).toHaveBeenCalledTimes(1));

  // While the first tab's refresh is stalled, the user edits editedTab and reuses reusedTab for beta.
  editedTab.pendingDataChangeCount = 1;
  reusedTab.title = "beta";
  reusedTab.sql = 'SELECT * FROM "lab"."beta"';
  reusedTab.tableMeta = { tableName: "beta", database: "test", schema: "lab", columns: [{ name: "id", data_type: "int4", nullable: false, is_primary_key: true }], primaryKeys: ["id"] };
  reusedTab.isExecuting = true;

  firstRefresh.resolve([{ columns: ["id"], rows: [], affected_rows: 0, execution_time_ms: 5 }]);
  await vi.waitFor(() => expect(firstTab.result?.rows).toEqual([]));
  await nextTick();
  await Promise.resolve();

  expect(executeMulti).toHaveBeenCalledTimes(1);
  expect(editedTab.result?.rows).toEqual([[1]]);
  expect(editedTab.pendingDataChangeCount).toBe(1);
  expect(reusedTab.title).toBe("beta");
  expect(reusedTab.isExecuting).toBe(true);
});

it("blocks overlapping operations across partitioned parents, children and multi-level subpartitions in both directions", async () => {
  const { requestNode, execute, query, store } = mountSidebar();
  const partitionTree = buildTableTreeNodes({
    nodeId: "pg:test:lab:tables",
    connectionId: "pg",
    database: "test",
    schema: "lab",
    includeSchemaInId: true,
    tables: [
      { name: "orders", table_type: "PARTITIONED TABLE" },
      { name: "orders_2026", table_type: "PARTITIONED TABLE", parent_schema: "lab", parent_name: "orders" },
      { name: "orders_2026_01", table_type: "TABLE", parent_schema: "lab", parent_name: "orders_2026" },
      { name: "orders_2025", table_type: "TABLE", parent_schema: "lab", parent_name: "orders" },
      { name: "beta", table_type: "TABLE" },
    ],
  });
  const orders = partitionTree.find((node) => node.label === "orders")!;
  const beta = partitionTree.find((node) => node.label === "beta")!;
  orders.isExpanded = true;
  orders.children![0]!.isExpanded = true;
  const ordersChildren = orders.children![0]!.children!;
  const orders2026 = ordersChildren.find((node) => node.label === "orders_2026")!;
  const orders2025 = ordersChildren.find((node) => node.label === "orders_2025")!;
  orders2026.isExpanded = true;
  orders2026.children![0]!.isExpanded = true;
  const orders202601 = orders2026.children![0]!.children!.find((node) => node.label === "orders_2026_01")!;
  const labSchema: TreeNode = { id: "pg:test:lab", type: "schema", connectionId: "pg", database: "test", schema: "lab", label: "lab", isExpanded: true, children: partitionTree };
  store.treeNodes = [
    {
      id: "pg",
      type: "connection",
      connectionId: "pg",
      label: "Test",
      isExpanded: true,
      children: [{ id: "pg:test", type: "database", connectionId: "pg", database: "test", label: "test", isExpanded: true, children: [labSchema] }],
    },
  ];

  // Direct helper checks without treeNodes cover immediate parent <-> child in both directions.
  expect(findConflictingPendingSidebarTarget({ target: orders }, [orders2026])?.label).toBe("orders_2026");
  expect(findConflictingPendingSidebarTarget({ target: orders2026 }, [orders])?.label).toBe("orders");
  expect(findConflictingPendingSidebarTarget({ target: orders2025 }, [orders2026])).toBeNull();
  // With treeNodes, multi-level ancestry (orders <-> orders_2026_01) is also blocked in both directions.
  expect(findConflictingPendingSidebarTarget({ target: orders }, [orders202601], store.treeNodes)?.label).toBe("orders_2026_01");
  expect(findConflictingPendingSidebarTarget({ target: orders202601 }, [orders], store.treeNodes)?.label).toBe("orders");

  // Dismissed pending TRUNCATE on child partition orders_2026 blocks single & batch TRUNCATE on parent orders.
  await requestNode(orders2026, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("orders_2026"));
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  useToast().message.value = "";
  await requestNode(orders, "truncateTable");
  expect(dialog()).toBeNull();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "orders_2026" }));

  store.selectedTreeNodeIds = [orders.id, beta.id];
  useToast().message.value = "";
  await requestNode(beta, "truncateTable");
  await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "orders_2026" })));
  expect(dialog()).toBeNull();

  // Grandchild orders_2026_01 is also blocked, while sibling orders_2025 remains operable.
  store.selectedTreeNodeIds = [orders202601.id];
  useToast().message.value = "";
  await requestNode(orders202601, "truncateTable");
  expect(dialog()).toBeNull();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "orders_2026" }));

  store.selectedTreeNodeIds = [orders2025.id];
  await requestNode(orders2025, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("orders_2025"));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(execute).toHaveBeenCalledTimes(1);

  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.truncateTableSuccess", { name: "orders_2026" })));

  // Reverse direction: dismissed TRUNCATE on parent orders blocks child orders_2026 and grandchild orders_2026_01.
  const parentQuery = Promise.withResolvers<QueryResult>();
  execute.mockReturnValueOnce(parentQuery.promise);
  store.selectedTreeNodeIds = [orders.id];
  await requestNode(orders, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("orders"));
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  for (const descendant of [orders2026, orders202601]) {
    store.selectedTreeNodeIds = [descendant.id, beta.id];
    useToast().message.value = "";
    await requestNode(beta, "truncateTable");
    await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "orders" })));
    expect(dialog()).toBeNull();
  }

  parentQuery.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.truncateTableSuccess", { name: "orders" })));
});

it.each([
  { code: "DBX-JDBC-2003", messageKey: "backendErrors.jdbc.operationCanceled", detail: "Cancel outcome unknown" },
  { code: "DBX-JDBC-1002", messageKey: "backendErrors.jdbc.connectionInterrupted", detail: "Connection dropped during execute" },
] as const)("retains a reconciliation guard when confirmEmptyTable ends with indeterminate $code", async (errorSpec) => {
  const { open, execute, query } = mountSidebar();
  await open("alpha", "emptyTable");
  button("contextMenu.emptyTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

  query.reject(
    new BackendErrorException({
      version: 1,
      code: errorSpec.code,
      messageKey: errorSpec.messageKey,
      messageParams: { stage: "execute" },
      source: "jdbc_agent",
      operationOutcome: "unknown",
      detail: errorSpec.detail,
    }),
  );
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect([...pendingSidebarTableMutations.values()]).toEqual([expect.objectContaining({ phase: "reconcile", target: expect.objectContaining({ label: "alpha" }) })]);

  // Re-opening alpha requires explicit reconciliation before Confirm is enabled.
  await open("alpha", "emptyTable");
  const reconcileBox = document.querySelector<HTMLInputElement>('[data-testid="danger-dialog-timeout-reconcile"] input[type="checkbox"]');
  expect(reconcileBox).not.toBeNull();
  expect(button("contextMenu.emptyTable").disabled).toBe(true);
  reconcileBox!.click();
  await nextTick();
  expect(button("contextMenu.emptyTable").disabled).toBe(false);
  execute.mockResolvedValueOnce({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 5 });
  button("contextMenu.emptyTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(pendingSidebarTableMutations.size).toBe(0);
});

it.each([
  { code: "DBX-JDBC-2003", messageKey: "backendErrors.jdbc.operationCanceled", operationOutcome: "not_started" as const, detail: "Cancelled before execution" },
  { code: "DBX-JDBC-4001", messageKey: "backendErrors.jdbc.sqlFailed", operationOutcome: "unknown" as const, detail: "permission denied for table alpha" },
])("does not retain a reconciliation guard for definite failure $code ($operationOutcome)", async (errorSpec) => {
  const { open, execute, query } = mountSidebar();
  await open("alpha", "emptyTable");
  button("contextMenu.emptyTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

  query.reject(
    new BackendErrorException({
      version: 1,
      code: errorSpec.code,
      messageKey: errorSpec.messageKey,
      messageParams: { stage: "execute" },
      source: "jdbc_agent",
      operationOutcome: errorSpec.operationOutcome,
      detail: errorSpec.detail,
    }),
  );
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(pendingSidebarTableMutations.size).toBe(0);

  await open("alpha", "emptyTable");
  expect(document.querySelector('[data-testid="danger-dialog-timeout-reconcile"]')).toBeNull();
  expect(button("contextMenu.emptyTable").disabled).toBe(false);
});

it("includes descendant partition schemas in conflict checks for both running and reconcile phases", async () => {
  const { requestNode, execute, query, store } = mountSidebar();
  const publicTables = buildTableTreeNodes({
    nodeId: "pg:test:public:tables",
    connectionId: "pg",
    database: "test",
    schema: "public",
    includeSchemaInId: true,
    tables: [{ name: "orders", table_type: "PARTITIONED TABLE" }],
  });
  const archiveTables = buildTableTreeNodes({
    nodeId: "pg:test:archive:tables",
    connectionId: "pg",
    database: "test",
    schema: "archive",
    includeSchemaInId: true,
    tables: [{ name: "orders_2026", table_type: "TABLE", parent_schema: "public", parent_name: "orders" }],
  });
  const archive2025Tables = buildTableTreeNodes({
    nodeId: "pg:test:archive_2025:tables",
    connectionId: "pg",
    database: "test",
    schema: "archive_2025",
    includeSchemaInId: true,
    tables: [{ name: "orders_2025", table_type: "TABLE", parent_schema: "public", parent_name: "orders" }],
  });
  const orders = publicTables[0]!;
  const orders2026 = archiveTables[0]!;
  const publicSchema: TreeNode = { id: "pg:test:public", type: "schema", connectionId: "pg", database: "test", schema: "public", label: "public", isExpanded: true, children: publicTables };
  const archiveSchema: TreeNode = { id: "pg:test:archive", type: "schema", connectionId: "pg", database: "test", schema: "archive", label: "archive", isExpanded: true, children: archiveTables };
  const archive2025Schema: TreeNode = { id: "pg:test:archive_2025", type: "schema", connectionId: "pg", database: "test", schema: "archive_2025", label: "archive_2025", isExpanded: true, children: archive2025Tables };
  const unrelatedSchema: TreeNode = { id: "pg:test:unrelated", type: "schema", connectionId: "pg", database: "test", schema: "unrelated", label: "unrelated", isExpanded: true, children: [] };
  store.treeNodes = [
    {
      id: "pg",
      type: "connection",
      connectionId: "pg",
      label: "Test",
      isExpanded: true,
      children: [{ id: "pg:test", type: "database", connectionId: "pg", database: "test", label: "test", isExpanded: true, children: [publicSchema, archiveSchema, archive2025Schema, unrelatedSchema] }],
    },
  ];

  // Helper checks across both phases: pending public.orders conflicts with child archive.orders_2026 AND DROP SCHEMA archive.
  for (const phase of ["running", "reconcile"] as const) {
    const entries: Array<[string, { target: TreeNode; phase: typeof phase }]> = [["exec-1", { target: orders, phase }]];
    expect(findConflictingPendingSidebarEntries({ target: orders2026 }, entries, store.treeNodes)).toHaveLength(1);
    expect(findConflictingPendingSidebarEntries({ target: archiveSchema }, entries, store.treeNodes)).toHaveLength(1);
    expect(findConflictingPendingSidebarEntries({ target: unrelatedSchema }, entries, store.treeNodes)).toHaveLength(0);
  }
  // Pending child archive.orders_2026 blocks its parent schema public, but NOT sibling partition schema archive_2025.
  expect(findConflictingPendingSidebarEntries({ target: publicSchema }, [["exec-2", { target: orders2026 }]], store.treeNodes)).toHaveLength(1);
  expect(findConflictingPendingSidebarEntries({ target: archive2025Schema }, [["exec-2", { target: orders2026 }]], store.treeNodes)).toHaveLength(0);

  // Mounted sidebar flow: running TRUNCATE public.orders blocks DROP SCHEMA archive, allows unrelated.
  await requestNode(orders, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("orders"));
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  useToast().message.value = "";
  await requestNode(archiveSchema, "dropSchema");
  expect(dialog()).toBeNull();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "orders" }));

  await requestNode(unrelatedSchema, "dropSchema");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("unrelated"));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // After indeterminate timeout, DROP SCHEMA archive requires explicit reconciliation.
  query.reject(new BackendErrorException({ version: 1, code: "DBX-JDBC-2002", messageKey: "backendErrors.jdbc.operationTimedOut", messageParams: { stage: "execute" }, source: "jdbc_agent", operationOutcome: "unknown", detail: "Still running" }));
  await vi.waitFor(() => expect([...pendingSidebarTableMutations.values()][0]?.phase).toBe("reconcile"));

  await requestNode(archiveSchema, "dropSchema");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("archive"));
  expect(document.querySelector('[data-testid="danger-dialog-timeout-reconcile"]')).not.toBeNull();
  expect(button("contextMenu.dropSchema").disabled).toBe(true);
});

it("preserves edits and cell drafts entered after a tab refresh SELECT has already started", async () => {
  const { open, execute, query, queryStore } = mountSidebar();
  const cleanTab = createDataTab("tab-clean-mid", "alpha");
  const draftTab = createDataTab("tab-draft-mid", "alpha", { resultViewGeneration: "gen-draft" });
  const errorDirtyTab = createDataTab("tab-error-mid", "alpha", { resultViewGeneration: "gen-error" });
  queryStore.tabs = [cleanTab, draftTab, errorDirtyTab];

  const firstSelect = Promise.withResolvers<QueryResult[]>();
  const secondSelect = Promise.withResolvers<QueryResult[]>();
  const thirdSelect = Promise.withResolvers<QueryResult[]>();
  const executeMulti = vi.spyOn(api, "executeMulti").mockReturnValueOnce(firstSelect.promise).mockReturnValueOnce(secondSelect.promise).mockReturnValueOnce(thirdSelect.promise);
  const closeQuerySession = vi.spyOn(api, "closeQuerySession").mockResolvedValue(undefined);
  vi.spyOn(api, "buildTableSelectSql").mockResolvedValue('SELECT "id" FROM "lab"."alpha" LIMIT 100');

  await open("alpha", "truncateTable");
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await vi.waitFor(() => expect(executeMulti).toHaveBeenCalledTimes(1));

  // First clean tab completes normally and receives the refreshed empty rows.
  firstSelect.resolve([{ columns: ["id"], rows: [], affected_rows: 0, execution_time_ms: 4 }]);
  await vi.waitFor(() => expect(cleanTab.result?.rows).toEqual([]));
  await vi.waitFor(() => expect(executeMulti).toHaveBeenCalledTimes(2));

  // While the second tab's SELECT is already in flight, user starts typing into Value Editor.
  draftTab.hasPendingDataEditorDraft = true;
  secondSelect.resolve([{ columns: ["id"], rows: [], affected_rows: 0, execution_time_ms: 4, session_id: "sess-discarded" }]);
  await vi.waitFor(() => expect(draftTab.isExecuting).toBe(false));
  expect(draftTab.result?.rows).toEqual([[1]]);
  expect(draftTab.resultViewGeneration).toBe("gen-draft");
  expect(draftTab.hasPendingDataEditorDraft).toBe(true);
  expect(closeQuerySession).toHaveBeenCalledWith("pg", "test", "sess-discarded", "tab-draft-mid", undefined, undefined);

  // While the third tab's SELECT is already in flight, user stages a grid edit and the SELECT fails.
  await vi.waitFor(() => expect(executeMulti).toHaveBeenCalledTimes(3));
  errorDirtyTab.pendingDataChangeCount = 1;
  thirdSelect.reject(new Error("refresh connection failed"));
  await vi.waitFor(() => expect(errorDirtyTab.isExecuting).toBe(false));
  expect(errorDirtyTab.result?.rows).toEqual([[1]]);
  expect(errorDirtyTab.resultViewGeneration).toBe("gen-error");
  expect(errorDirtyTab.pendingDataChangeCount).toBe(1);
});

it("matches unique case-insensitive partition parents while preserving exact matching for ambiguous names", () => {
  const foldedNodes = buildTableTreeNodes({
    nodeId: "pg:test:public:tables",
    connectionId: "pg",
    database: "test",
    schema: "public",
    includeSchemaInId: true,
    tables: [
      { name: "Orders", table_type: "PARTITIONED TABLE" },
      { name: "orders_2026", table_type: "TABLE", parent_schema: "PUBLIC", parent_name: "orders" },
    ],
  });
  const upperOrders = foldedNodes[0]!;
  const foldedChild = upperOrders.children![0]!.children![0]!;

  // Both directions detect conflicts with and without the tree snapshot.
  expect(findConflictingPendingSidebarTarget({ target: upperOrders }, [foldedChild], foldedNodes)?.label).toBe("orders_2026");
  expect(findConflictingPendingSidebarTarget({ target: foldedChild }, [upperOrders], foldedNodes)?.label).toBe("Orders");
  expect(findConflictingPendingSidebarTarget({ target: upperOrders }, [foldedChild])?.label).toBe("orders_2026");
  expect(findConflictingPendingSidebarTarget({ target: foldedChild }, [upperOrders])?.label).toBe("Orders");

  // Ambiguous folded names (both public.Orders and public.orders exist): exact match only.
  const ambiguousNodes = buildTableTreeNodes({
    nodeId: "pg:test:public:tables",
    connectionId: "pg",
    database: "test",
    schema: "public",
    includeSchemaInId: true,
    tables: [
      { name: "Orders", table_type: "PARTITIONED TABLE" },
      { name: "orders", table_type: "PARTITIONED TABLE" },
      { name: "Orders_2026", table_type: "TABLE", parent_schema: "public", parent_name: "Orders" },
      { name: "ambig_2026", table_type: "TABLE", parent_schema: "PUBLIC", parent_name: "orders" },
    ],
  });
  const ambigUpper = ambiguousNodes.find((node) => node.label === "Orders")!;
  const ambigLower = ambiguousNodes.find((node) => node.label === "orders")!;
  const exactChild = ambigUpper.children![0]!.children![0]!;
  const unresolvableChild = ambiguousNodes.find((node) => node.label === "ambig_2026")!;

  expect(findConflictingPendingSidebarTarget({ target: ambigUpper }, [exactChild], ambiguousNodes)?.label).toBe("Orders_2026");
  expect(findConflictingPendingSidebarTarget({ target: exactChild }, [ambigUpper], ambiguousNodes)?.label).toBe("Orders");
  expect(findConflictingPendingSidebarTarget({ target: ambigLower }, [exactChild], ambiguousNodes)).toBeNull();
  expect(findConflictingPendingSidebarTarget({ target: exactChild }, [ambigLower], ambiguousNodes)).toBeNull();
  expect(findConflictingPendingSidebarTarget({ target: ambigUpper }, [unresolvableChild], ambiguousNodes)).toBeNull();
  expect(findConflictingPendingSidebarTarget({ target: ambigLower }, [unresolvableChild], ambiguousNodes)).toBeNull();
});

it("preserves partition ancestry and descendants captured at dispatch after a sidebar reload drops intermediate nodes", async () => {
  const { requestNode, execute, query, store } = mountSidebar();
  const buildFullHierarchy = () =>
    buildTableTreeNodes({
      nodeId: "pg:test:lab:tables",
      connectionId: "pg",
      database: "test",
      schema: "lab",
      includeSchemaInId: true,
      tables: [
        { name: "orders", table_type: "PARTITIONED TABLE" },
        { name: "y2026", table_type: "PARTITIONED TABLE", parent_schema: "lab", parent_name: "orders" },
        { name: "january", table_type: "TABLE", parent_schema: "lab", parent_name: "y2026" },
        { name: "y2025", table_type: "TABLE", parent_schema: "lab", parent_name: "orders" },
      ],
    });
  const partitionTree = buildFullHierarchy();
  const orders = partitionTree.find((node) => node.label === "orders")!;
  const ordersGroup = orders.children![0]!;
  const y2026 = ordersGroup.children!.find((node) => node.label === "y2026")!;
  const y2025 = ordersGroup.children!.find((node) => node.label === "y2025")!;
  const january = y2026.children![0]!.children!.find((node) => node.label === "january")!;
  const coldSchema: TreeNode = { id: "pg:test:cold", type: "schema", connectionId: "pg", database: "test", schema: "cold", label: "cold", isExpanded: true, children: [] };
  const labSchema: TreeNode = { id: "pg:test:lab", type: "schema", connectionId: "pg", database: "test", schema: "lab", label: "lab", isExpanded: true, children: partitionTree };
  store.treeNodes = [
    {
      id: "pg",
      type: "connection",
      connectionId: "pg",
      label: "Test",
      isExpanded: true,
      children: [{ id: "pg:test", type: "database", connectionId: "pg", database: "test", label: "test", isExpanded: true, children: [labSchema, coldSchema] }],
    },
  ];

  // Dispatch TRUNCATE on grandchild january, then dismiss.
  await requestNode(january, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("january"));
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // Simulate reloading only the root orders (like replaceLoadedPartitionGroups dropping intermediate y2026).
  const reloadedRootOnly = buildTableTreeNodes({
    nodeId: "pg:test:lab:tables",
    connectionId: "pg",
    database: "test",
    schema: "lab",
    includeSchemaInId: true,
    tables: [
      { name: "orders", table_type: "PARTITIONED TABLE" },
      { name: "y2025", table_type: "TABLE", parent_schema: "lab", parent_name: "orders" },
    ],
  });
  const reloadedOrders = reloadedRootOnly.find((node) => node.label === "orders")!;
  orders.children = reloadedOrders.children;
  orders.hiddenChildren = reloadedOrders.hiddenChildren;

  // Parent orders is STILL blocked by pending grandchild january even though y2026 is gone from treeNodes.
  useToast().message.value = "";
  await requestNode(orders, "truncateTable");
  expect(dialog()).toBeNull();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "january" }));

  // Unrelated sibling y2025 remains operable.
  await requestNode(y2025, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("y2025"));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.truncateTableSuccess", { name: "january" })));

  // Reverse direction: restore hierarchy with a cross-schema grandchild in `cold`, dispatch root `orders`, then reload root dropping intermediate `y2026`.
  const restored = buildFullHierarchy();
  const restoredOrders = restored.find((node) => node.label === "orders")!;
  const coldGrandchild: TreeNode = { id: "pg:test:cold:tables:cold:cold_jan", type: "table", connectionId: "pg", database: "test", schema: "cold", label: "cold_jan", tableName: "cold_jan", partitionParentSchema: "lab", partitionParentName: "y2026" };
  coldSchema.children = [coldGrandchild];
  labSchema.children = restored;

  const rootQuery = Promise.withResolvers<QueryResult>();
  execute.mockReturnValueOnce(rootQuery.promise);
  await requestNode(restoredOrders, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("orders"));
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // Reload drops intermediate y2026 and coldSchema's children from treeNodes.
  restoredOrders.children = [];
  restoredOrders.hiddenChildren = [];
  coldSchema.children = [];

  useToast().message.value = "";
  await requestNode(coldGrandchild, "truncateTable");
  expect(dialog()).toBeNull();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "orders" }));

  useToast().message.value = "";
  await requestNode(coldSchema, "dropSchema");
  expect(dialog()).toBeNull();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "orders" }));

  rootQuery.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.truncateTableSuccess", { name: "orders" })));
});

it("reports unknown outcome instead of unconfirmed cancel when an in-flight cancel is acknowledged with DBX-JDBC-2003", async () => {
  const { open, execute, query, cancel } = mountSidebar();
  cancel.mockResolvedValue(true);

  await open("alpha", "dropTable");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

  button("dangerDialog.cancelRunning").click();
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));

  const detail = "Operation canceled while in flight";
  query.reject(
    new BackendErrorException({
      version: 1,
      code: "DBX-JDBC-2003",
      messageKey: "backendErrors.jdbc.operationCanceled",
      messageParams: { stage: "cancel" },
      source: "jdbc_agent",
      operationOutcome: "unknown",
      detail,
    }),
  );

  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "alpha" }));
  expect(useToast().message.value).not.toBe(t("contextMenu.tableOperationCancelled", { name: "alpha" }));
  expect(useToast().persistentMessages.value.map((entry) => entry.message)).not.toContain(t("contextMenu.tableOperationCancelUnconfirmed", { name: "alpha", message: detail }));
  expect([...pendingSidebarTableMutations.values()]).toEqual([expect.objectContaining({ phase: "reconcile", target: expect.objectContaining({ label: "alpha" }) })]);

  // Re-opening alpha still requires explicit reconciliation because the database outcome is unknown.
  await open("alpha", "dropTable");
  expect(document.querySelector('[data-testid="danger-dialog-timeout-reconcile"]')).not.toBeNull();
  expect(button("contextMenu.dropTable").disabled).toBe(true);
});

it("keeps tableOperationCancelUnconfirmed and reconciliation guard when in-flight cancelQuery returns false", async () => {
  const { open, execute, query, cancel } = mountSidebar();
  cancel.mockResolvedValue(false);
  await open("alpha", "emptyTable");
  button("contextMenu.emptyTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  button("dangerDialog.cancelRunning").click();
  await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.tableOperationCancelPending", { name: "alpha" })));

  const unconfirmedDetail = "Cancel request not acknowledged";
  query.reject(
    new BackendErrorException({
      version: 1,
      code: "DBX-JDBC-2003",
      messageKey: "backendErrors.jdbc.operationCanceled",
      messageParams: { stage: "execute" },
      source: "jdbc_agent",
      operationOutcome: "unknown",
      detail: unconfirmedDetail,
    }),
  );
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(useToast().persistentMessages.value.map((entry) => entry.message)).toContain(t("contextMenu.tableOperationCancelUnconfirmed", { name: "alpha", message: unconfirmedDetail }));
  expect([...pendingSidebarTableMutations.values()]).toEqual([expect.objectContaining({ phase: "reconcile", target: expect.objectContaining({ label: "alpha" }) })]);
});

it("reports tableOperationCancelled with no reconciliation guard when an acknowledged cancel proves the operation never started", async () => {
  const { open, execute, query, cancel } = mountSidebar();
  cancel.mockResolvedValue(true);
  await open("beta", "emptyTable");
  button("contextMenu.emptyTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  button("dangerDialog.cancelRunning").click();
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));

  query.reject(
    new BackendErrorException({
      version: 1,
      code: "DBX-JDBC-2003",
      messageKey: "backendErrors.jdbc.operationCanceled",
      messageParams: { stage: "connect" },
      source: "jdbc_agent",
      operationOutcome: "not_started",
      detail: "Cancelled before execution",
    }),
  );
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationCancelled", { name: "beta" }));
  expect(useToast().persistentMessages.value).toEqual([]);
  expect(pendingSidebarTableMutations.size).toBe(0);
});

it("preserves schema names when deduplicating same-named tables across schemas in the reconciliation checkbox", async () => {
  const { requestNode, execute, store } = mountSidebar();
  const labOrders: TreeNode = { id: "pg:test:lab:tables:lab:orders", type: "table", connectionId: "pg", database: "test", schema: "lab", label: "orders", tableName: "orders" };
  const archiveOrders: TreeNode = { id: "pg:test:archive:tables:archive:orders", type: "table", connectionId: "pg", database: "test", schema: "archive", label: "orders", tableName: "orders" };
  const labSchema: TreeNode = { id: "pg:test:lab", type: "schema", connectionId: "pg", database: "test", schema: "lab", label: "lab", isExpanded: true, children: [labOrders] };
  const archiveSchema: TreeNode = { id: "pg:test:archive", type: "schema", connectionId: "pg", database: "test", schema: "archive", label: "archive", isExpanded: true, children: [archiveOrders] };
  store.treeNodes = [
    {
      id: "pg",
      type: "connection",
      connectionId: "pg",
      label: "Test",
      isExpanded: true,
      children: [{ id: "pg:test", type: "database", connectionId: "pg", database: "test", label: "test", isExpanded: true, children: [labSchema, archiveSchema] }],
    },
  ];

  // Put both lab.orders and archive.orders into reconcile state via indeterminate outcomes.
  for (const node of [labOrders, archiveOrders]) {
    const deferred = Promise.withResolvers<QueryResult>();
    execute.mockReturnValueOnce(deferred.promise);
    await requestNode(node, "emptyTable");
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("orders"));
    button("contextMenu.emptyTable").click();
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
    deferred.reject(
      new BackendErrorException({
        version: 1,
        code: "DBX-JDBC-1002",
        messageKey: "backendErrors.jdbc.connectionInterrupted",
        messageParams: { stage: "execute" },
        source: "jdbc_agent",
        operationOutcome: "unknown",
        detail: "Connection dropped",
      }),
    );
    await vi.waitFor(() => expect(dialog()).toBeNull());
  }
  expect(pendingSidebarTableMutations.size).toBe(2);

  // Batch operation spanning both schemas must list both schema-qualified names without collapsing them.
  store.selectedTreeNodeIds = [labOrders.id, archiveOrders.id];
  await requestNode(archiveOrders, "truncateTable");
  await vi.waitFor(() => expect(dialog()).not.toBeNull());
  const reconcileNotice = document.querySelector<HTMLElement>('[data-testid="danger-dialog-timeout-reconcile"]');
  expect(reconcileNotice).not.toBeNull();
  expect(reconcileNotice!.textContent).toContain("lab.orders, archive.orders");
  expect(reconcileNotice!.textContent).toContain(t("contextMenu.tableOperationTimeoutReconcileLabel", { name: "lab.orders, archive.orders" }));
});

it("resolves unloaded partition parents against newly loaded unique case-insensitive parents after dispatch", async () => {
  const { requestNode, execute, query, store } = mountSidebar();
  const archiveChild = buildTableTreeNodes({
    nodeId: "pg:test:archive:tables",
    connectionId: "pg",
    database: "test",
    schema: "archive",
    includeSchemaInId: true,
    tables: [{ name: "y26", table_type: "TABLE", parent_schema: "PUBLIC", parent_name: "orders" }],
  })[0]!;
  const publicSchema: TreeNode = { id: "pg:test:public", type: "schema", connectionId: "pg", database: "test", schema: "public", label: "public", isExpanded: true, children: [] };
  const archiveSchema: TreeNode = { id: "pg:test:archive", type: "schema", connectionId: "pg", database: "test", schema: "archive", label: "archive", isExpanded: true, children: [archiveChild] };
  store.treeNodes = [
    {
      id: "pg",
      type: "connection",
      connectionId: "pg",
      label: "Test",
      isExpanded: true,
      children: [{ id: "pg:test", type: "database", connectionId: "pg", database: "test", label: "test", isExpanded: true, children: [publicSchema, archiveSchema] }],
    },
  ];

  // Dispatch and dismiss TRUNCATE archive.y26 before public.Orders has been loaded.
  await requestNode(archiveChild, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("y26"));
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // Load public.Orders into the sidebar tree after dispatch.
  const loadedParent = buildTableTreeNodes({
    nodeId: "pg:test:public:tables",
    connectionId: "pg",
    database: "test",
    schema: "public",
    includeSchemaInId: true,
    tables: [{ name: "Orders", table_type: "PARTITIONED TABLE" }],
  })[0]!;
  publicSchema.children = [loadedParent];

  // Both parent TRUNCATE and DROP SCHEMA public must now be blocked.
  useToast().message.value = "";
  await requestNode(loadedParent, "truncateTable");
  expect(dialog()).toBeNull();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "y26" }));

  useToast().message.value = "";
  await requestNode(publicSchema, "dropSchema");
  expect(dialog()).toBeNull();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "y26" }));

  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.truncateTableSuccess", { name: "y26" })));
});

it.each([
  { label: "fetch network failure", error: () => new TypeError("Failed to fetch") },
  { label: "ClickHouse HTTP send failure", error: () => new Error("error sending request for url (http://127.0.0.1:8123/)") },
  { label: "aborted HTTP request", error: () => new DOMException("The operation was aborted", "AbortError") },
])("retains a reconciliation guard when DROP fails with post-dispatch transport error: $label", async ({ error }) => {
  const { open, execute, query } = mountSidebar();
  await open("alpha", "dropTable");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

  query.reject(error());
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect([...pendingSidebarTableMutations.values()]).toEqual([expect.objectContaining({ phase: "reconcile", target: expect.objectContaining({ label: "alpha" }) })]);

  await open("alpha", "dropTable");
  expect(document.querySelector('[data-testid="danger-dialog-timeout-reconcile"]')).not.toBeNull();
  expect(button("contextMenu.dropTable").disabled).toBe(true);
});

function legacyQueryError(detail: string, overrides: Partial<BackendError> = {}) {
  return new BackendErrorException({
    version: 1,
    code: "DBX-LEGACY-0001",
    messageKey: "backendErrors.legacy",
    messageParams: {},
    source: "legacyBackend",
    origin: { subsystem: "backend", adapter: "legacy" },
    operationOutcome: "unknown",
    detail,
    ...overrides,
  });
}

it.each([
  { db: "duckdb", action: "dropTable", detail: "DuckDB worker process exited", adapterCode: "duckdb_worker_exited" },
  { db: "duckdb", action: "emptyTable", detail: "DuckDB worker process was killed", adapterCode: "duckdb_worker_killed" },
  { db: "duckdb", action: "emptyTable", detail: "DuckDB worker request failed", adapterCode: "duckdb_worker_exited" },
  { db: "duckdb", action: "dropTable", detail: "DuckDB worker request failed", adapterCode: "duckdb_worker_killed" },
  { db: "duckdb", action: "emptyTable", detail: "DuckDB worker process exited" },
  { db: "duckdb", action: "dropTable", detail: "DuckDB worker process was killed" },
  { db: "mysql", action: "dropTable", detail: "MySQL server has gone away" },
  { db: "mysql", action: "emptyTable", detail: "Lost connection to MySQL server during query" },
  { db: "mysql", action: "truncateTable", detail: "MySQL server has gone away" },
] as const)("requires reconciliation only for the dispatched $action after $detail", async (failure) => {
  const { open, store, execute, query } = mountSidebar();
  store.connections[0]!.db_type = failure.db;
  await open("alpha", failure.action);
  button(`contextMenu.${failure.action}`).click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  const metadata =
    "adapterCode" in failure
      ? {
          origin: { subsystem: "database", adapter: "native", driver: "duckdb" },
          diagnostics: { category: "backend", stage: "execute", adapterCode: failure.adapterCode },
        }
      : {};
  query.reject(legacyQueryError(failure.detail, metadata));
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect([...pendingSidebarTableMutations.values()]).toEqual([expect.objectContaining({ phase: "reconcile", target: expect.objectContaining({ label: "alpha" }) })]);

  await open("beta");
  expect(button("contextMenu.dropTable").disabled).toBe(false);
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await open("alpha");
  const checkbox = dialog()!.querySelector<HTMLInputElement>('[data-testid="danger-dialog-timeout-reconcile"] input[type="checkbox"]')!;
  expect(checkbox.checked).toBe(false);
  expect(button("contextMenu.dropTable").disabled).toBe(true);
  checkbox.click();
  await nextTick();
  expect(button("contextMenu.dropTable").disabled).toBe(false);
  expect(execute).toHaveBeenCalledTimes(1);
});

it.each([
  { detail: "MySQL server has gone away", operationOutcome: "not_started" },
  { detail: "Lost connection to MySQL server during query", diagnostics: { category: "sql", stage: "execute" } },
  { detail: "DuckDB worker request failed", diagnostics: { category: "backend", stage: "execute", adapterCode: "duckdb_worker_error" } },
  { detail: "Unexpected driver error" },
] as const)("allows a fresh DROP after a definite or unrelated legacy error ($detail)", async ({ detail, ...metadata }) => {
  const { open, query, execute } = mountSidebar();
  await open("alpha");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  query.reject(legacyQueryError(detail, metadata));
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(pendingSidebarTableMutations.size).toBe(0);
  await open("alpha");
  expect(button("contextMenu.dropTable").disabled).toBe(false);
});

it("does not guard a DROP if the native connection failed before dispatch", async () => {
  const { open, store, execute } = mountSidebar();
  vi.mocked(store.ensureConnected).mockRejectedValueOnce(legacyQueryError("MySQL server has gone away"));
  await open("alpha");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(execute).not.toHaveBeenCalled();
  expect(pendingSidebarTableMutations.size).toBe(0);
});

it("does not retain a guard for pre-dispatch HTTP connection refusal", async () => {
  const { open, execute, query } = mountSidebar();
  await open("alpha", "dropTable");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

  query.reject(new Error("error sending request for url (http://127.0.0.1:8123/): connection refused"));
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(pendingSidebarTableMutations.size).toBe(0);
});

it("prefers exact cross-schema parent metadata over locally inferred per-schema partition nesting", async () => {
  const { requestNode, execute, query, store } = mountSidebar();
  const lowerPublicTables = buildTableTreeNodes({
    nodeId: "pg:test:public:tables",
    connectionId: "pg",
    database: "test",
    schema: "public",
    includeSchemaInId: true,
    tables: [{ name: "orders", table_type: "PARTITIONED TABLE" }],
  });
  // Per-schema build on `"Public"` sees only `"Public".orders`, so it locally nests orders_part under `"Public".orders`
  // even though orders_part's metadata declares exact parent `public.orders`.
  const mixedPublicTables = buildTableTreeNodes({
    nodeId: "pg:test:Public:tables",
    connectionId: "pg",
    database: "test",
    schema: "Public",
    includeSchemaInId: true,
    tables: [
      { name: "orders", table_type: "PARTITIONED TABLE" },
      { name: "orders_part", table_type: "TABLE", parent_schema: "public", parent_name: "orders" },
    ],
  });
  const lowerOrders = lowerPublicTables[0]!;
  const upperOrders = mixedPublicTables[0]!;
  const ordersPart = upperOrders.children![0]!.children![0]!;
  const lowerSchema: TreeNode = { id: "pg:test:public", type: "schema", connectionId: "pg", database: "test", schema: "public", label: "public", isExpanded: true, children: lowerPublicTables };
  const upperSchema: TreeNode = { id: "pg:test:Public", type: "schema", connectionId: "pg", database: "test", schema: "Public", label: "Public", isExpanded: true, children: mixedPublicTables };
  store.treeNodes = [
    {
      id: "pg",
      type: "connection",
      connectionId: "pg",
      label: "Test",
      isExpanded: true,
      children: [{ id: "pg:test", type: "database", connectionId: "pg", database: "test", label: "test", isExpanded: true, children: [lowerSchema, upperSchema] }],
    },
  ];

  await requestNode(lowerOrders, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("orders"));
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // Both `"Public".orders_part` and `DROP SCHEMA "Public"` must be blocked by pending `public.orders`.
  useToast().message.value = "";
  await requestNode(ordersPart, "truncateTable");
  expect(dialog()).toBeNull();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "orders" }));

  useToast().message.value = "";
  await requestNode(upperSchema, "dropSchema");
  expect(dialog()).toBeNull();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "orders" }));

  // Unrelated `"Public".orders` remains operable.
  await requestNode(upperOrders, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("orders"));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  await vi.waitFor(() => expect(useToast().message.value).toBe(t("contextMenu.truncateTableSuccess", { name: "orders" })));
});

it("preserves pending edits when a background refresh SELECT is cancelled (failed or acknowledged settle)", async () => {
  const { open, execute, query, cancel, queryStore } = mountSidebar();
  const failedCancelTab = createDataTab("tab-cancel-fail", "alpha", { resultViewGeneration: "gen-fail" });
  const ackCancelTab = createDataTab("tab-cancel-ack", "alpha", { resultViewGeneration: "gen-ack" });
  const cleanCancelTab = createDataTab("tab-cancel-clean", "alpha", { resultViewGeneration: "gen-clean" });
  queryStore.tabs = [failedCancelTab, ackCancelTab, cleanCancelTab];

  const firstSelect = Promise.withResolvers<QueryResult[]>();
  const secondSelect = Promise.withResolvers<QueryResult[]>();
  const thirdSelect = Promise.withResolvers<QueryResult[]>();
  const executeMulti = vi.spyOn(api, "executeMulti").mockReturnValueOnce(firstSelect.promise).mockReturnValueOnce(secondSelect.promise).mockReturnValueOnce(thirdSelect.promise);
  vi.spyOn(api, "buildTableSelectSql").mockResolvedValue('SELECT "id" FROM "lab"."alpha" LIMIT 100');

  await open("alpha", "truncateTable");
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

  query.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 10 });
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await vi.waitFor(() => expect(executeMulti).toHaveBeenCalledTimes(1));

  // 1. Failed cancellation while user has pending grid edits preserves result and clears executing flags.
  failedCancelTab.pendingDataChangeCount = 1;
  cancel.mockRejectedValueOnce(new Error("cancel IPC failed"));
  await queryStore.cancelTabExecution(failedCancelTab.id);
  expect(failedCancelTab.isExecuting).toBe(false);
  expect(failedCancelTab.isCancelling).toBe(false);
  expect(failedCancelTab.result?.rows).toEqual([[1]]);
  expect(failedCancelTab.resultViewGeneration).toBe("gen-fail");
  expect(failedCancelTab.pendingDataChangeCount).toBe(1);

  // Release first SELECT so queue advances to second tab.
  firstSelect.resolve([{ columns: ["id"], rows: [], affected_rows: 0, execution_time_ms: 4 }]);
  await vi.waitFor(() => expect(executeMulti).toHaveBeenCalledTimes(2));

  // 2. Acknowledged cancellation hitting the 2s settle timer preserves Value Editor draft and clears executing flags.
  ackCancelTab.hasPendingDataEditorDraft = true;
  cancel.mockResolvedValueOnce(true);
  vi.useFakeTimers();
  try {
    await queryStore.cancelTabExecution(ackCancelTab.id);
    await vi.advanceTimersByTimeAsync(2_000);
  } finally {
    vi.useRealTimers();
  }
  expect(ackCancelTab.isExecuting).toBe(false);
  expect(ackCancelTab.isCancelling).toBe(false);
  expect(ackCancelTab.result?.rows).toEqual([[1]]);
  expect(ackCancelTab.resultViewGeneration).toBe("gen-ack");
  expect(ackCancelTab.hasPendingDataEditorDraft).toBe(true);

  // 3. Negative case: cancelling a clean tab's refresh still publishes the error result as usual.
  secondSelect.resolve([{ columns: ["id"], rows: [], affected_rows: 0, execution_time_ms: 4 }]);
  await vi.waitFor(() => expect(executeMulti).toHaveBeenCalledTimes(3));
  cancel.mockRejectedValueOnce(new Error("cancel IPC failed"));
  await queryStore.cancelTabExecution(cleanCancelTab.id);
  expect(cleanCancelTab.isExecuting).toBe(false);
  expect(cleanCancelTab.result?.execution_error).toBe(true);
  thirdSelect.resolve([{ columns: ["id"], rows: [], affected_rows: 0, execution_time_ms: 4 }]);
});

it("preserves the declared parent schema for DROP SCHEMA even when parent table names are ambiguous", () => {
  const archiveChild: TreeNode = {
    id: "pg:test:archive:tables:archive:child",
    type: "table",
    connectionId: "pg",
    database: "test",
    schema: "archive",
    label: "child",
    tableName: "child",
    partitionParentSchema: "public",
    partitionParentName: "ORDERS",
  };
  const publicSchema: TreeNode = { id: "pg:test:public", type: "schema", connectionId: "pg", database: "test", schema: "public", label: "public" };
  const otherSchema: TreeNode = { id: "pg:test:other", type: "schema", connectionId: "pg", database: "test", schema: "other", label: "other" };
  const loadedAmbiguousTables = buildTableTreeNodes({
    nodeId: "pg:test:public:tables",
    connectionId: "pg",
    database: "test",
    schema: "public",
    includeSchemaInId: true,
    tables: [
      { name: "Orders", table_type: "PARTITIONED TABLE" },
      { name: "orders", table_type: "PARTITIONED TABLE" },
    ],
  });
  const upperOrders = loadedAmbiguousTables.find((node) => node.label === "Orders")!;
  const lowerOrders = loadedAmbiguousTables.find((node) => node.label === "orders")!;

  for (const [isAmbiguousSnapshot, snapshot] of [
    [false, [archiveChild]],
    [true, [...loadedAmbiguousTables, archiveChild]],
  ] as const) {
    for (const phase of ["running", "reconcile"] as const) {
      const entries: Array<[string, { target: TreeNode; phase: typeof phase }]> = [["exec-1", { target: archiveChild, phase }]];
      expect(findConflictingPendingSidebarEntries({ target: publicSchema }, entries, snapshot)).toHaveLength(1);
      expect(findConflictingPendingSidebarEntries({ target: otherSchema }, entries, snapshot)).toHaveLength(0);
      if (isAmbiguousSnapshot) {
        // When both Orders and orders are loaded, ambiguous table names still must not falsely match individual tables.
        expect(findConflictingPendingSidebarEntries({ target: upperOrders }, entries, snapshot)).toHaveLength(0);
        expect(findConflictingPendingSidebarEntries({ target: lowerOrders }, entries, snapshot)).toHaveLength(0);
      }
    }
  }
});

it.each([
  { code: "DBX-JDBC-9001", messageKey: "backendErrors.jdbc.legacyFailure", detail: "Query execution was interrupted" },
  { code: "DBX-JDBC-9001", messageKey: "backendErrors.jdbc.legacyFailure", detail: "Query was cancelled" },
  { code: "DBX-LEGACY-0001", messageKey: "backendErrors.legacy", detail: "Query was cancelled" },
])("retains a reconciliation guard for legacy cancellation envelope $code ($detail)", async (errorSpec) => {
  const { open, execute, query, cancel } = mountSidebar();
  cancel.mockResolvedValue(true);
  await open("alpha", "dropTable");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  button("dangerDialog.cancelRunning").click();
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));

  query.reject(
    new BackendErrorException({
      version: 1,
      code: errorSpec.code,
      messageKey: errorSpec.messageKey,
      messageParams: {},
      source: "jdbc_agent",
      operationOutcome: "unknown",
      detail: errorSpec.detail,
    }),
  );
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect([...pendingSidebarTableMutations.values()]).toEqual([expect.objectContaining({ phase: "reconcile", target: expect.objectContaining({ label: "alpha" }) })]);
});

it("does not retain a reconciliation guard for non-cancel DBX-JDBC-9001 errors", async () => {
  const { open, execute, query } = mountSidebar();
  await open("alpha", "dropTable");
  button("contextMenu.dropTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

  query.reject(
    new BackendErrorException({
      version: 1,
      code: "DBX-JDBC-9001",
      messageKey: "backendErrors.jdbc.legacyFailure",
      messageParams: {},
      source: "jdbc_agent",
      operationOutcome: "unknown",
      detail: "permission denied for table alpha",
    }),
  );
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(pendingSidebarTableMutations.size).toBe(0);
});

it('quotes ambiguous dotted identifiers so "a.b".c and a."b.c" do not collapse in the reconciliation checkbox', async () => {
  const { requestNode, execute, store } = mountSidebar();
  const dottedSchemaTable: TreeNode = { id: "pg:test:a.b:tables:a.b:c", type: "table", connectionId: "pg", database: "test", schema: "a.b", label: "c", tableName: "c" };
  const dottedNameTable: TreeNode = { id: "pg:test:a:tables:a:b.c", type: "table", connectionId: "pg", database: "test", schema: "a", label: "b.c", tableName: "b.c" };
  const schemaAB: TreeNode = { id: "pg:test:a.b", type: "schema", connectionId: "pg", database: "test", schema: "a.b", label: "a.b", isExpanded: true, children: [dottedSchemaTable] };
  const schemaA: TreeNode = { id: "pg:test:a", type: "schema", connectionId: "pg", database: "test", schema: "a", label: "a", isExpanded: true, children: [dottedNameTable] };
  store.treeNodes = [
    {
      id: "pg",
      type: "connection",
      connectionId: "pg",
      label: "Test",
      isExpanded: true,
      children: [{ id: "pg:test", type: "database", connectionId: "pg", database: "test", label: "test", isExpanded: true, children: [schemaAB, schemaA] }],
    },
  ];

  for (const node of [dottedSchemaTable, dottedNameTable]) {
    const deferred = Promise.withResolvers<QueryResult>();
    execute.mockReturnValueOnce(deferred.promise);
    await requestNode(node, "emptyTable");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    button("contextMenu.emptyTable").click();
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
    deferred.reject(new TypeError("Failed to fetch"));
    await vi.waitFor(() => expect(dialog()).toBeNull());
  }

  store.selectedTreeNodeIds = [dottedSchemaTable.id, dottedNameTable.id];
  await requestNode(dottedNameTable, "truncateTable");
  await vi.waitFor(() => expect(dialog()).not.toBeNull());
  const reconcileNotice = document.querySelector<HTMLElement>('[data-testid="danger-dialog-timeout-reconcile"]');
  expect(reconcileNotice).not.toBeNull();
  expect(reconcileNotice!.textContent).toContain('"a.b".c, a."b.c"');
});

it("rechecks live running and reconcile conflicts on Confirm when a child partition loads while the dialog is open", async () => {
  const { requestNode, execute, query, store } = mountSidebar();
  const orders = buildTableTreeNodes({
    nodeId: "pg:test:public:tables",
    connectionId: "pg",
    database: "test",
    schema: "public",
    includeSchemaInId: true,
    tables: [{ name: "orders", table_type: "PARTITIONED TABLE" }],
  })[0]!;
  const publicSchema: TreeNode = { id: "pg:test:public", type: "schema", connectionId: "pg", database: "test", schema: "public", label: "public", isExpanded: true, children: [orders] };
  const archiveSchema: TreeNode = { id: "pg:test:archive", type: "schema", connectionId: "pg", database: "test", schema: "archive", label: "archive", isExpanded: true, children: [] };
  store.treeNodes = [
    {
      id: "pg",
      type: "connection",
      connectionId: "pg",
      label: "Test",
      isExpanded: true,
      children: [{ id: "pg:test", type: "database", connectionId: "pg", database: "test", label: "test", isExpanded: true, children: [publicSchema, archiveSchema] }],
    },
  ];

  // Start & dismiss TRUNCATE public.orders while archive schema has no loaded partitions yet.
  await requestNode(orders, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("orders"));
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // Open DROP SCHEMA archive before archive.y26 is loaded (no conflict known yet).
  await requestNode(archiveSchema, "dropSchema");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("archive"));

  // While the DROP SCHEMA dialog is open, archive.y26 loads and links archive to public.orders.
  archiveSchema.children = buildTableTreeNodes({
    nodeId: "pg:test:archive:tables",
    connectionId: "pg",
    database: "test",
    schema: "archive",
    includeSchemaInId: true,
    tables: [{ name: "y26", table_type: "TABLE", parent_schema: "public", parent_name: "orders" }],
  });

  // Clicking Confirm while public.orders is still running must block dispatch.
  useToast().message.value = "";
  button("contextMenu.dropSchema").click();
  await nextTick();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "orders" }));

  // When public.orders fails with an indeterminate timeout into reconcile phase, Confirm must
  // surface the unchecked reconciliation guard instead of dispatching DROP SCHEMA immediately.
  query.reject(new BackendErrorException({ version: 1, code: "DBX-JDBC-2002", messageKey: "backendErrors.jdbc.operationTimedOut", messageParams: { stage: "execute" }, source: "jdbc_agent", operationOutcome: "unknown", detail: "Still running" }));
  await vi.waitFor(() => expect([...pendingSidebarTableMutations.values()][0]?.phase).toBe("reconcile"));

  button("contextMenu.dropSchema").click();
  await nextTick();
  expect(execute).toHaveBeenCalledTimes(1);
  const reconcileBox = document.querySelector<HTMLInputElement>('[data-testid="danger-dialog-timeout-reconcile"] input[type="checkbox"]');
  expect(reconcileBox).not.toBeNull();
  expect(reconcileBox!.checked).toBe(false);
  expect(button("contextMenu.dropSchema").disabled).toBe(true);

  // Explicitly acknowledging the newly discovered conflict allows Confirm to proceed.
  reconcileBox!.click();
  await nextTick();
  expect(button("contextMenu.dropSchema").disabled).toBe(false);
  execute.mockResolvedValueOnce({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 5 });
  button("contextMenu.dropSchema").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(pendingSidebarTableMutations.size).toBe(0);
});

it.each(["dropTable", "truncateTable", "emptyTable"] as const)("a blocked %s request cannot replace SQL in the accepted dialog", async (action) => {
  const { open, request, execute } = mountSidebar();
  await open("alpha", action);
  button(`contextMenu.${action}`).click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  await open("beta", action);
  await request("alpha", action);
  await nextTick();
  expect(useToast().message.value).toBe(t("contextMenu.tableOperationOutcomeUnknown", { name: "alpha" }));
  expect(dialog()?.textContent).toContain("beta");
  const preview = dialog()?.querySelector('[data-testid="danger-code-preview"]')?.textContent;
  button(`contextMenu.${action}`).click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  expect(execute.mock.calls[1][2]).toContain('"beta"');
  expect(preview).toContain('"beta"');
});

it("keeps the accepted batch targets when a later batch conflicts with a dismissed table", async () => {
  const { open, requestNode, execute, store } = mountSidebar();
  const [alpha, beta, gamma] = ["alpha", "beta", "gamma"].map((label): TreeNode => ({ id: label, type: "table", connectionId: "pg", database: "test", schema: "lab", label, tableName: label }));
  store.treeNodes = [{ id: "pg", type: "connection", connectionId: "pg", label: "Test", isExpanded: true, children: [alpha, beta, gamma] }];
  await open("alpha", "truncateTable");
  button("contextMenu.truncateTable").click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  close();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  store.selectedTreeNodeIds = [beta.id, gamma.id];
  await requestNode(beta, "truncateTable");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('"gamma"'));
  store.selectedTreeNodeIds = [alpha.id, beta.id];
  await requestNode(beta, "truncateTable");
  expect(dialog()?.textContent).not.toContain('"alpha"');
  execute.mockResolvedValue({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 5 });
  const confirm = [...dialog()!.querySelectorAll("button")].find((el) => el.textContent?.trim() === t("contextMenu.batchTruncate", { count: 2 }))!;
  confirm.click();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(3));
  expect(execute.mock.calls.slice(1).map((call) => call[2])).toEqual(['TRUNCATE TABLE "lab"."beta";', 'TRUNCATE TABLE "lab"."gamma";']);
});
