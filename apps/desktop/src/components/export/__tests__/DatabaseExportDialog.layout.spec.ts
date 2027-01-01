// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DatabaseExportDialog from "../DatabaseExportDialog.vue";
import type { DatabaseExportSelectedObject } from "@/lib/backend/api";
import { DATABASE_EXPORT_OPTIONS_STORAGE_KEY } from "@/lib/export/databaseExportOptions";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({
  listDatabases: vi.fn(),
  listSchemas: vi.fn(),
  listTables: vi.fn(),
  exportDatabaseSql: vi.fn(),
  desktop: true,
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

async function mountDialog(prefill: { prefillConnectionId: string; prefillDatabase: string; prefillSchema?: string; prefillObjects?: DatabaseExportSelectedObject[] }) {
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

function option(host: HTMLElement, key: string) {
  const control = Array.from(host.querySelectorAll<HTMLElement>("button,div"))
    .reverse()
    .find((item) => item.textContent?.trim() === `databaseExport.${key}`);
  expect(control, key).toBeDefined();
  return control!;
}

it("keeps SQL option details mounted and toggles only their availability", async () => {
  const host = await mountDialog({ prefillConnectionId: mysqlConnection.id, prefillDatabase: "order_center", prefillSchema: "order_center" });
  const zipSize = host.querySelector<HTMLInputElement>('input[aria-label="databaseExport.splitSqlPartMaxMb"]');
  const rowCount = host.querySelector<HTMLInputElement>('input[aria-label="databaseExport.rowsPerTableLimit"]');
  const sort = host.querySelector<HTMLInputElement>("#database-export-row-limit-sort-column");
  expect(zipSize?.disabled).toBe(true);
  expect(rowCount?.disabled).toBe(true);
  expect(sort?.disabled).toBe(true);
  option(host, "splitSqlOutput").click();
  option(host, "limitRowsPerTable").click();
  await nextTick();
  expect(zipSize!.disabled).toBe(false);
  expect(rowCount!.disabled).toBe(false);
  expect(sort!.disabled).toBe(false);
  sort!.value = "created_at";
  sort!.dispatchEvent(new Event("input", { bubbles: true }));
  option(host, "splitSqlByTable").click();
  option(host, "includeData").click();
  option(host, "includeStructure").click();
  await nextTick();
  expect(option(host, "mysqlDropIfExists").hasAttribute("disabled")).toBe(false);
  option(host, "includeObjects").click();
  await nextTick();
  for (const key of ["omitAutoIncrement", "mysqlDropIfExists", "omitDatabaseQualifier", "preserveOriginalLanguage", "standardSqlInsert", "splitSqlByTable", "limitRowsPerTable"]) {
    expect(option(host, key).hasAttribute("disabled"), key).toBe(true);
  }
  expect(host.querySelector('input[value="batch"]')?.hasAttribute("disabled")).toBe(true);
  expect(host.querySelector('input[name="row-limit-sort-direction"]')?.hasAttribute("disabled")).toBe(true);
  expect(host.contains(zipSize)).toBe(true);
  expect(host.contains(rowCount)).toBe(true);
  expect(host.contains(sort)).toBe(true);
  expect(zipSize!.disabled).toBe(true);
  expect(rowCount!.disabled).toBe(true);
  expect(sort!.disabled).toBe(true);
  option(host, "includeData").click();
  await nextTick();
  expect(sort!.disabled).toBe(false);
  expect(sort!.value).toBe("created_at");
  expect(option(host, "splitSqlByTable").getAttribute("aria-pressed")).toBe("true");
});

it("does not create MySQL-only settings on PostgreSQL or remove the INSERT controls when switching to DDL", async () => {
  const host = await mountDialog({ prefillConnectionId: postgresConnection.id, prefillDatabase: "analytics_dw", prefillSchema: "public" });
  const batch = host.querySelector<HTMLInputElement>('input[value="batch"]')!;
  option(host, "includeData").click();
  await nextTick();
  expect(host.contains(batch)).toBe(true);
  expect(batch.disabled).toBe(true);
  expect(host.textContent).not.toContain("databaseExport.omitAutoIncrement");
  expect(host.textContent).not.toContain("databaseExport.omitDatabaseQualifier");
});

it("keeps saved row settings out of a structure-only request", async () => {
  mockWebExport();
  const host = await mountDialog({ prefillConnectionId: mysqlConnection.id, prefillDatabase: "order_center", prefillSchema: "order_center" });
  option(host, "limitRowsPerTable").click();
  option(host, "omitDatabaseQualifier").click();
  option(host, "preserveOriginalLanguage").click();
  option(host, "splitSqlByTable").click();
  await nextTick();
  const sort = host.querySelector<HTMLInputElement>("#database-export-row-limit-sort-column")!;
  sort.value = "created_at";
  sort.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  option(host, "includeData").click();
  option(host, "includeObjects").click();
  await nextTick();
  option(host, "export").click();
  await vi.waitFor(() => expect(mocks.exportDatabaseSql).toHaveBeenCalledOnce());
  const request = mocks.exportDatabaseSql.mock.calls[0]![0];
  expect(request).toMatchObject({ includeData: false, includeStructure: true, includeObjects: false, outputCompression: "zipByTable" });
  expect(request.rowLimitPerTable).toBeUndefined();
  expect(request.rowLimitSortColumn).toBeUndefined();
  expect(request.rowLimitSortDescending).toBeUndefined();
  expect(request.insertMode).toBeUndefined();
  expect(request.insertDialect).toBeUndefined();
  expect(request.omitDatabaseQualifier).toBeFalsy();
  expect(request.preserveOriginalLanguage).toBeFalsy();
});

function mockWebExport() {
  mocks.desktop = false;
  mocks.exportDatabaseSql.mockImplementation(async (request, progress) => progress({ exportId: request.exportId, status: "Cancelled", currentObject: "", objectIndex: 0, totalObjects: 0, rowsExported: 0, totalRows: null }));
}

it.each([
  ["VIEW", true],
  ["VIEW", false],
  ["PROCEDURE", true],
  ["PROCEDURE", false],
] as const)("exports only a MySQL %s with DROP set to %s", async (objectType, enabled) => {
  mockWebExport();
  localStorage.setItem(DATABASE_EXPORT_OPTIONS_STORAGE_KEY, JSON.stringify({ includeStructure: false, includeData: false, dropTableIfExists: true }));
  const prefillObjects = [{ objectType, name: "order_summary" }];
  const host = await mountDialog({ prefillConnectionId: mysqlConnection.id, prefillDatabase: "order_center", prefillObjects });
  const drop = option(host, "mysqlDropIfExists");
  expect(drop.hasAttribute("disabled")).toBe(false);
  expect(drop.getAttribute("aria-pressed")).toBe("true");
  if (!enabled) drop.click();
  await nextTick();
  option(host, "export").click();
  await vi.waitFor(() => expect(mocks.exportDatabaseSql).toHaveBeenCalledOnce());
  expect(mocks.exportDatabaseSql.mock.calls[0]![0]).toMatchObject({ includeStructure: false, includeData: false, includeObjects: true, selectedObjects: prefillObjects, dropTableIfExists: enabled });
});

it.each(["mysql", "goldendb", "doris", "starrocks"] as const)("preserves the saved qualifier setting for %s data or views", async (db_type) => {
  mockWebExport();
  mocks.connections = [{ ...mysqlConnection, db_type }];
  localStorage.setItem(DATABASE_EXPORT_OPTIONS_STORAGE_KEY, JSON.stringify({ omitDatabaseQualifier: true }));
  const host = await mountDialog({ prefillConnectionId: mysqlConnection.id, prefillDatabase: "order_center", prefillSchema: "order_center" });
  const omit = option(host, "omitDatabaseQualifier");
  expect(omit.getAttribute("aria-pressed")).toBe("true");
  option(host, "includeData").click();
  await nextTick();
  expect(omit.hasAttribute("disabled")).toBe(false);
  expect(omit.getAttribute("aria-pressed")).toBe("true");
  option(host, "includeObjects").click();
  await nextTick();
  expect(omit.hasAttribute("disabled")).toBe(true);
  expect(omit.getAttribute("aria-pressed")).toBe("false");
  option(host, "includeData").click();
  await nextTick();
  option(host, "export").click();
  await vi.waitFor(() => expect(mocks.exportDatabaseSql).toHaveBeenCalledOnce());
  expect(mocks.exportDatabaseSql.mock.calls[0]![0]).toMatchObject({ includeData: true, omitDatabaseQualifier: true });
});

it.each(["mysql", "goldendb", "doris", "starrocks"] as const)("passes the saved qualifier setting when exporting only a %s view", async (db_type) => {
  mockWebExport();
  mocks.connections = [{ ...mysqlConnection, db_type }];
  localStorage.setItem(DATABASE_EXPORT_OPTIONS_STORAGE_KEY, JSON.stringify({ includeStructure: false, includeData: false, omitDatabaseQualifier: true }));
  const prefillObjects = [{ objectType: "VIEW", name: "order_summary" }];
  const host = await mountDialog({ prefillConnectionId: mysqlConnection.id, prefillDatabase: "order_center", prefillObjects });
  expect(option(host, "omitDatabaseQualifier").getAttribute("aria-pressed")).toBe("true");
  option(host, "export").click();
  await vi.waitFor(() => expect(mocks.exportDatabaseSql).toHaveBeenCalledOnce());
  expect(mocks.exportDatabaseSql.mock.calls[0]![0]).toMatchObject({ includeStructure: false, includeData: false, includeObjects: true, selectedObjects: prefillObjects, omitDatabaseQualifier: true });
});
