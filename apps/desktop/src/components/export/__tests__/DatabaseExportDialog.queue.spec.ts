// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DatabaseExportDialog from "../DatabaseExportDialog.vue";
import { useExportTracker } from "@/composables/useExportTracker";
import { DATABASE_EXPORT_OPTIONS_STORAGE_KEY } from "@/lib/export/databaseExportOptions";
import type { ConnectionConfig } from "@/types/database";
import type { DatabaseExportRequest, ExportProgress } from "@/lib/backend/api";

const mocks = vi.hoisted(() => ({ export: vi.fn(), plan: vi.fn(), begin: vi.fn(), rollback: vi.fn(), cancel: vi.fn(), toast: vi.fn(), listSchemas: vi.fn(), listObjects: vi.fn(), settings: { defaultExportMode: "immediate", exportBatchSize: 1000 } }));
vi.mock("@/lib/backend/api", () => ({
  listDatabases: vi.fn(async () => [{ name: "app" }, { name: "other" }]),
  listSchemas: mocks.listSchemas,
  listObjects: mocks.listObjects,
  listTables: vi.fn(async () => [
    { name: "orders", table_type: "TABLE" },
    { name: "audit", table_type: "TABLE" },
  ]),
  exportDatabaseSql: mocks.export,
  planDatabaseObjectExport: mocks.plan,
  beginDatabaseBackupSnapshot: mocks.begin,
  rollbackManualTransaction: mocks.rollback,
  cancelDatabaseExport: mocks.cancel,
  recordDatabaseExportDestination: vi.fn(async () => undefined),
}));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ connections: [connection], sidebarLayout: { order: [], groups: [] }, connectionGroupPaths: new Map(), getConfig: () => connection, ensureConnected: vi.fn(async () => undefined) }) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: mocks.settings }) }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/export/exportPath", () => ({ promptExportSavePath: vi.fn(async () => "C:/exports/original.sql"), autoRevealExportedPathIfConfigured: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => "C:/exports") }));
vi.mock("@tauri-apps/api/path", () => ({ dirname: vi.fn(async () => "C:/exports") }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string, params?: { error?: string }) => (key === "databaseExport.exportError" && params?.error ? `${key} ${params.error}` : key) }) }));
vi.mock("@/i18n", () => ({ default: { install() {}, global: { t: (key: string) => key } } }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/components/icons/DatabaseIcon.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/connection/ConnectionGroupBadge.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/ui/dialog", () => {
  const component = defineComponent({
    setup:
      (_, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  return { Dialog: component, DialogHeader: component, DialogTitle: component, DialogFooter: component, DialogContent: component };
});
vi.mock("@/components/ui/select", () => {
  const component = defineComponent({
    setup:
      (_, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  return { Select: component, SelectContent: component, SelectItem: component, SelectTrigger: component, SelectValue: component };
});

const connection = { id: "database-export-queue", name: "MySQL", db_type: "mysql", database: "app", transport_layers: [] } as unknown as ConnectionConfig;
const operations: Array<{ request: DatabaseExportRequest; progress: (value: ExportProgress) => void; resolve: () => void; reject: (error: Error) => void }> = [];
const mounted: Array<{ app: App; host: HTMLElement }> = [];
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  operations.length = 0;
  mocks.settings.defaultExportMode = "immediate";
  connection.db_type = "mysql";
  mocks.listSchemas.mockResolvedValue(["public"]);
  mocks.listObjects.mockResolvedValue([]);
  mocks.begin.mockReset().mockImplementation(async (_id, database) => ({ sessionId: `snapshot-${database}` }));
  mocks.rollback.mockReset().mockResolvedValue(undefined);
  mocks.cancel.mockResolvedValue(undefined);
  mocks.export.mockImplementation((request, progress) => new Promise<void>((resolve, reject) => operations.push({ request, progress, resolve, reject })));
});
afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
  const tracker = useExportTracker();
  for (const task of tracker.tasks.value) tracker.removeTask(task.exportId);
});
async function mountDialog(allDatabases = false, prefill: Record<string, unknown> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const open = ref(true);
  const app = createApp({
    setup: () => () =>
      h(DatabaseExportDialog, {
        open: open.value,
        "onUpdate:open": (value: boolean) => {
          open.value = value;
        },
        prefillConnectionId: connection.id,
        ...(allDatabases ? { prefillAllDatabases: true } : { prefillDatabase: "app", prefillSchema: "app", prefillTable: "orders" }),
        ...prefill,
      }),
  });
  mounted.push({ app, host });
  app.mount(host);
  const key = allDatabases ? "databaseExport.exportAllDatabases" : "databaseExport.export";
  await vi.waitFor(() => {
    const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === key);
    expect(button).toBeDefined();
    expect(button!.disabled).toBe(false);
  });
  return {
    host,
    open,
    start: async () => {
      const radio = host.querySelector<HTMLInputElement>('input[value="queued"]')!;
      radio.checked = true;
      radio.dispatchEvent(new Event("change", { bubbles: true }));
      await nextTick();
      // Re-query the button on every start: reopening the dialog re-renders the
      // options view, so the button element captured at mount is stale.
      const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === key);
      expect(button).toBeDefined();
      button!.click();
      await vi.waitFor(() => expect(useExportTracker().tasks.value.some((task) => task.kind === "database-export")).toBe(true));
    },
  };
}
async function enableRowLimit(host: HTMLElement) {
  const checkbox = await vi.waitFor(() => {
    const advanced = host.querySelector<HTMLDetailsElement>("[data-export-advanced]");
    expect(advanced).not.toBeNull();
    advanced!.open = true;
    const label = [...advanced!.querySelectorAll("label")].find((label) => label.textContent?.trim() === "databaseExport.limitRowsPerTable");
    const input = label?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(input).toBeInstanceOf(HTMLInputElement);
    return input!;
  });
  checkbox.click();
  await nextTick();
}
function exportInput(host: HTMLElement, labelText: string, type = "checkbox") {
  const label = [...host.querySelectorAll("label")].find((item) => item.textContent?.trim() === labelText);
  const input = label?.querySelector<HTMLInputElement>(`input[type="${type}"]`);
  expect(input).toBeInstanceOf(HTMLInputElement);
  return input!;
}
function option(host: HTMLElement, name: string) {
  return exportInput(host, `databaseExport.${name}`);
}
function terminal(index: number, status: "Done" | "Cancelled" = "Done", resolve = true, error: string | null = null) {
  const operation = operations[index]!;
  operation.progress({ exportId: operation.request.exportId, currentObject: "orders", objectIndex: 1, totalObjects: 1, rowsExported: 7, totalRows: 7, status, error });
  if (resolve) operation.resolve();
}
it("uses the object-file preview and export on an existing MySQL connection", async () => {
  const object = { objectType: "TABLE", name: "orders" };
  const path = "app/TABLE/orders-schema.sql";
  mocks.plan.mockResolvedValue([{ path, role: "definition", objects: [object] }]);
  const dialog = await mountDialog();
  const outputModes = dialog.host.querySelectorAll<HTMLInputElement>('input[name="database-export-output"]');
  outputModes[1]!.click();
  const omitSchema = [...dialog.host.querySelectorAll<HTMLLabelElement>("label")].find((label) => label.textContent?.trim() === "databaseExport.omitSourceSchema")?.querySelector("input");
  expect(omitSchema?.checked).toBe(false);
  omitSchema!.click();
  await vi.waitFor(() => expect(dialog.host.textContent).toContain(path));
  const objectOutput = { destination: "directory", mergePackageBody: false };
  const sqlOptions = { omitSourceSchema: true, includeStorage: false, includeGrants: false };
  expect(mocks.plan).toHaveBeenCalledWith(expect.objectContaining({ database: "app", selectedObjects: [object], objectOutput, sqlOptions }));
  await dialog.start();
  await vi.waitFor(() => expect(operations[0]?.request.objectOutput).toEqual(objectOutput));
  expect(operations[0]?.request.sqlOptions).toEqual(sqlOptions);
  terminal(0);
});

it.each(["oracle", "oceanbase-oracle"] as const)("resets %s SQL options and preserves the saved generic DROP preference", async (dbType) => {
  localStorage.setItem(DATABASE_EXPORT_OPTIONS_STORAGE_KEY, JSON.stringify({ dropTableIfExists: true, omitSourceSchema: true, includeStorage: true, includeGrants: true }));
  connection.db_type = dbType;
  mocks.listSchemas.mockResolvedValue(["APP"]);
  mocks.plan.mockResolvedValue([]);
  const dialog = await mountDialog(false, { prefillSchema: "APP" });
  const options = ["dropTableIfExists", "omitSourceSchema", "includeStorage", "includeGrants"];
  for (const name of options) {
    expect(option(dialog.host, name).checked).toBe(false);
    option(dialog.host, name).click();
  }
  dialog.host.querySelectorAll<HTMLInputElement>('input[name="database-export-output"]')[1]!.click();
  await vi.waitFor(() =>
    expect(mocks.plan).toHaveBeenCalledWith(
      expect.objectContaining({
        dropTableIfExists: true,
        sqlOptions: { omitSourceSchema: true, includeStorage: true, includeGrants: true },
      }),
    ),
  );
  dialog.open.value = false;
  await nextTick();
  dialog.open.value = true;
  await vi.waitFor(() => {
    for (const name of options) expect(option(dialog.host, name).checked).toBe(false);
  });

  connection.db_type = "mysql";
  const generic = await mountDialog();
  expect(option(generic.host, "dropTableIfExists").checked).toBe(true);
  expect(option(generic.host, "omitSourceSchema").checked).toBe(true);
});

it("uses labelled checkboxes for database selection and SQL options", async () => {
  const dialog = await mountDialog(true);
  const otherDatabase = exportInput(dialog.host, "other");
  expect(otherDatabase.checked).toBe(true);
  otherDatabase.click();
  await nextTick();
  expect(otherDatabase.checked).toBe(false);

  dialog.host.querySelector<HTMLDetailsElement>("[data-export-advanced]")!.open = true;
  const options = ["includeCreateDatabase", "omitAutoIncrement", "omitDatabaseQualifier", "preserveOriginalLanguage"] as const;
  for (const name of options) {
    const checkbox = option(dialog.host, name);
    expect(checkbox.checked).toBe(false);
    expect(checkbox.closest("label")?.htmlFor).toBe(checkbox.id);
    checkbox.click();
    await nextTick();
    expect(checkbox.checked).toBe(true);
  }

  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));
  expect(operations[0]!.request).toMatchObject({ database: "app", includeCreateDatabase: true, omitAutoIncrement: true, omitDatabaseQualifier: true, preserveOriginalLanguage: true });
  terminal(0);
  await vi.waitFor(() => expect(useExportTracker().tasks.value[0]!.status).toBe("Done"));
  expect(operations).toHaveLength(1);
});

it.each([false, true])("restores the previous routine choice (%s) on switching from data-only to structure and data", async (includeObjects) => {
  localStorage.setItem(DATABASE_EXPORT_OPTIONS_STORAGE_KEY, JSON.stringify({ includeStructure: true, includeData: true, includeObjects }));
  const dialog = await mountDialog(false, { prefillTable: undefined });
  expect(option(dialog.host, "includeObjects").checked).toBe(includeObjects);
  exportInput(dialog.host, "databaseExport.contentModes.data", "radio").click();
  await nextTick();
  expect(option(dialog.host, "includeObjects").checked).toBe(false);
  exportInput(dialog.host, "databaseExport.contentModes.both", "radio").click();
  await nextTick();
  expect(option(dialog.host, "includeObjects").checked).toBe(includeObjects);

  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));
  expect(operations[0]!.request).toMatchObject({ includeStructure: true, includeData: true, includeObjects });
  terminal(0);
});

it("keeps a selected disabled SQL insert option and exports a mixed whole-schema selection", async () => {
  localStorage.setItem(DATABASE_EXPORT_OPTIONS_STORAGE_KEY, JSON.stringify({ includeStructure: true, includeData: false, includeObjects: false, insertDialect: "standard" }));
  const dialog = await mountDialog(false, { prefillTable: undefined });
  dialog.host.querySelector<HTMLDetailsElement>("[data-export-advanced]")!.open = true;
  const insert = option(dialog.host, "standardSqlInsert");
  expect(insert.checked).toBe(true);
  expect(insert.disabled).toBe(true);
  insert.click();
  expect(insert.checked).toBe(true);

  option(dialog.host, "includeData").click();
  option(dialog.host, "includeStructure").click();
  option(dialog.host, "includeObjects").click();
  await nextTick();
  expect(insert.disabled).toBe(false);
  expect(insert.checked).toBe(true);
  expect(dialog.host.querySelector('input[name="database-export-content"]:checked')).toBeNull();

  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));
  expect(operations[0]!.request).toMatchObject({ includeStructure: false, includeData: true, includeObjects: true, insertDialect: "standard" });
  expect(operations[0]!.request.selectedTables).toBeUndefined();
  terminal(0);
});

it("reloads the global default on reopen without persisting a one-off override", async () => {
  mocks.settings.defaultExportMode = "queued";
  const dialog = await mountDialog();
  expect(dialog.host.querySelector<HTMLInputElement>('input[value="queued"]')!.checked).toBe(true);
  dialog.host.querySelector<HTMLInputElement>('input[value="immediate"]')!.click();
  await nextTick();
  expect(mocks.settings.defaultExportMode).toBe("queued");
  dialog.open.value = false;
  await nextTick();
  dialog.open.value = true;
  await nextTick();
  await vi.waitFor(() => expect(dialog.host.querySelector<HTMLInputElement>('input[value="queued"]')!.checked).toBe(true));
});
it("does not begin a snapshot or database export while queued and cancels waiting without RPCs", async () => {
  const tracker = useExportTracker();
  let release!: () => void;
  tracker.submitExportTask(
    tracker.addTask("blocker", "csv", "first.csv"),
    "immediate",
    () =>
      new Promise((resolve) => {
        release = () => resolve("settled");
      }),
  );
  const dialog = await mountDialog();
  await dialog.start();
  expect(dialog.host.textContent).toContain("exportProgress.queued");
  expect(mocks.begin).not.toHaveBeenCalled();
  expect(mocks.export).not.toHaveBeenCalled();
  await tracker.cancelTask(tracker.tasks.value[1]!.exportId);
  release();
  await nextTick();
  expect(mocks.cancel).not.toHaveBeenCalled();
  expect(mocks.begin).not.toHaveBeenCalled();
});
it("keeps a single database lease through native completion and snapshot rollback", async () => {
  const tracker = useExportTracker();
  const dialog = await mountDialog();
  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));
  let rollback!: () => void;
  mocks.rollback.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        rollback = resolve;
      }),
  );
  const next = vi.fn().mockResolvedValue("settled");
  tracker.submitExportTask(tracker.addTask("next", "csv", "next.csv"), "queued", next);
  terminal(0, "Done", false);
  expect(next).not.toHaveBeenCalled();
  expect(mocks.rollback).not.toHaveBeenCalled();
  operations[0]!.resolve();
  await vi.waitFor(() => expect(mocks.rollback).toHaveBeenCalledOnce());
  expect(tracker.tasks.value[0]!.status).toBe("Running");
  expect(next).not.toHaveBeenCalled();
  rollback();
  await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
  expect(tracker.tasks.value[0]!.status).toBe("Done");
  expect(operations[0]!.request).toMatchObject({ database: "app", selectedObjects: [{ objectType: "TABLE", name: "orders" }], snapshotSessionId: "snapshot-app", filePath: "C:/exports/original.sql" });
});
it("omits rowLimitPerTable when the limit is off and captures the cap at submit time (#14750)", async () => {
  const dialog = await mountDialog();
  // Limit off by default: the request carries no row cap at all.
  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));
  expect(operations[0]!.request.rowLimitPerTable).toBeUndefined();
  terminal(0);
  await vi.waitFor(() => expect(useExportTracker().tasks.value[0]!.status).toBe("Done"));

  // Reopen the dialog for a second run with the cap enabled.
  dialog.open.value = false;
  await nextTick();
  dialog.open.value = true;
  await enableRowLimit(dialog.host);
  const input = await vi.waitFor(() => {
    const input = dialog.host.querySelector<HTMLInputElement>('input[aria-label="databaseExport.rowsPerTableLimit"]');
    expect(input).toBeDefined();
    return input!;
  });
  input.value = "123";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();

  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(2));
  expect(operations[1]!.request.rowLimitPerTable).toBe(123);

  // The request snapshot was taken at submit time: editing the input afterwards
  // cannot rewrite what the running export already captured.
  input.value = "999";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(operations[1]!.request.rowLimitPerTable).toBe(123);
  terminal(1);
});
it("carries the row-limit sort column and direction only when the limit is on (review on #14799)", async () => {
  const dialog = await mountDialog();
  // Limit off: no sort column may leak into the request either.
  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));
  expect(operations[0]!.request.rowLimitSortColumn).toBeUndefined();
  expect(operations[0]!.request.rowLimitSortDescending).toBeUndefined();
  terminal(0);
  await vi.waitFor(() => expect(useExportTracker().tasks.value[0]!.status).toBe("Done"));

  dialog.open.value = false;
  await nextTick();
  dialog.open.value = true;
  await enableRowLimit(dialog.host);
  const capInput = await vi.waitFor(() => {
    const input = dialog.host.querySelector<HTMLInputElement>('input[aria-label="databaseExport.rowsPerTableLimit"]');
    expect(input).toBeDefined();
    return input!;
  });
  capInput.value = "10";
  capInput.dispatchEvent(new Event("input", { bubbles: true }));
  const sortInput = await vi.waitFor(() => {
    const input = dialog.host.querySelector<HTMLInputElement>("#database-export-row-limit-sort-column");
    expect(input).toBeDefined();
    return input!;
  });
  sortInput.value = "created_at";
  sortInput.dispatchEvent(new Event("input", { bubbles: true }));
  // Default direction is "earliest first": ASC without touching a radio.
  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(2));
  expect(operations[1]!.request.rowLimitPerTable).toBe(10);
  expect(operations[1]!.request.rowLimitSortColumn).toBe("created_at");
  expect(operations[1]!.request.rowLimitSortDescending).toBe(false);
  // Complete run 2 so the tracker lease frees up for the third run below.
  terminal(1);
  await vi.waitFor(() => expect(useExportTracker().tasks.value[1]!.status).toBe("Done"));

  // Flip to "latest first" for a third run: DESC reaches the request untouched.
  dialog.open.value = false;
  await nextTick();
  dialog.open.value = true;
  // Reopen reloads table metadata; the export button stays disabled until it settles.
  await vi.waitFor(() => {
    const exportButton = [...dialog.host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "databaseExport.export")!;
    expect(exportButton.disabled).toBe(false);
  });
  const radios = dialog.host.querySelectorAll<HTMLInputElement>('input[name="row-limit-sort-direction"]');
  expect(radios).toHaveLength(2);
  radios[1]!.click();
  await nextTick();
  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(3));
  expect(operations[2]!.request.rowLimitSortColumn).toBe("created_at");
  expect(operations[2]!.request.rowLimitSortDescending).toBe(true);
  terminal(2);
});
it("holds the whole multi-database operation across child completion and each rollback", async () => {
  const tracker = useExportTracker();
  const dialog = await mountDialog(true);
  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));
  const next = vi.fn().mockResolvedValue("settled");
  tracker.submitExportTask(tracker.addTask("next", "csv", "next.csv"), "queued", next);
  terminal(0);
  await vi.waitFor(() => expect(operations).toHaveLength(2));
  expect(next).not.toHaveBeenCalled();
  expect(mocks.rollback).toHaveBeenCalledWith("snapshot-app");
  expect(operations.map((operation) => operation.request.filePath)).toEqual(["C:/exports/app.sql", "C:/exports/other.sql"]);
  terminal(1);
  await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
  expect(mocks.rollback).toHaveBeenCalledWith("snapshot-other");
});
it.each([false, true])("waits through cancellation and rollback without starting another database (batch: %s)", async (batch) => {
  const tracker = useExportTracker();
  const dialog = await mountDialog(batch);
  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));
  const next = vi.fn().mockResolvedValue("settled");
  tracker.submitExportTask(tracker.addTask("next", "csv", "next.csv"), "queued", next);
  await tracker.cancelTask(tracker.tasks.value[0]!.exportId);
  expect(mocks.cancel).toHaveBeenCalledWith(operations[0]!.request.exportId);
  expect(next).not.toHaveBeenCalled();
  terminal(0, "Cancelled");
  await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
  expect(operations).toHaveLength(1);
  expect(tracker.tasks.value[0]!.status).toBe("Cancelled");
  expect(tracker.tasks.value[0]!.errorMessage).toBeNull();
  expect(dialog.host.textContent).toContain("databaseExport.exportCancelled");
  expect(mocks.rollback).toHaveBeenCalledOnce();
});
it("reports how many object files were published when a native directory export is cancelled", async () => {
  const dialog = await mountDialog();
  dialog.host.querySelectorAll<HTMLInputElement>('input[name="database-export-output"]')[1]!.click();
  await nextTick();
  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));
  expect(operations[0]!.request.objectOutput?.destination).toBe("directory");

  const detail = "Export cancelled after publishing 2 files";
  terminal(0, "Cancelled", true, detail);
  await vi.waitFor(() => expect(useExportTracker().tasks.value[0]).toMatchObject({ status: "Cancelled", errorMessage: detail }));
  expect(dialog.host.textContent).toContain(detail);
});
it.each([
  ["Done", null],
  ["Cancelled", null],
  ["Cancelled", "Export cancelled after publishing 2 files"],
] as const)("keeps the queue blocked and retains %s details when rollback is unknown (%s)", async (status, detail) => {
  const tracker = useExportTracker();
  const dialog = await mountDialog();
  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));
  mocks.rollback.mockRejectedValueOnce(new Error("rollback reply lost"));
  const next = vi.fn().mockResolvedValue("settled");
  tracker.submitExportTask(tracker.addTask("next", "csv", "next.csv"), "queued", next);
  terminal(0, status, true, detail);
  await vi.waitFor(() => expect(tracker.tasks.value[0]!.status).toBe("Unknown"));
  expect(next).not.toHaveBeenCalled();
  expect(tracker.tasks.value[0]!.errorMessage).toBe(detail ? `${detail}\nrollback reply lost` : "rollback reply lost");
  if (detail) expect(dialog.host.textContent).toContain(detail);
  expect(dialog.host.textContent).toContain("rollback reply lost");
});

it.each([false, true])("recovers the UI lease without rolling back a still-running snapshot (batch: %s)", async (batch) => {
  const tracker = useExportTracker();
  const dialog = await mountDialog(batch);
  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));
  const root = tracker.tasks.value[0]!;
  const next = vi.fn().mockResolvedValue("settled");
  tracker.submitExportTask(tracker.addTask("next", "csv", "different-output.csv"), "queued", next);
  vi.useFakeTimers();
  try {
    await tracker.cancelTask(root.exportId);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(root.canRecoverCancellation).toBe(true);
    expect(mocks.rollback).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    tracker.recoverCancelledTask(root.exportId);
    expect(next).toHaveBeenCalledOnce();
    expect(mocks.rollback).not.toHaveBeenCalled();
    expect(operations).toHaveLength(1);
    mocks.toast.mockClear();
    terminal(0, "Done");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.rollback).toHaveBeenCalledOnce();
    expect(operations).toHaveLength(1);
    expect(next).toHaveBeenCalledOnce();
    expect(tracker.tasks.value).not.toContain(root);
    expect(mocks.toast).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
it("sends an object browser selection as typed objects instead of table names (#13940)", async () => {
  const objects = [
    { objectType: "TABLE", name: "orders" },
    { objectType: "FUNCTION", name: "orders", signature: "integer" },
  ];
  const dialog = await mountDialog(false, { prefillObjects: objects });
  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));

  expect(operations[0]!.request).toMatchObject({ selectedObjects: objects, exactObjectSelection: true, includeObjects: true });
  expect(operations[0]!.request.selectedTables).toBeUndefined();
  terminal(0);
});
it.each([{ prefillTable: "orders" }, { prefillTable: undefined, prefillTables: ["orders"] }])("selects only the relation for a table-name prefill (%o)", async (prefill) => {
  connection.db_type = "postgres";
  localStorage.setItem(DATABASE_EXPORT_OPTIONS_STORAGE_KEY, JSON.stringify({ includeObjects: false }));
  mocks.listObjects.mockResolvedValue([
    { object_type: "FUNCTION", name: "orders", signature: "integer" },
    { object_type: "FUNCTION", name: "orders", signature: "text" },
  ]);
  const dialog = await mountDialog(false, { prefillSchema: "public", ...prefill });
  expect(option(dialog.host, "includeObjects").checked).toBe(false);
  await dialog.start();
  await vi.waitFor(() => expect(operations).toHaveLength(1));
  expect(operations[0]!.request).toMatchObject({ selectedObjects: [{ objectType: "TABLE", name: "orders" }], exactObjectSelection: true, includeObjects: false });
  terminal(0);
});
it("disables export once an object browser selection is cleared instead of exporting the whole schema (#13940)", async () => {
  const dialog = await mountDialog(false, { prefillObjects: [{ objectType: "TABLE", name: "orders" }] });
  const button = (key: string) => [...dialog.host.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent?.trim() === key)!;
  expect(button("databaseExport.export").disabled).toBe(false);

  button("databaseExport.clearTables").click();
  await nextTick();

  expect(button("databaseExport.export").disabled).toBe(true);
});
it("disables export of picked routines once objects are no longer included (#13940)", async () => {
  const dialog = await mountDialog(false, { prefillObjects: [{ objectType: "PROCEDURE", name: "PRC_CLEAR_ORDERS" }] });
  const button = (key: string) => [...dialog.host.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent?.trim() === key)!;
  expect(button("databaseExport.export").disabled).toBe(false);

  // The procedure is the whole selection, so without objects the export would be empty.
  const data = [...dialog.host.querySelectorAll<HTMLLabelElement>("label")].find((label) => label.textContent?.trim() === "databaseExport.contentModes.data")!;
  data.querySelector("input")!.click();
  await nextTick();

  expect(button("databaseExport.export").disabled).toBe(true);
});
