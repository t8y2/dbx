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
  previewTableImportWriteSql: vi.fn(),
  onPreview: vi.fn(),
  cancelTableImport: vi.fn(),
  previewTableImportFile: vi.fn(async (file: File, options: { sourceFormat?: string; parseOptions?: { decodeFormulaGuard?: boolean } }) => {
    const override = await backend.onPreview(file, options);
    if (file.name === "bad.csv") throw new Error("invalid batch source");
    return {
      sheets: options.sourceFormat === "excel" ? ["First", "Skip", "Last"] : undefined,
      fileName: file.name,
      filePath: `/fixtures/${file.name}`,
      fileType: options.sourceFormat ?? (file.name.endsWith(".sql") ? "sql" : "csv"),
      sizeBytes: 5,
      columns: [file.name.startsWith("guarded") ? (options.parseOptions?.decodeFormulaGuard ? "=id" : "'=id") : "id"],
      rows: [[1]],
      totalRows: 1,
      sourceFingerprint: file.name,
      ...override,
    };
  }),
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

async function openWithCsv(prefillTable?: string, names = ["incoming.csv"]) {
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render: () => h(TableImportDialog, { open: true, prefillConnectionId: "db", prefillDatabase: "test", prefillSchema: "public", prefillTable }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);
  await vi.waitFor(() => expect(dialog()?.querySelector('input[type="file"]')).toBeInstanceOf(HTMLInputElement));
  const input = dialog()!.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: names.map((name) => new File(["id\n1\n"], name)) });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("1 rows, 1 columns"));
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

  it.each([[["first.csv", "skip.csv", "last.csv"]], [["many.xlsx"]]])("appends only selected inputs from %j to an existing table without creating or truncating it", async (files) => {
    backend.importTableFile.mockImplementation(async (request: TableImportRequest) => ({ importId: request.importId, rowsImported: 1, totalRows: 1, elapsedMs: 10 }));
    await openWithCsv("customers", files);
    const tasks = dialog()!.querySelectorAll<HTMLInputElement>("input[type=checkbox][aria-label]");
    expect(tasks).toHaveLength(3);
    tasks[1].click();
    await click("Next");
    await click("Next");
    await click("Start Import");
    await vi.waitFor(() => expect(backend.importTableFile).toHaveBeenCalledTimes(2));
    for (const [request] of backend.importTableFile.mock.calls) {
      expect(request).toMatchObject({ table: "customers", createTable: false, mode: "append", mappings: [{ sourceColumn: "id", targetColumn: "id" }] });
      expect(request.mappings[0]).not.toHaveProperty("targetDataType");
    }
    if (files.length === 1) expect(backend.importTableFile.mock.calls.map(([request]) => request.parseOptions.sheetName)).toEqual([null, "Last"]);
    expect(backend.previewTableImportCreateSql).not.toHaveBeenCalled();
  });

  it.each([[["a.csv", "b.csv"]], [["many.xlsx"]]])("falls back to positions when no header matches in %j", async (files) => {
    backend.getColumns.mockResolvedValue([{ name: "customer_key", data_type: "integer", is_nullable: false, is_primary_key: true }]);
    backend.importTableFile.mockImplementation(async (request: TableImportRequest) => ({ importId: request.importId, rowsImported: 1, totalRows: 1, elapsedMs: 10 }));
    await openWithCsv("customers", files);
    await click("Next");
    await click("Next");
    await click("Start Import");
    await vi.waitFor(() => expect(backend.importTableFile).toHaveBeenCalledTimes(files.length === 1 ? 3 : 2));
    for (const [request] of backend.importTableFile.mock.calls) {
      expect(request).toMatchObject({ table: "customers", createTable: false, mode: "append", mappings: [{ sourceColumn: "id", targetColumn: "customer_key" }] });
    }
  });

  it("keeps append and create separate when switching sheets in the same file", async () => {
    backend.importTableFile.mockImplementation(async (request: TableImportRequest) => ({ importId: request.importId, rowsImported: 1, totalRows: 1, elapsedMs: 10 }));
    await openWithCsv("customers", ["many.xlsx"]);
    const inputs = dialog()!.querySelectorAll<HTMLInputElement>("input[type=checkbox][aria-label]");
    const focusSheet = (i: number) => inputs[i].parentElement!.querySelector("button")!.click();
    const create = () => dialog()!.querySelector<HTMLButtonElement>('[data-testid="import-mode-create"]')!;
    focusSheet(1);
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("customers"));
    create().click();
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("→ Create table"));
    focusSheet(0);
    await vi.waitFor(() => expect(dialog()?.querySelector('[data-testid="import-mode-existing"]')?.className).toContain("border-primary"));
    await click("Next");
    await click("Next");
    await click("Start Import");
    await vi.waitFor(() => expect(backend.importTableFile).toHaveBeenCalledTimes(3));
    const requests = backend.importTableFile.mock.calls.map(([req]) => req);
    expect(requests.map((req) => req.createTable)).toEqual([false, true, false]);
    expect(requests.map((req) => req.table)).toEqual(["customers", expect.stringContaining("Skip"), "customers"]);
    expect(requests[1].mappings[0].targetDataType).toBeTruthy();
    expect(requests[2].mappings[0]).not.toHaveProperty("targetDataType");
  });

  function changeDataStart(row: number) {
    const field = Array.from(dialog()!.querySelectorAll<HTMLInputElement>('input[type="number"][min="1"]')).find((x) => x.parentElement?.textContent?.includes(en.tableImport.dataStartRow));
    expect(field).toBeDefined();
    field!.value = String(row);
    field!.dispatchEvent(new Event("input", { bubbles: true }));
  }

  it("unselects a sheet that becomes empty without selecting manually skipped sheets", async () => {
    await openWithCsv("customers", ["many.xlsx"]);
    const boxes = dialog()!.querySelectorAll<HTMLInputElement>("input[type=checkbox][aria-label]");
    boxes[1].click();
    backend.onPreview.mockResolvedValueOnce({ rows: [], totalRows: 0 });
    changeDataStart(3);
    await vi.waitFor(() => expect(boxes[0].disabled).toBe(true));
    expect(Array.from(boxes, (x) => x.checked)).toEqual([false, false, true]);
    await click("Next");
    await click("Next");
    expect(buttons("Start Import")[0]?.disabled).toBe(false);
  });

  it("keeps a failed batch reload invalid across task switches until a full retry", async () => {
    await openWithCsv("customers", ["many.xlsx"]);
    backend.onPreview.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("second sheet failed"));
    changeDataStart(3);
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("second sheet failed"));
    const boxes = dialog()!.querySelectorAll<HTMLInputElement>("input[type=checkbox][aria-label]");
    boxes[2].parentElement!.querySelector("button")!.click();
    await vi.waitFor(() => expect(buttons("Next")[0]?.disabled).toBe(true));
    changeDataStart(4);
    await click("Next");
    await click("Next");
    expect(buttons("Start Import")[0]?.disabled).toBe(false);
  });

  it("maps earlier worksheets when existing columns arrive during later previews", async () => {
    const columns = Promise.withResolvers<unknown[]>();
    backend.getColumns.mockReturnValue(columns.promise);
    backend.onPreview.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
      columns.resolve([{ name: "id", data_type: "integer", is_nullable: false, is_primary_key: true }]);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await openWithCsv("customers", ["many.xlsx"]);
    await click("Next");
    await click("Next");
    expect(buttons("Start Import")[0]?.disabled).toBe(false);
  });

  it("previews a selected worksheet after unchecking the current sheet", async () => {
    await openWithCsv("customers", ["many.xlsx"]);
    backend.previewTableImportWriteSql.mockResolvedValue({ sql: "INSERT", sampleRows: 1 });
    dialog()!.querySelector<HTMLInputElement>("input[type=checkbox][aria-label]")!.click();
    await click("Next");
    await click("Next");
    await click("Preview import SQL");
    await vi.waitFor(() => expect(backend.previewTableImportWriteSql).toHaveBeenCalledWith(expect.objectContaining({ parseOptions: expect.objectContaining({ sheetName: "Skip" }) })));
  });

  it("invalidates the previous preview when a replacement batch fails", async () => {
    await openWithCsv("customers");
    await click("Back");
    await vi.waitFor(() => expect(buttons("Back")).toHaveLength(0));
    const input = dialog()!.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: ["first.csv", "bad.csv"].map((name) => new File(["id\n1\n"], name)) });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("invalid batch source"));
    expect(buttons("Next").some((btn) => !btn.disabled)).toBe(false);
    expect(dialog()?.textContent).not.toContain("incoming.csv");
    expect(backend.importTableFile).not.toHaveBeenCalled();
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
