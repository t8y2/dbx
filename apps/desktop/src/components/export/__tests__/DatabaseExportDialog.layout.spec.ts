// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DatabaseExportDialog from "../DatabaseExportDialog.vue";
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

async function mountDialog(prefill: { prefillConnectionId: string; prefillDatabase: string; prefillSchema?: string; prefillTable?: string; prefillTables?: string[]; prefillAllDatabases?: boolean }, onOpenChange?: (open: boolean) => void, initiallyDisabled = false) {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    setup: () => () =>
      h(DatabaseExportDialog, {
        open: true,
        "onUpdate:open": onOpenChange,
        ...prefill,
      }),
  });
  mounted.push({ app, host });
  app.mount(host);
  await vi.waitFor(() => {
    const exportButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === (prefill.prefillAllDatabases ? "databaseExport.exportAllDatabases" : "databaseExport.export"));
    expect(exportButton).toBeDefined();
    expect(exportButton!.disabled).toBe(initiallyDisabled);
  });
  return host;
}

async function exportRequest(host: HTMLElement) {
  // Exercise the same selection builders as the desktop save dialog, without
  // interacting with a native picker or creating any files.
  mocks.exportDatabaseSql.mockRejectedValueOnce(new Error("stop after request capture"));
  const button = [...host.querySelectorAll("button")].find((el) => el.textContent?.trim() === "databaseExport.export")!;
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  button.click();
  await vi.waitFor(() => expect(mocks.exportDatabaseSql).toHaveBeenCalledOnce());
  return mocks.exportDatabaseSql.mock.calls[0]![0];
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

it("enables native scrollbars on the three portalled export menus and keeps the X button wired to dismiss (#17960)", async () => {
  const onOpenChange = vi.fn();
  const host = await mountDialog({ prefillConnectionId: postgresConnection.id, prefillDatabase: "analytics_dw", prefillSchema: "public" }, onOpenChange);

  const triggers = [...host.querySelectorAll<HTMLElement>('[data-slot="select-trigger"]')];
  expect(triggers).toHaveLength(3);
  for (const trigger of triggers) {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => {
      expect(document.querySelectorAll('.database-export-options [data-reka-select-viewport] [role="option"]').length).toBeGreaterThan(1);
    });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector('[role="listbox"]')).toBeNull());
  }

  const cancel = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="dialog-footer"] button')].find((button) => button.textContent?.trim() === "transfer.cancel")!;
  expect(cancel.querySelector("svg.lucide-x")).not.toBeNull();
  cancel.click();
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

async function selectOption(host: HTMLElement, index: number, label: string) {
  const trigger = host.querySelectorAll<HTMLElement>('[data-slot="select-trigger"]')[index]!;
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  const item = await vi.waitFor(() => {
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.trim() === label);
    expect(option).toBeDefined();
    return option!;
  });
  item.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(document.querySelector('[role="listbox"]')).toBeNull());
}

const postgresPrefill = { prefillConnectionId: postgresConnection.id, prefillDatabase: "analytics_dw", prefillSchema: "public" };

it("keeps the latest source connection's databases when the previous list arrives late", async () => {
  const host = await mountDialog(postgresPrefill);
  const previous = Promise.withResolvers<{ name: string }[]>();
  mocks.listDatabases.mockReturnValueOnce(previous.promise).mockResolvedValueOnce([{ name: "live_db" }]);
  await selectOption(host, 0, mysqlConnection.name);
  await selectOption(host, 0, postgresConnection.name);
  await vi.waitFor(() => expect(mocks.listTables).toHaveBeenLastCalledWith(postgresConnection.id, "live_db", "public"));
  previous.resolve([{ name: "old_db" }]);
  await previous.promise;
  await nextTick();
  expect(host.querySelectorAll('[data-slot="select-trigger"]')[1]?.textContent).toContain("live_db");
});

it("keeps schema options bound to the current database after a rapid round trip", async () => {
  const host = await mountDialog(postgresPrefill);
  const previous = Promise.withResolvers<string[]>();
  mocks.listSchemas.mockReturnValueOnce(previous.promise).mockResolvedValueOnce(["active_schema"]);
  await selectOption(host, 1, "order_center");
  await selectOption(host, 1, "analytics_dw");
  await vi.waitFor(() => expect(mocks.listTables).toHaveBeenLastCalledWith(postgresConnection.id, "analytics_dw", "active_schema"));
  previous.resolve(["stale_schema"]);
  await previous.promise;
  await nextTick();
  expect(mocks.listTables).toHaveBeenLastCalledWith(postgresConnection.id, "analytics_dw", "active_schema");
  expect(host.querySelectorAll('[data-slot="select-trigger"]')[2]?.textContent).toContain("active_schema");
});

it.each(["success", "error"])("ignores a late table %s from a previously selected schema", async (outcome) => {
  const host = await mountDialog(postgresPrefill);
  const previous = Promise.withResolvers<{ name: string; table_type: string }[]>();
  mocks.listTables.mockReturnValueOnce(previous.promise).mockResolvedValueOnce([{ name: "current_table", table_type: "TABLE" }]);
  await selectOption(host, 2, "reporting");
  await selectOption(host, 2, "public");
  await vi.waitFor(() => expect(host.textContent).toContain("current_table"));
  if (outcome === "error") previous.reject(new Error("stale failure"));
  else previous.resolve([{ name: "obsolete_table", table_type: "TABLE" }]);
  await previous.promise.catch(() => undefined);
  await nextTick();
  expect(host.textContent).toContain("current_table");
  expect(host.textContent).not.toContain("obsolete_table");
  expect(host.textContent).not.toContain("databaseExport.tableLoadError");
});

it("keeps a preselected table when the current schema is picked again", async () => {
  const host = await mountDialog({ ...postgresPrefill, prefillTable: "orders" });
  expect(mocks.listSchemas).toHaveBeenCalledTimes(1);
  await selectOption(host, 2, "public");
  expect(mocks.listTables).toHaveBeenCalledTimes(1);
  const table = [...host.querySelectorAll("button")].find((el) => el.textContent?.trim() === "customers")!;
  expect(table.querySelector(".lucide-square")).not.toBeNull();
});

it("uses the Oracle schema list even when the database name is a service name", async () => {
  const oracle = { ...postgresConnection, id: "oracle", name: "Oracle", db_type: "oracle", database: "ORCL" } as ConnectionConfig;
  mocks.connections = [oracle];
  mocks.listDatabases.mockResolvedValue([{ name: "ORCL" }]);
  mocks.listSchemas.mockResolvedValue(["HR", "SALES"]);
  const host = await mountDialog({ prefillConnectionId: oracle.id, prefillDatabase: "ORCL", prefillSchema: "HR" });
  expect(mocks.listTables).toHaveBeenLastCalledWith("oracle", "HR", "HR");
  await selectOption(host, 1, "SALES");
  expect(mocks.listTables).toHaveBeenLastCalledWith("oracle", "SALES", "SALES");
});

it("does not resolve individual schemas or tables for an all-databases export", async () => {
  mocks.listDatabases.mockResolvedValue([{ name: "analytics_dw" }]);
  const host = await mountDialog({ prefillConnectionId: postgresConnection.id, prefillDatabase: "", prefillAllDatabases: true });
  expect(host.textContent).toContain("analytics_dw");
  expect(mocks.listSchemas).not.toHaveBeenCalled();
  expect(mocks.listTables).not.toHaveBeenCalled();
});

it.each(["connection", "database", "schema", "mysql"])("retries a failed %s load without widening the prefilled export", async (stage) => {
  const mysql = stage === "mysql";
  const prefill = mysql ? { prefillConnectionId: mysqlConnection.id, prefillDatabase: "order_center" } : { ...postgresPrefill, prefillSchema: "reporting" };
  const failedCall = stage === "connection" ? mocks.listDatabases : stage === "database" ? mocks.listSchemas : mocks.listTables;
  failedCall.mockRejectedValueOnce(new Error("temporary read failure"));
  const host = await mountDialog({ ...prefill, prefillTable: "orders" }, undefined, true);
  await vi.waitFor(() => expect(failedCall).toHaveBeenCalledOnce());
  if (stage === "connection") await selectOption(host, 0, postgresConnection.name);
  else if (stage === "schema") await selectOption(host, 2, "reporting");
  else await selectOption(host, 1, prefill.prefillDatabase);
  await vi.waitFor(() => expect(failedCall).toHaveBeenCalledTimes(2));
  expect(mocks.listTables).toHaveBeenLastCalledWith(prefill.prefillConnectionId, prefill.prefillDatabase, mysql ? "order_center" : "reporting");
  const other = [...host.querySelectorAll("button")].find((el) => el.textContent?.trim() === "customers");
  expect(other?.querySelector(".lucide-square")).toBeTruthy();
});

it.each(["schema", "table"])("does not fall back to a broader export if the requested %s disappears during retry", async (missing) => {
  const schemaMissing = missing === "schema";
  const failedCall = schemaMissing ? mocks.listSchemas : mocks.listTables;
  failedCall.mockRejectedValueOnce(new Error("temporary failure")).mockResolvedValueOnce(schemaMissing ? ["public"] : [{ name: "customers", table_type: "TABLE" }]);
  const host = await mountDialog({ ...postgresPrefill, prefillSchema: "reporting", prefillTable: "orders" }, undefined, true);
  await vi.waitFor(() => expect(failedCall).toHaveBeenCalledOnce());
  if (schemaMissing) await selectOption(host, 1, "analytics_dw");
  else await selectOption(host, 2, "reporting");
  const exportButton = [...host.querySelectorAll("button")].find((el) => el.textContent?.trim() === "databaseExport.export")!;
  expect(exportButton.disabled).toBe(true);
  if (schemaMissing) expect(mocks.listTables).not.toHaveBeenCalled();
  else expect(host.textContent).toContain("databaseExport.tableLoadError");
});

it.each(["table", "view", "multiple"])("keeps a %s prefill explicit after retry even when it covers every listed row", async (kind) => {
  mocks.desktop = false;
  const names = kind === "multiple" ? ["customers", "orders"] : ["orders"];
  if (kind === "view") localStorage.setItem(DATABASE_EXPORT_OPTIONS_STORAGE_KEY, JSON.stringify({ includeObjects: false }));
  mocks.listTables.mockRejectedValueOnce(new Error("retry")).mockResolvedValueOnce(names.map((name) => ({ name, table_type: kind === "view" ? "VIEW" : "TABLE" })));
  const host = await mountDialog({ ...postgresPrefill, ...(kind === "multiple" ? { prefillTables: names } : { prefillTable: names[0] }) }, undefined, true);
  await vi.waitFor(() => expect(mocks.listTables).toHaveBeenCalledOnce());
  await selectOption(host, 2, "public");
  expect(await exportRequest(host)).toMatchObject({ selectedTables: names, includeObjects: true });
});

it.each([
  ["TABLE", false, false],
  ["VIEW", false, false],
  ["TABLE", true, false],
  ["TABLE", false, true],
] as const)("applies a %s prefill after retry only for structure=%s or data=%s", async (type, includeStructure, includeData) => {
  mocks.desktop = false;
  mocks.listTables.mockRejectedValueOnce(new Error("retry")).mockResolvedValueOnce([{ name: "orders", table_type: type }]);
  const host = await mountDialog({ ...postgresPrefill, prefillTable: "orders" }, undefined, true);
  await vi.waitFor(() => expect(host.textContent).toContain("databaseExport.tableLoadError"));
  await selectOption(host, 2, "public");
  await vi.waitFor(() => expect(host.textContent).toContain("orders"));
  const toggle = (key: string) => [...host.querySelectorAll("div")].find((element) => element.textContent?.trim() === "databaseExport." + key)!.click();
  if (!includeStructure) toggle("includeStructure");
  if (!includeData) toggle("includeData");
  await nextTick();
  expect(await exportRequest(host)).toMatchObject({ includeStructure, includeData, includeObjects: true, selectedTables: includeStructure || includeData ? ["orders"] : undefined, selectedObjects: undefined });
});

it("preserves a typed object selection in an objects-only export", async () => {
  mocks.desktop = false;
  localStorage.setItem(DATABASE_EXPORT_OPTIONS_STORAGE_KEY, JSON.stringify({ includeStructure: false, includeData: false, includeObjects: true }));
  const prefill = { ...postgresPrefill, prefillObjects: [{ objectType: "FUNCTION", name: "orders", signature: "(integer)" }] };
  const host = await mountDialog(prefill);
  expect(await exportRequest(host)).toMatchObject({ selectedTables: undefined, selectedObjects: prefill.prefillObjects, includeStructure: false, includeData: false, includeObjects: true });
});

it.each(["unfiltered", "select all", "change schema"])("keeps the ordinary whole-schema request for %s", async (action) => {
  mocks.desktop = false;
  const host = await mountDialog({ ...postgresPrefill, ...(action === "unfiltered" ? {} : { prefillTable: "orders" }) });
  if (action === "select all") [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "databaseExport.selectAllTables")!.click();
  if (action === "change schema") await selectOption(host, 2, "reporting");
  expect(await exportRequest(host)).toMatchObject({ selectedTables: undefined, selectedObjects: undefined });
});

it.each(["selectAllTables", "clearTables"])("does not widen a prefill when %s has no matching rows", async (action) => {
  mocks.desktop = false;
  mocks.listTables.mockResolvedValueOnce([{ name: "orders", table_type: "TABLE" }]);
  const host = await mountDialog({ ...postgresPrefill, prefillTable: "orders" });
  const filter = host.querySelector<HTMLInputElement>('input[placeholder="databaseExport.filterTables"]')!;
  filter.value = "not-a-match";
  filter.dispatchEvent(new Event("input"));
  await vi.waitFor(() => expect(host.textContent).not.toContain("orders"));
  [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "databaseExport." + action)!.click();
  expect(await exportRequest(host)).toMatchObject({ selectedTables: ["orders"] });
});
