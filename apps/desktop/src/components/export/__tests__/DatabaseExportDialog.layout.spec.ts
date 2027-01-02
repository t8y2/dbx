// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DatabaseExportDialog from "../DatabaseExportDialog.vue";
import { promptExportSavePath } from "@/lib/export/exportPath";
import type { DatabaseExportSelectedObject } from "@/lib/backend/api";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({
  desktop: true,
  exportDatabaseSql: vi.fn(),
  listDatabases: vi.fn(),
  listSchemas: vi.fn(),
  listTables: vi.fn(),
  connections: [] as ConnectionConfig[],
}));

vi.mock("@/lib/backend/api", () => ({
  listDatabases: mocks.listDatabases,
  listSchemas: mocks.listSchemas,
  listTables: mocks.listTables,
  exportDatabaseSql: mocks.exportDatabaseSql,
  beginDatabaseBackupSnapshot: vi.fn(),
  rollbackManualTransaction: vi.fn(),
  cancelDatabaseExport: vi.fn(),
  recordDatabaseExportDestination: vi.fn(),
}));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    connections: mocks.connections,
    getConfig: (id: string) => mocks.connections.find((c) => c.id === id),
    ensureConnected: vi.fn(async () => undefined),
  }),
}));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({ editorSettings: { defaultExportMode: "immediate" } }),
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => mocks.desktop }));
vi.mock("@/lib/export/exportPath", () => ({
  promptExportSavePath: vi.fn(async () => undefined),
  revealExportedPath: vi.fn(async () => undefined),
  autoRevealExportedPathIfConfigured: vi.fn(),
}));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/i18n", () => ({ default: { install() {}, global: { t: (key: string) => key } } }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/icons/DatabaseIcon.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/connection/ConnectionGroupBadge.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/ui/dialog", () => {
  const passthrough = (slotName: string) =>
    defineComponent({
      inheritAttrs: false,
      setup(_, { attrs, slots }) {
        return () => h("div", { "data-slot": slotName, ...attrs }, slots.default?.());
      },
    });
  return {
    Dialog: passthrough("dialog"),
    DialogHeader: passthrough("dialog-header"),
    DialogTitle: passthrough("dialog-title"),
    DialogFooter: passthrough("dialog-footer"),
    DialogContent: passthrough("dialog-content"),
  };
});
vi.mock("@/components/ui/select", () => {
  const passthrough = (slotName: string) =>
    defineComponent({
      inheritAttrs: false,
      setup(_, { attrs, slots }) {
        return () => h("div", { "data-slot": slotName, ...attrs }, slots.default?.());
      },
    });
  return {
    Select: defineComponent({
      emits: ["update:modelValue"],
      setup(_, { emit, slots }) {
        return () =>
          h(
            "div",
            {
              "data-slot": "select",
              onClick: (event: MouseEvent) => {
                const item = (event.target as Element).closest('[data-slot="select-item"]');
                if (item) emit("update:modelValue", item.getAttribute("value"));
              },
            },
            slots.default?.(),
          );
      },
    }),
    SelectContent: passthrough("select-content"),
    SelectItem: passthrough("select-item"),
    SelectTrigger: passthrough("select-trigger"),
    SelectValue: passthrough("select-value"),
  };
});

const mysqlConnection = {
  id: "conn-mysql",
  name: "MySQL Production",
  db_type: "mysql",
  database: "order_center",
  transport_layers: [],
} as unknown as ConnectionConfig;

const postgresConnection = {
  id: "conn-pg",
  name: "PostgreSQL Warehouse",
  db_type: "postgres",
  database: "analytics_dw",
  transport_layers: [],
} as unknown as ConnectionConfig;

const mounted: Array<{ app: App; host: HTMLElement }> = [];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.desktop = true;
  localStorage.clear();
  mocks.connections = [mysqlConnection, postgresConnection];
  mocks.listDatabases.mockResolvedValue([{ name: "analytics_dw" }, { name: "order_center" }]);
  mocks.listSchemas.mockResolvedValue(["public", "reporting"]);
  mocks.listTables.mockResolvedValue([
    { name: "orders", table_type: "TABLE" },
    { name: "customers", table_type: "TABLE" },
  ]);
});

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
});

async function mountDialog(prefill: { prefillConnectionId: string; prefillDatabase?: string; prefillAllDatabases?: boolean; prefillSchema?: string; prefillObjects?: DatabaseExportSelectedObject[] }) {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    setup: () => () =>
      h(DatabaseExportDialog, {
        open: true,
        ...prefill,
      }),
  });
  mounted.push({ app, host });
  app.mount(host);
  await vi.waitFor(() => {
    const exportButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === (prefill.prefillAllDatabases ? "databaseExport.exportAllDatabases" : "databaseExport.export"));
    expect(exportButton).toBeDefined();
    expect(exportButton!.disabled).toBe(false);
  });
  return host;
}

it("renders with a widened responsive dialog container and full-width select triggers (#15601)", async () => {
  const host = await mountDialog({
    prefillConnectionId: postgresConnection.id,
    prefillDatabase: "analytics_dw",
    prefillSchema: "public",
  });

  const dialogContent = host.querySelector<HTMLElement>('[data-slot="dialog-content"]');
  expect(dialogContent).not.toBeNull();
  expect(dialogContent!.classList.contains("w-full")).toBe(true);
  expect(dialogContent!.classList.contains("max-w-[min(720px,calc(100vw-2rem))]")).toBe(true);
  expect(dialogContent!.classList.contains("sm:max-w-[480px]")).toBe(false);

  const triggers = [...host.querySelectorAll<HTMLElement>('[data-slot="select-trigger"]')];
  expect(triggers.length).toBeGreaterThanOrEqual(3);
  for (const trigger of triggers) {
    expect(trigger.classList.contains("w-full")).toBe(true);
  }

  // Database and Schema selectors share a 2-column responsive row when both are shown.
  const databaseAndSchemaGrid = triggers[1]!.closest(".grid");
  expect(databaseAndSchemaGrid?.classList.contains("sm:grid-cols-2")).toBe(true);
});

it("avoids an orphan second column for single-level databases and keeps option inputs paired cleanly (#15601)", async () => {
  const host = await mountDialog({
    prefillConnectionId: mysqlConnection.id,
    prefillDatabase: "order_center",
    prefillSchema: "order_center",
  });

  const triggers = [...host.querySelectorAll<HTMLElement>('[data-slot="select-trigger"]')];
  expect(triggers).toHaveLength(2);
  const databaseGrid = triggers[1]!.closest(".grid");
  expect(databaseGrid?.classList.contains("sm:grid-cols-2")).toBe(false);

  // SQL INSERT mode radios sit in a horizontal wrap-safe row rather than cramped stacked rows.
  const batchRadio = host.querySelector<HTMLInputElement>('input[type="radio"][value="batch"]');
  expect(batchRadio).not.toBeNull();
  const radioGroup = batchRadio!.closest("div");
  expect(radioGroup?.classList.contains("flex-wrap")).toBe(true);

  // Toggle ZIP split and row-limit options; numeric inputs stay paired with their toggles instead of stretched with justify-between.
  const splitToggle = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("databaseExport.splitSqlOutput"))!;
  splitToggle.click();
  const limitToggle = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("databaseExport.limitRowsPerTable"))!;
  limitToggle.click();
  await nextTick();

  const splitRow = splitToggle.parentElement!;
  expect(splitRow.classList.contains("flex-wrap")).toBe(true);
  expect(splitRow.classList.contains("justify-between")).toBe(false);
  expect(host.querySelector('input[aria-label="databaseExport.splitSqlPartMaxMb"]')).not.toBeNull();

  const limitRow = limitToggle.parentElement!;
  expect(limitRow.classList.contains("flex-wrap")).toBe(true);
  expect(limitRow.classList.contains("justify-between")).toBe(false);
  expect(host.querySelector('input[aria-label="databaseExport.rowsPerTableLimit"]')).not.toBeNull();
});

it("keeps MySQL qualifier omission for SQL objects alone and hides it in NB3", async () => {
  const host = await mountDialog({ prefillConnectionId: mysqlConnection.id, prefillDatabase: "order_center", prefillSchema: "order_center" });
  const option = (key: string) => [...host.querySelectorAll<HTMLElement>("div.cursor-pointer")].find((item) => item.textContent?.trim() === "databaseExport." + key);
  option("includeData")!.click();
  await nextTick();
  expect(option("omitDatabaseQualifier")).toBeDefined();
  host.querySelector<HTMLInputElement>('input[value="nb3"]')!.click();
  await nextTick();
  expect(option("omitDatabaseQualifier")).toBeUndefined();
  host.querySelector<HTMLInputElement>('input[value="sql"]')!.click();
  await nextTick();
  expect(option("omitDatabaseQualifier")).toBeDefined();
  option("includeObjects")!.click();
  await nextTick();
  expect(option("omitDatabaseQualifier")).toBeUndefined();
});

it.each([mysqlConnection, postgresConnection])("offers one NB3 file instead of a split ZIP for $db_type", async (connection) => {
  const host = await mountDialog({ prefillConnectionId: connection.id, prefillDatabase: connection.database!, prefillSchema: connection.db_type === "postgres" ? "public" : "order_center" });
  const button = (key: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === "databaseExport." + key);
  button("splitSqlOutput")!.click();
  await nextTick();
  const archive = host.querySelector<HTMLInputElement>('input[value="nb3"]');
  expect(archive).not.toBeNull();
  archive!.click();
  await nextTick();
  expect(button("splitSqlOutput")).toBeUndefined();
  expect(button("splitSqlByTable")).toBeUndefined();
  button("export")!.click();
  await vi.waitFor(() => {
    expect(promptExportSavePath).toHaveBeenCalledWith({ defaultFileName: expect.stringMatching(/\.nb3$/), filters: [{ name: "NB3", extensions: ["nb3"] }] });
  });
  host.querySelector<HTMLInputElement>('input[value="sql"]')!.click();
  await nextTick();
  expect(button("splitSqlOutput")!.getAttribute("aria-pressed")).toBe("true");
  button("export")!.click();
  await vi.waitFor(() => {
    expect(promptExportSavePath).toHaveBeenLastCalledWith({ defaultFileName: expect.stringMatching(/\.zip$/), filters: [{ name: "ZIP", extensions: ["zip"] }] });
  });
});

it("keeps the selected PostgreSQL schema and typed objects in the Web NB3 request", async () => {
  mocks.desktop = false;
  mocks.listTables.mockResolvedValueOnce([
    { name: "orders", table_type: "TABLE" },
    { name: "products", table_type: "TABLE" },
    { name: "recent_orders", table_type: "VIEW" },
  ]);
  mocks.exportDatabaseSql.mockImplementationOnce(async (request, progress) => {
    progress({ exportId: request.exportId, rowsExported: 3, objectIndex: 2, totalObjects: 2, currentObject: "recent_orders", totalRows: 3, error: null, status: "Done" });
  });
  const prefillObjects = [
    { objectType: "TABLE", name: "orders" },
    { objectType: "VIEW", name: "recent_orders" },
  ];
  const host = await mountDialog({ prefillConnectionId: postgresConnection.id, prefillDatabase: "analytics_dw", prefillSchema: "reporting", prefillObjects });
  host.querySelector<HTMLInputElement>('input[value="nb3"]')!.click();
  await nextTick();
  expect(host.textContent).toContain("databaseExport.nb3RestoreHint");
  expect(host.textContent).not.toContain("databaseExport.dropTableIfExists");
  const submit = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "databaseExport.export");
  submit!.click();
  await vi.waitFor(() => expect(mocks.exportDatabaseSql).toHaveBeenCalledTimes(1));
  const [request] = mocks.exportDatabaseSql.mock.calls[0];
  expect(request).toMatchObject({
    filePath: expect.stringMatching(/\.nb3$/),
    database: "analytics_dw",
    schema: "reporting",
    selectedObjects: prefillObjects,
    outputCompression: "nb3",
    dropTableIfExists: false,
    includeCreateDatabase: false,
    omitDatabaseQualifier: false,
    includeObjects: true,
  });
  expect(request.splitMaxMb).toBeUndefined();
  expect(request.selectedTables).toBeUndefined();
});

it("keeps SQL as the only format for unsupported databases", async () => {
  mocks.connections = [{ ...mysqlConnection, db_type: "sqlite" }];
  const host = await mountDialog({ prefillConnectionId: mysqlConnection.id, prefillDatabase: "order_center", prefillSchema: "order_center" });
  expect(host.querySelector('input[value="nb3"]')).toBeNull();
});

it.each([false, true])("exports SQL only when PostgreSQL spans schemas (all databases: %s)", async (allDatabases) => {
  mocks.desktop = false;
  mocks.exportDatabaseSql.mockImplementation(async (request, progress) => {
    progress({ exportId: request.exportId, status: "Done", rowsExported: 1, objectIndex: 1, totalObjects: 1 });
  });
  const host = await mountDialog({ prefillConnectionId: postgresConnection.id, ...(allDatabases ? { prefillAllDatabases: true } : { prefillDatabase: "analytics_dw", prefillSchema: "reporting" }) });
  if (!allDatabases) {
    host.querySelector<HTMLInputElement>('input[value="nb3"]')!.click();
    await nextTick();
    expect(host.textContent).toContain("databaseExport.nb3RestoreHint");
    const selectSchema = async (key: string) => {
      [...host.querySelectorAll<HTMLElement>('[data-slot="select-item"]')].find((item) => item.textContent?.trim() === key)!.click();
      await nextTick();
    };
    await selectSchema("databaseExport.allSchemas");
    expect(host.querySelector('input[value="nb3"]')).toBeNull();
    await selectSchema("reporting");
    expect(host.querySelector<HTMLInputElement>('input[value="sql"]')?.checked).toBe(true);
    await selectSchema("databaseExport.allSchemas");
  }
  expect(host.querySelector('input[value="nb3"]')).toBeNull();
  const label = allDatabases ? "databaseExport.exportAllDatabases" : "databaseExport.export";
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === label)!.click();
  await vi.waitFor(() => expect(mocks.exportDatabaseSql).toHaveBeenCalledTimes(allDatabases ? 2 : 1));
  expect(mocks.exportDatabaseSql.mock.calls.map(([request]) => request.database)).toEqual(allDatabases ? ["analytics_dw", "order_center"] : ["analytics_dw"]);
  for (const [request] of mocks.exportDatabaseSql.mock.calls) {
    expect(request.schema).toBe("");
    expect(request.filePath).toMatch(/\.sql$/);
    expect(request.outputCompression).toBeUndefined();
    expect(request.selectedTables).toBeUndefined();
    expect(request.selectedObjects).toBeUndefined();
  }
});
