// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, type App } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import type { TableImportProgress, TableImportRequest, TableImportSummary } from "@/lib/backend/api";
import TableImportDialog from "../TableImportDialog.vue";

const backend = vi.hoisted(() => ({
  getConfig: vi.fn(),
  getColumns: vi.fn(),
  getSqlServerColumnMetadata: vi.fn(),
  importTableFile: vi.fn(),
  previewTableImportCreateSql: vi.fn(),
  cancelTableImport: vi.fn(),
  previewTableImportFile: vi.fn(async (file: File, options: { sourceFormat?: string; parseOptions?: { decodeFormulaGuard?: boolean } }) => ({
    fileName: file.name,
    filePath: `/fixtures/${file.name}`,
    fileType: options.sourceFormat ?? (file.name.endsWith(".sql") ? "sql" : "csv"),
    sizeBytes: 5,
    columns: [file.name.startsWith("guarded") ? (options.parseOptions?.decodeFormulaGuard ? "=id" : "'=id") : "id"],
    rows: [[options.sourceFormat === "excel" ? "男" : 1]],
    totalRows: 1,
    sourceFingerprint: file.name,
  })),
}));
vi.mock("@/lib/backend/api", () => ({
  ...backend,
  listSchemas: async () => ["public"],
  listTables: async () => [{ name: "customers" }],
  listDataTypes: async () => [],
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
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: {} }) }));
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

async function openWithCsv(prefillTable?: string, filename: string | string[] = "incoming.csv") {
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render: () => h(TableImportDialog, { open: true, prefillConnectionId: "db", prefillDatabase: "test", prefillSchema: "public", prefillTable }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);
  await vi.waitFor(() => expect(dialog()?.querySelector('input[type="file"]')).toBeInstanceOf(HTMLInputElement));
  const input = dialog()!.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [filename].flat().map((name) => new File(["id\n1\n"], name)) });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("1 rows, 1 columns"));
}

async function fillExcelRule(index: number, replacement: string) {
  await vi.waitFor(() => expect(dialog()?.querySelectorAll("[data-excel-rule]")).toHaveLength(index + 1));
  const inputs = dialog()!.querySelectorAll("[data-excel-rule]")[index]!.querySelectorAll("input");
  ["男", replacement].forEach((value, i) => {
    inputs[i]!.value = value;
    inputs[i]!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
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

describe("TableImportDialog", () => {
  it("previews and submits Excel substitutions, blocking incomplete and duplicate keys", async () => {
    backend.importTableFile.mockImplementation(async ({ importId }: TableImportRequest) => ({ importId, rowsImported: 1, totalRows: 1, elapsedMs: 10 }));
    await openWithCsv("customers", "incoming.xlsx");
    await click("Next");
    await click("Add value mapping");
    await vi.waitFor(() => expect(buttons("Next")[0]?.disabled).toBe(true));
    await fillExcelRule(0, "1");
    await vi.waitFor(() => expect(dialog()?.querySelector("tbody td span")?.textContent?.trim()).toBe("1"));
    await click("Add value mapping");
    await fillExcelRule(1, "1");
    await vi.waitFor(() => expect(buttons("Next")[0]?.disabled).toBe(true));
    dialog()!.querySelectorAll("[data-excel-rule]")[1]!.querySelector("button")!.click();
    await click("Next");
    await click("Start Import");
    await vi.waitFor(() => expect(backend.importTableFile).toHaveBeenCalledOnce());
    expect(backend.importTableFile.mock.calls[0]?.[0].parseOptions.excelValueMaps).toEqual({ id: { 男: "1" } });
  });

  it("keeps Excel value mappings isolated when switching and submitting batch tasks", async () => {
    backend.importTableFile.mockImplementation(async ({ importId }: TableImportRequest) => ({ importId, rowsImported: 1, totalRows: 1, elapsedMs: 10 }));
    await openWithCsv(undefined, ["first.xlsx", "second.xlsx"]);
    await click("Next");
    await click("Add value mapping");
    await fillExcelRule(0, "1");
    await click("second");
    await vi.waitFor(() => expect(dialog()?.querySelector("[data-excel-rule]")).toBeNull());
    await click("Add value mapping");
    await fillExcelRule(0, "2");
    await click("first");
    await vi.waitFor(() => expect(dialog()?.querySelectorAll<HTMLInputElement>("[data-excel-rule] input")[1]?.value).toBe("1"));
    await click("Next");
    await click("Start Import");
    await vi.waitFor(() => expect(backend.importTableFile).toHaveBeenCalledTimes(2));
    expect(backend.importTableFile.mock.calls.map(([request]) => [request.table, request.parseOptions.excelValueMaps])).toEqual([
      ["first", { id: { 男: "1" } }],
      ["second", { id: { 男: "2" } }],
    ]);
  });

  it("downloads the terminal failure report without copying source rows or retrying the import", async () => {
    const failure = { table: "订单", row: 7, error: 'invalid "value"\nsecond line', sourceValue: "private" };
    backend.importTableFile.mockImplementation(async ({ importId }: TableImportRequest) => ({ importId, rowsImported: 3, totalRows: 1005, elapsedMs: 10, rowsFailed: 1002, failures: [failure], failuresTruncated: true }));
    await openWithCsv("customers");
    await click("Next");
    await click("Next");
    await click("Start Import");
    await vi.waitFor(() => expect(buttons("Done")).toHaveLength(1));

    const blobUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:report");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      await click("Export JSON");
      await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
      expect(download.mock.contexts[0]?.download).toMatch(/\.json$/);
      const file = blobUrl.mock.calls[0]![0] as Blob;
      expect(JSON.parse(await file.text())).toEqual({
        status: "done",
        rowsImported: 3,
        rowsFailed: 1002,
        failuresTruncated: true,
        failures: [{ table: "订单", row: 7, error: failure.error }],
      });
      expect(revoke).toHaveBeenCalledWith("blob:report");
      expect(backend.importTableFile).toHaveBeenCalledOnce();
    } finally {
      download.mockRestore();
      revoke.mockRestore();
      blobUrl.mockRestore();
    }
  });

  it.each(["cancelled", "error"] as const)("preserves the last failed rows on %s but does not offer a report while running", async (status) => {
    const pending = Promise.withResolvers<TableImportSummary>();
    const failures = [{ table: "customers", row: 3, error: "duplicate" }];
    backend.importTableFile.mockImplementation(({ importId }: TableImportRequest, progress: (value: TableImportProgress) => void) => {
      progress({ importId, status: "running", rowsImported: 2, rowsFailed: 1, failures, totalRows: 7, elapsedMs: 20 });
      return pending.promise;
    });
    await openWithCsv("customers");
    await click("Next");
    await click("Next");
    await click("Start Import");
    await vi.waitFor(() => expect(backend.importTableFile).toHaveBeenCalledOnce());
    expect(buttons("Export JSON")).toHaveLength(0);
    const [request, progress] = backend.importTableFile.mock.calls[0]!;
    progress({ importId: request.importId, status, rowsImported: 2, rowsFailed: 1, failures, totalRows: 7, elapsedMs: 30 });
    pending.reject(new Error(status));
    await vi.waitFor(() => expect(buttons("Export JSON")).toHaveLength(1));
    expect(dialog()?.textContent).toContain("duplicate");
    expect(backend.importTableFile).toHaveBeenCalledOnce();
  });

  it.each([
    ["mysql", undefined, 10_000],
    ["mysql", "mysql", 10_000],
    ["mysql", "mariadb", 10_000],
    ["mysql", "oceanbase", 10_000],
    ["saphana", undefined, 10_000],
    ["postgres", undefined, 5_000],
    ["mysql", "tidb", 500],
    ["oceanbase-oracle", undefined, 500],
  ] as const)("shows and submits the import default for %s / %s", async (dbType, profile, expected) => {
    backend.getConfig.mockReturnValue({ id: "db", name: "Local", db_type: dbType, driver_profile: profile });
    backend.importTableFile.mockImplementation(async ({ importId }: TableImportRequest) => ({ importId, rowsImported: 1, totalRows: 1, elapsedMs: 10 }));
    await openWithCsv("customers");
    await click("Next");
    await click("Next");
    await vi.waitFor(() => expect(dialog()?.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe(String(expected)));
    await click("Start Import");
    await vi.waitFor(() => expect(buttons("Done")).toHaveLength(1));
    expect(buttons("Export JSON")).toHaveLength(0);
    expect(backend.importTableFile.mock.calls[0]?.[0].batchSize).toBe(expected);
  });

  it.each([
    ["mysql", "500", 500],
    ["mysql", "", 10_000],
    ["saphana", "1000", 1_000],
    ["postgres", "200", 200],
    ["postgres", "", 5_000],
  ] as const)("resolves the edited %s batch size %s", async (dbType, value, expected) => {
    backend.getConfig.mockReturnValue({ id: "db", name: "Local", db_type: dbType });
    backend.importTableFile.mockImplementation(async ({ importId }: TableImportRequest) => ({ importId, rowsImported: 1, totalRows: 1, elapsedMs: 10 }));
    await openWithCsv("customers");
    await click("Next");
    await click("Next");
    await vi.waitFor(() => expect(buttons("Start Import")).toHaveLength(1));
    const input = dialog()!.querySelector<HTMLInputElement>('input[type="number"]')!;
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click("Start Import");
    await vi.waitFor(() => expect(buttons("Done")).toHaveLength(1));
    expect(backend.importTableFile.mock.calls[0]?.[0].batchSize).toBe(expected);
  });

  it("imports into the selected table by default and shows only the active Cancel action", async () => {
    const pending = Promise.withResolvers<TableImportSummary>();
    backend.importTableFile.mockReturnValue(pending.promise);
    await openWithCsv("customers");
    await click("Next");
    await click("Next");
    await click("Start Import");

    await vi.waitFor(() => expect(backend.importTableFile).toHaveBeenCalledOnce());
    const request: TableImportRequest = backend.importTableFile.mock.calls[0]![0];
    expect(request).toMatchObject({ table: "customers", createTable: false, batchSize: 5_000, mappings: [{ sourceColumn: "id", targetColumn: "id" }] });
    await click("Cancel");
    expect(backend.cancelTableImport).toHaveBeenCalledWith(request.importId);
    await vi.waitFor(() => {
      expect(buttons("Cancel")).toHaveLength(1);
      expect(buttons("Cancel")[0]!.disabled).toBe(true);
    });

    pending.resolve({ importId: request.importId, rowsImported: 1, totalRows: 1, elapsedMs: 10 });
    await vi.waitFor(() => expect(buttons("Done")).toHaveLength(1));
  });

  it("reloads delimited previews for the formula guard without reloading SQL sources", async () => {
    backend.getColumns.mockResolvedValue([]);
    backend.importTableFile.mockImplementation(async ({ importId }: TableImportRequest) => ({ importId, rowsImported: 1, totalRows: 1, elapsedMs: 10 }));
    await openWithCsv(undefined, ["guarded_a.csv", "guarded_b.csv", "legacy.sql"]);
    const option = Array.from(dialog()!.querySelectorAll("label")).find((label) => label.textContent?.includes(en.tableImport.decodeFormulaGuard))!;
    option.querySelector("input")!.click();
    await vi.waitFor(() => expect(backend.previewTableImportFile).toHaveBeenCalledTimes(5));
    await click("Next");
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("=id"));
    await click("Next");
    await click("Start Import");
    await vi.waitFor(() => expect(backend.importTableFile).toHaveBeenCalledTimes(3));
    expect(backend.previewTableImportFile.mock.calls.map(([file]) => file.name)).toEqual(["guarded_a.csv", "guarded_b.csv", "legacy.sql", "guarded_a.csv", "guarded_b.csv"]);
    for (const [request] of backend.importTableFile.mock.calls) {
      const isSql = request.sourceFormat === "sql";
      expect(request.parseOptions.decodeFormulaGuard).toBe(isSql ? undefined : true);
      expect(request.mappings.map((mapping: { sourceColumn: string }) => mapping.sourceColumn)).toEqual([isSql ? "id" : "=id"]);
    }
  });

  it("creates a table from the file when opened from the database", async () => {
    backend.importTableFile.mockImplementation(async ({ importId }: TableImportRequest): Promise<TableImportSummary> => ({ importId, rowsImported: 1, totalRows: 1, elapsedMs: 10 }));
    backend.previewTableImportCreateSql.mockResolvedValue("CREATE TABLE incoming (id integer)");
    await openWithCsv();
    await click("Next");
    await click("Next");
    await click("Preview CREATE TABLE SQL");
    await vi.waitFor(() => expect(backend.previewTableImportCreateSql).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "db", database: "test", schema: "public", table: "incoming" })));
    await click("Start Import");
    await vi.waitFor(() => expect(buttons("Done")).toHaveLength(1));
    expect(backend.importTableFile.mock.calls[0]?.[0]).toMatchObject({ database: "test", table: "incoming", createTable: true, batchSize: 5_000 });
  });

  it("does not ask for the columns SQL Server fills itself", async () => {
    backend.getConfig.mockReturnValue({ id: "db", name: "Local", db_type: "sqlserver" });
    backend.getSqlServerColumnMetadata.mockResolvedValue([
      { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
      { name: "serial_no", data_type: "int", is_nullable: false, extra: "identity(1,1)" },
      { name: "version", data_type: "timestamp", is_nullable: false },
      { name: "total", data_type: "int", is_nullable: false, extra: "computed" },
      { name: "valid_from", data_type: "datetime2", is_nullable: false, is_hidden: true, generated_always_type: 1 },
      { name: "valid_to", data_type: "datetime2", is_nullable: false, generated_always_type: 2 },
      { name: "name", data_type: "nvarchar", is_nullable: false },
    ]);
    await openWithCsv("customers");
    await click("Next");
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("Required target columns are not mapped: name"));
    const warning = [...(dialog()?.querySelectorAll("span") ?? [])].find((span) => span.textContent?.startsWith("Required target columns are not mapped:"));
    expect(warning?.textContent).toBe("Required target columns are not mapped: name");
  });
});
