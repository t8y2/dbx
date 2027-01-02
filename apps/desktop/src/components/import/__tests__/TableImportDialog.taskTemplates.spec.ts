// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, type App } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import type { TableImportRequest } from "@/lib/backend/api";
import TableImportDialog from "../TableImportDialog.vue";
import { readImportTaskTemplates, taskTemplateStorageKey, writeImportTaskTemplates } from "@/lib/table/importTaskTemplates";

const backend = vi.hoisted(() => ({
  settings: { globalDateTimeImportFormat: "" },
  getConfig: vi.fn(),
  getColumns: vi.fn(),
  importTableFile: vi.fn(),
  previewTableImportCreateSql: vi.fn(),
  cancelTableImport: vi.fn(),
}));
vi.mock("@/lib/backend/api", () => ({
  ...backend,
  listSchemas: async () => ["public"],
  listTables: async () => [{ name: "customers" }],
  listDataTypes: async () => [],
  previewTableImportFile: async () => ({
    fileName: "incoming.csv",
    filePath: "/fixtures/incoming.csv",
    fileType: "csv",
    sizeBytes: 5,
    columns: ["id"],
    rows: [[1]],
    totalRows: 1,
    sourceFingerprint: "incoming",
  }),
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    getConfig: backend.getConfig,
    ensureConnected: async () => {},
    invalidateMetadataCache: () => {},
    refreshObjectListTreeNode: async () => {},
    connectedIds: new Set(),
  }),
}));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({}) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: backend.settings }) }));
vi.mock("@/lib/database/readOnlyWriteAccess", () => ({ ensureReadOnlyWriteAccess: async () => true }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: () => {} }) }));

let app: App | undefined;
let host: HTMLElement | undefined;

function dialog() {
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

function buttons(label: string) {
  return Array.from(dialog()?.querySelectorAll("button") ?? []).filter((button) => button.textContent?.trim() === label);
}

async function click(label: string) {
  await vi.waitFor(() => {
    expect(buttons(label)).toHaveLength(1);
    expect(buttons(label)[0]!.disabled).toBe(false);
  });
  buttons(label)[0]!.click();
}

async function mountWizard(prefillTable?: string, prefillSchema = "public") {
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render: () => h(TableImportDialog, { open: true, prefillConnectionId: "db", prefillDatabase: "test", prefillSchema, prefillTable }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);
  await vi.waitFor(() => expect(dialog()?.querySelector('input[type="file"]')).toBeInstanceOf(HTMLInputElement));
}

function selectFile(filename = "incoming.csv") {
  const input = dialog()!.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [new File(["id\n1\n"], filename)] });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function openWithCsv(prefillTable?: string, schema?: string) {
  await mountWizard(prefillTable, schema);
  selectFile();
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("1 rows, 1 columns"));
}

beforeEach(() => {
  localStorage.clear();
  backend.settings.globalDateTimeImportFormat = "";
  vi.resetAllMocks();
  backend.getConfig.mockReturnValue({ id: "db", name: "Local", db_type: "postgres" });
  backend.getColumns.mockResolvedValue([{ name: "id", data_type: "integer", is_nullable: false, is_primary_key: true }]);
  backend.cancelTableImport.mockResolvedValue(undefined);
});

afterEach(() => {
  app?.unmount();
  host?.remove();
  app = undefined;
  host = undefined;
});

const scope = taskTemplateStorageKey("db", "test");

async function saveTask(schema = "public") {
  backend.settings.globalDateTimeImportFormat = "yyyy-MM-dd";
  await openWithCsv("customers", schema);
  await click("Next");
  await click("Next");
  await click("Save as template");
  await vi.waitFor(() => expect(dialog()?.querySelector("[data-save-task] input")).toBeTruthy());
  const batchSize = dialog()!.querySelector<HTMLInputElement>('input[type="number"]')!;
  batchSize.value = "301";
  batchSize.dispatchEvent(new Event("input", { bubbles: true }));
  const name = dialog()!.querySelector<HTMLInputElement>("[data-save-task] input")!;
  name.value = "Orders";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  await click("Save");
  await vi.waitFor(() => expect(readImportTaskTemplates(scope)).toHaveLength(1));
  app?.unmount();
  host?.remove();
  backend.settings.globalDateTimeImportFormat = "";
}

async function chooseTask(name = "Orders", table = "customers") {
  await mountWizard(table || undefined);
  const select = dialog()!.querySelector<HTMLSelectElement>("#table-task-template")!;
  select.value = name;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(buttons("Rename")).toHaveLength(1));
}

describe("TableImportDialog task templates", () => {
  it("reopens a MySQL table template with an empty schema under its resolved database", async () => {
    backend.getConfig.mockReturnValue({ id: "db", name: "Local", db_type: "mysql" });
    await saveTask("");
    expect(readImportTaskTemplates(scope)[0]?.schema).toBe("test");
    await mountWizard("customers", "");
    await vi.waitFor(() => expect(dialog()?.querySelector("#table-task-template")?.textContent).toContain("Orders"));
    expect(backend.importTableFile).not.toHaveBeenCalled();
  });

  it.each(["skip", "updateExisting"] as const)("rejects a saved %s policy when the current dialect cannot apply it", async (conflictPolicy) => {
    await saveTask();
    const [template] = readImportTaskTemplates(scope);
    expect(writeImportTaskTemplates(scope, [{ ...template!, conflictPolicy, mode: "truncate" }])).toBe(true);
    backend.getConfig.mockReturnValue({ id: "db", name: "Local", db_type: "oracle" });
    await chooseTask();
    selectFile();
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("do not match the template"));
    expect(buttons("Start Import")).toHaveLength(0);
    expect(backend.importTableFile).not.toHaveBeenCalled();
  });

  it("saves a complete configuration without file data and reuses it only after a new selection", async () => {
    await saveTask();
    const [template] = readImportTaskTemplates(scope);
    expect(template).toMatchObject({ schema: "public", batchSize: 301, dateTimeFormat: "yyyy-MM-dd", tasks: [{ tableName: "customers", columnMapping: { id: "id" }, format: "csv" }] });
    expect(localStorage.getItem(scope)).not.toContain("incoming");
    expect(readImportTaskTemplates(taskTemplateStorageKey("other", "test"))).toEqual([]);
    expect(readImportTaskTemplates(taskTemplateStorageKey("db", "other"))).toEqual([]);
    expect(writeImportTaskTemplates(scope, [{ ...template!, mode: "truncate", encoding: "utf8", continueOnError: true }])).toBe(true);
    await chooseTask();
    expect(backend.importTableFile).not.toHaveBeenCalled();
    selectFile("another.csv");
    await vi.waitFor(() => expect(buttons("Start Import")).toHaveLength(1));
    expect(backend.importTableFile).not.toHaveBeenCalled();
    backend.importTableFile.mockImplementation(async ({ importId }: TableImportRequest) => ({ importId, rowsImported: 1, totalRows: 1, elapsedMs: 10 }));
    await click("Start Import");
    await vi.waitFor(() => expect(backend.importTableFile).toHaveBeenCalledOnce());
    expect(backend.importTableFile.mock.calls[0]?.[0]).toMatchObject({ table: "customers", mode: "truncate", batchSize: 301, dateTimeFormat: "yyyy-MM-dd", continueOnError: true, parseOptions: { encoding: "utf8" }, mappings: [{ sourceColumn: "id", targetColumn: "id" }] });
  });

  it("rejects stale columns instead of silently remapping a destructive task", async () => {
    await saveTask();
    const [template] = readImportTaskTemplates(scope);
    template!.tasks[0]!.columns = ["gone"];
    template!.mode = "truncate";
    expect(writeImportTaskTemplates(scope, [template!])).toBe(true);
    await chooseTask();
    selectFile();
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("do not match the template"));
    expect(buttons("Start Import")).toHaveLength(0);
    expect(backend.importTableFile).not.toHaveBeenCalled();
  });

  it("restores sheet-specific mappings, data types and task selection for new Excel files", async () => {
    await saveTask();
    const [template] = readImportTaskTemplates(scope);
    const tasks = ["North", "South", "West"].map((sheetName, index) => ({ ...template!.tasks[0]!, format: "excel" as const, tableName: "data_" + index, sheetName, selected: index !== 1, columnMapping: { id: "customer_id" }, columnDataTypes: { id: "BIGINT" } }));
    expect(writeImportTaskTemplates(scope, [{ ...template!, targetMode: "create", tasks }])).toBe(true);
    await chooseTask("Orders", "");
    selectFile("report.xlsx");
    await vi.waitFor(() => expect(buttons("Start Import")).toHaveLength(1));
    backend.importTableFile.mockImplementation(async ({ importId }: TableImportRequest) => ({ importId, rowsImported: 1, totalRows: 1, elapsedMs: 10 }));
    await click("Start Import");
    await vi.waitFor(() => expect(backend.importTableFile).toHaveBeenCalledTimes(2));
    expect(backend.importTableFile.mock.calls[0]?.[0]).toMatchObject({ table: "data_0", createTable: true, sourceFormat: "excel", parseOptions: { sheetName: "North" }, mappings: [{ targetColumn: "customer_id", targetDataType: "BIGINT" }] });
    expect(backend.importTableFile.mock.calls[1]?.[0]).toMatchObject({ table: "data_2", parseOptions: { sheetName: "West" } });
  });

  it("rejects a removed destination field and ignores corrupt stored settings", async () => {
    localStorage.setItem(scope, "[null,{}]");
    expect(readImportTaskTemplates(scope)).toEqual([]);
    await saveTask();
    backend.getColumns.mockResolvedValue([{ name: "changed", data_type: "integer" }]);
    await chooseTask();
    selectFile();
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("do not match the template"));
    expect(backend.importTableFile).not.toHaveBeenCalled();
  });

  it("supports management and does not overwrite existing names", async () => {
    await saveTask();
    const [template] = readImportTaskTemplates(scope);
    expect(writeImportTaskTemplates(scope, [template!, { ...template!, name: "orders" }])).toBe(false);
    await chooseTask();
    await click("Rename");
    await vi.waitFor(() => expect(dialog()?.querySelector("[data-task-manager] input")).toBeTruthy());
    const input = dialog()!.querySelector<HTMLInputElement>("[data-task-manager] input")!;
    input.value = "December";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click("Save");
    await vi.waitFor(() => expect(readImportTaskTemplates(scope)[0]?.name).toBe("December"));
    await click("Delete template");
    expect(readImportTaskTemplates(scope)).toEqual([]);
  });
});
