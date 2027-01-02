// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DatabaseExportDialog from "../DatabaseExportDialog.vue";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({
  desktop: true,
  promptExportSavePath: vi.fn(async (_options: unknown) => undefined),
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
  promptExportSavePath: mocks.promptExportSavePath,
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
    Select: passthrough("select"),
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

async function mountDialog(prefill: { prefillConnectionId: string; prefillDatabase: string; prefillSchema?: string; prefillTable?: string; singleTableSql?: boolean }, enabled = true) {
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
    const exportButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "databaseExport.export");
    expect(exportButton).toBeDefined();
    expect(exportButton!.disabled).toBe(!enabled);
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

it("sends a single typed table with DDL and INSERT together without overwriting the regular export preferences", async () => {
  const key = "dbx-database-export-last-options-v1";
  const saved = JSON.stringify({ includeStructure: false, includeData: false, includeObjects: true, splitSqlOutput: "table", dropTableIfExists: true, includeCreateDatabase: true, limitRowsPerTable: true });
  localStorage.setItem(key, saved);
  mocks.desktop = false;
  mocks.listTables.mockResolvedValue([{ name: "orders", table_type: "BASE TABLE" }]);
  mocks.exportDatabaseSql.mockImplementation(async (request, notify) => notify({ exportId: request.exportId, status: "Done", totalObjects: 1, objectIndex: 1, rowsExported: 3 }));
  const host = await mountDialog({ prefillConnectionId: postgresConnection.id, prefillDatabase: "analytics_dw", prefillSchema: "reporting", prefillTable: "orders", singleTableSql: true });
  expect(host.textContent).toContain("orders");
  expect(host.textContent).toContain("reporting");
  expect(mocks.exportDatabaseSql).not.toHaveBeenCalled();
  const button = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "databaseExport.export")!;
  button.click();
  await vi.waitFor(() => expect(mocks.exportDatabaseSql).toHaveBeenCalledTimes(1));
  const request = mocks.exportDatabaseSql.mock.calls[0][0];
  expect(request).toMatchObject({
    connectionId: postgresConnection.id,
    database: "analytics_dw",
    schema: "reporting",
    selectedObjects: [{ objectType: "TABLE", name: "orders" }],
    includeStructure: true,
    includeData: true,
    includeObjects: false,
    includeCreateDatabase: false,
    dropTableIfExists: false,
    insertDialect: "source",
  });
  expect(request.splitMaxMb).toBeUndefined();
  expect(request.outputCompression).toBeUndefined();
  expect(request.rowLimitPerTable).toBeUndefined();
  expect(request.filePath).toMatch(/\.sql$/);
  expect(localStorage.getItem(key)).toBe(saved);
});

it.each(["absent", "view", "wrong-case"])("never widens a missing table to the entire schema (%s)", async (kind) => {
  mocks.listTables.mockResolvedValue([
    { name: "customers", table_type: "TABLE" },
    { name: kind === "wrong-case" ? "ORDERS" : kind === "view" ? "orders" : "products", table_type: kind === "view" ? "VIEW" : "TABLE" },
  ]);
  const host = await mountDialog({ prefillConnectionId: postgresConnection.id, prefillDatabase: "analytics_dw", prefillSchema: "sales", prefillTable: "orders", singleTableSql: true }, false);
  await vi.waitFor(() => expect(host.textContent).toContain("databaseExport.tableLoadError"));
  const button = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "databaseExport.export")!;
  expect(button.disabled).toBe(true);
  button.click();
  expect(mocks.listTables).toHaveBeenCalledWith(postgresConnection.id, "analytics_dw", "sales");
  expect(mocks.promptExportSavePath).not.toHaveBeenCalled();
  expect(mocks.exportDatabaseSql).not.toHaveBeenCalled();
});

it("doesn't substitute a default schema for an unidentified PostgreSQL table", async () => {
  const host = await mountDialog({ prefillConnectionId: postgresConnection.id, prefillDatabase: "analytics_dw", prefillTable: "orders", singleTableSql: true }, false);
  expect(host.textContent).toContain("databaseExport.tableLoadError");
  expect(mocks.listTables).not.toHaveBeenCalled();
});

it("suggests one SQL file on desktop and stops when the save dialog is cancelled", async () => {
  const host = await mountDialog({ prefillConnectionId: mysqlConnection.id, prefillDatabase: "order_center", prefillTable: "orders", singleTableSql: true });
  const button = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "databaseExport.export")!;
  button.click();
  await vi.waitFor(() => expect(mocks.promptExportSavePath).toHaveBeenCalledWith(expect.objectContaining({ defaultFileName: "orders.sql" })));
  expect(mocks.listTables).toHaveBeenCalledWith(mysqlConnection.id, "order_center", "order_center");
  expect(mocks.exportDatabaseSql).not.toHaveBeenCalled();
});
