// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DatabaseExportDialog from "../DatabaseExportDialog.vue";
import type { ConnectionConfig } from "@/types/database";
import type { DatabaseExportSelectedObject } from "@/lib/backend/api";
import { DATABASE_EXPORT_OPTIONS_STORAGE_KEY } from "@/lib/export/databaseExportOptions";

const mocks = vi.hoisted(() => ({
  listDatabases: vi.fn(),
  listSchemas: vi.fn(),
  listTables: vi.fn(),
  desktop: true,
  savePath: vi.fn(),
  exportDatabaseSql: vi.fn(),
  toast: vi.fn(),
  connections: [] as ConnectionConfig[],
}));

vi.mock("@/lib/backend/api", () => ({
  listDatabases: mocks.listDatabases,
  listSchemas: mocks.listSchemas,
  listTables: mocks.listTables,
  exportDatabaseSql: mocks.exportDatabaseSql,
  beginDatabaseBackupSnapshot: vi.fn(async () => ({ sessionId: "snapshot" })),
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
vi.mock("@tauri-apps/api/path", () => ({ dirname: vi.fn(async () => "/mock") }));
vi.mock("@/lib/export/exportPath", () => ({
  promptExportSavePath: mocks.savePath,
  revealExportedPath: vi.fn(async () => undefined),
  autoRevealExportedPathIfConfigured: vi.fn(),
}));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/i18n", () => ({ default: { install() {}, global: { t: (key: string) => key } } }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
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
      props: { modelValue: String },
      emits: ["update:modelValue"],
      setup(props, { slots, emit }) {
        return () => h("div", { "data-select": props.modelValue, onPick: (event: CustomEvent<string>) => emit("update:modelValue", event.detail) }, slots.default?.());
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
  localStorage.clear();
  mocks.desktop = true;
  mocks.savePath.mockResolvedValue("/mock/export.sql");
  mocks.exportDatabaseSql.mockImplementation(async (request, progress) => {
    progress({ exportId: request.exportId, status: "Done", rowsExported: 1, totalObjects: 2, objectIndex: 2, currentObject: "", totalRows: null, error: null });
  });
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

const singleDatabase = { prefillConnectionId: mysqlConnection.id, prefillDatabase: "order_center" };

function button(host: HTMLElement, label: string) {
  return [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)!;
}

function structureOnly(host: HTMLElement, name: string) {
  return host.querySelector<HTMLInputElement>(`input[type="checkbox"][value="${name}"]`)!;
}

it.each([true, false])("sends the same structure-only selection when search hides the marked table (desktop=%s)", async (desktop) => {
  mocks.desktop = desktop;
  const host = await mountDialog(singleDatabase);
  structureOnly(host, "orders").click();
  await nextTick();
  expect(button(host, "orders").getAttribute("aria-pressed")).toBe("true");
  const search = host.querySelector<HTMLInputElement>('input[placeholder="databaseExport.filterTables"]')!;
  search.value = "customers";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(structureOnly(host, "orders")).toBeNull();
  button(host, "databaseExport.export").click();
  await vi.waitFor(() => expect(mocks.exportDatabaseSql).toHaveBeenCalledOnce());
  const request = mocks.exportDatabaseSql.mock.calls[0]![0];
  expect(request).toMatchObject({ includeStructure: true, includeData: true, structureOnlyTables: ["orders"] });
  expect(request.selectedTables).toBeUndefined();
  expect(mocks.savePath).toHaveBeenCalledTimes(desktop ? 1 : 0);
});

it("retains the typed object selection when only one table is marked", async () => {
  const prefillObjects = [
    { objectType: "TABLE", name: "orders" },
    { objectType: "FUNCTION", name: "tax", signature: "integer" },
  ];
  const host = await mountDialog({ ...singleDatabase, prefillObjects });
  expect(structureOnly(host, "customers")).toBeNull();
  structureOnly(host, "orders").click();
  await nextTick();
  button(host, "databaseExport.export").click();
  await vi.waitFor(() => expect(mocks.exportDatabaseSql).toHaveBeenCalledOnce());
  const request = mocks.exportDatabaseSql.mock.calls[0]![0];
  expect(request.selectedObjects).toEqual(prefillObjects);
  expect(request.selectedTables).toBeUndefined();
  expect(request.structureOnlyTables).toEqual(["orders"]);
});

it("only offers row suppression for TDengine child tables, not their super table", async () => {
  mocks.connections = [{ ...mysqlConnection, db_type: "tdengine" }];
  mocks.listTables.mockResolvedValueOnce([
    { name: "meters", table_type: "STABLE" },
    { name: "meter1", table_type: "TABLE" },
  ]);
  const host = await mountDialog(singleDatabase);
  expect(structureOnly(host, "meters")).toBeNull();
  expect(structureOnly(host, "meter1").checked).toBe(false);
});

it("preserves marks across select-all and global data toggles but removes them on deselection", async () => {
  mocks.listTables.mockResolvedValueOnce([
    { name: "orders", table_type: "TABLE" },
    { name: "report", table_type: "VIEW" },
  ]);
  const host = await mountDialog(singleDatabase);
  expect(structureOnly(host, "report")).toBeNull();
  structureOnly(host, "orders").click();
  button(host, "databaseExport.selectAllTables").click();
  await nextTick();
  expect(button(host, "databaseExport.includeStructure").disabled).toBe(true);
  const data = [...host.querySelectorAll("div")].find((el) => el.textContent?.trim() === "databaseExport.includeData")!;
  data.click();
  await nextTick();
  expect(structureOnly(host, "orders").checked).toBe(true);
  const saved = JSON.parse(localStorage.getItem(DATABASE_EXPORT_OPTIONS_STORAGE_KEY)!);
  expect(saved.includeData).toBe(false);
  expect(saved).not.toHaveProperty("structureOnlyTables");
  data.click();
  await nextTick();
  expect(structureOnly(host, "orders").checked).toBe(true);
  button(host, "orders").click();
  await nextTick();
  expect(structureOnly(host, "orders")).toBeNull();
  expect(button(host, "databaseExport.includeStructure").disabled).toBe(false);
  button(host, "orders").click();
  await nextTick();
  expect(structureOnly(host, "orders").checked).toBe(false);
  structureOnly(host, "orders").click();
  button(host, "databaseExport.clearTables").click();
  await nextTick();
  button(host, "databaseExport.selectAllTables").click();
  await nextTick();
  expect(structureOnly(host, "orders").checked).toBe(false);
});

it("drops overrides when switching databases and exports a subset without reviving the old mark", async () => {
  const host = await mountDialog(singleDatabase);
  structureOnly(host, "orders").click();
  await nextTick();
  host.querySelector('[data-select="order_center"]')!.dispatchEvent(new CustomEvent("pick", { detail: "analytics_dw" }));
  await vi.waitFor(() => expect(mocks.listTables).toHaveBeenLastCalledWith(mysqlConnection.id, "analytics_dw", "analytics_dw"));
  expect(structureOnly(host, "orders").checked).toBe(false);
  button(host, "customers").click();
  await nextTick();
  button(host, "databaseExport.export").click();
  await vi.waitFor(() => expect(mocks.exportDatabaseSql).toHaveBeenCalledOnce());
  const request = mocks.exportDatabaseSql.mock.calls[0]![0];
  expect(request.selectedTables).toEqual(["orders"]);
  expect(request.structureOnlyTables).toBeUndefined();
});

it("forgets overrides when switching to another schema with the same table names", async () => {
  const host = await mountDialog({ prefillConnectionId: postgresConnection.id, prefillDatabase: "analytics_dw", prefillSchema: "public" });
  structureOnly(host, "orders").click();
  await nextTick();
  host.querySelector('[data-select="public"]')!.dispatchEvent(new CustomEvent("pick", { detail: "reporting" }));
  await vi.waitFor(() => expect(mocks.listTables).toHaveBeenLastCalledWith(postgresConnection.id, "analytics_dw", "reporting"));
  expect(structureOnly(host, "orders").checked).toBe(false);
});

it("does not start a stale desktop export if the override changes during the save dialog", async () => {
  const host = await mountDialog(singleDatabase);
  let finish!: (path: string) => void;
  mocks.savePath.mockReturnValueOnce(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  button(host, "databaseExport.export").click();
  expect(mocks.savePath).toHaveBeenCalledOnce();
  structureOnly(host, "orders").click();
  await nextTick();
  finish("/mock/export.sql");
  await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("exportProgress.connectionChanged", 5000));
  expect(mocks.exportDatabaseSql).not.toHaveBeenCalled();
});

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
