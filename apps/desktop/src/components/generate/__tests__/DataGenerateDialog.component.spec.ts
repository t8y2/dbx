// @vitest-environment happy-dom
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createApp, h } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import DataGenerateDialog from "../DataGenerateDialog.vue";

const { toast, listIndexes, getConfig, getColumns, getSqlServerColumnMetadata, executeQuery } = vi.hoisted(() => ({
  toast: vi.fn(),
  listIndexes: vi.fn(),
  getConfig: vi.fn(),
  getColumns: vi.fn(),
  getSqlServerColumnMetadata: vi.fn(),
  executeQuery: vi.fn(),
}));

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig, ensureConnected: async () => {} }) }));
vi.mock("@/lib/backend/api", () => ({ listSchemas: async () => ["dbo"], listTables: async () => [{ name: "items" }], getSqlServerColumnMetadata, executeQuery }));
vi.mock("@/composables/useDataGenerateSession", () => ({ getDataGenerateSession: () => null }));
vi.mock("@/lib/metadata/tableMetadataReads", () => ({ tableReads: { getColumns, listIndexes } }));

const id = { name: "id", data_type: "int", extra: "identity(1,1)" };
const code = { name: "code", data_type: "int", is_primary_key: true };

vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
beforeEach(() => {
  listIndexes.mockResolvedValue([]);
  vi.clearAllMocks();
  getConfig.mockReturnValue({ db_type: "sqlserver" });
  getColumns.mockResolvedValue([id, code]);
  getSqlServerColumnMetadata.mockResolvedValue([{ ...id, is_identity: true }, code]);
  executeQuery.mockResolvedValue({ rows: [] });
});

function mountDialog() {
  const app = createApp({ render: () => h(DataGenerateDialog, { open: true, prefillConnectionId: "sqlserver", prefillDatabase: "app", prefillTable: "items" }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
}

function button(text: string) {
  return Array.from(document.querySelectorAll("button")).find((el) => el.textContent?.trim() === text);
}

function row(name: string) {
  return Array.from(document.querySelectorAll("span")).find((el) => el.textContent?.trim() === name)!.parentElement!;
}

function checkbox(name: string) {
  return row(name).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
}

async function expandTable() {
  await vi.waitFor(() => expect(button(en.dataGenerate.nextStep)?.disabled).toBe(false));
  row("items").querySelector("button")!.click();
  await vi.waitFor(() => expect(checkbox("id")).toBeTruthy());
}

async function expectOnlyCodeInPreview() {
  await vi.waitFor(() => expect(button(en.dataGenerate.nextStep)?.disabled).toBe(false));
  button(en.dataGenerate.nextStep)!.click();
  await vi.waitFor(() => expect(button(en.dataGenerate.copySampleSql)).toBeDefined());
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  onTestFinished(() => copy.mockRestore());
  button(en.dataGenerate.copySampleSql)!.click();
  expect(copy).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO [dbo].[items] ([code]) VALUES"));
  expect(document.querySelector("thead")?.textContent).not.toContain("id");
}

it("omits SQL Server IDENTITY columns from the default preview and sample INSERT but keeps ordinary keys", async () => {
  getSqlServerColumnMetadata.mockResolvedValue([]);
  getColumns.mockResolvedValue([id, code, { name: "total", data_type: "int", extra: "computed" }]);
  mountDialog();
  await expectOnlyCodeInPreview();
});

it("excludes computed, hidden, period and rowversion columns when selecting a table", async () => {
  const columns = [
    { name: "total", data_type: "int", is_computed: true },
    { name: "internal", data_type: "int", is_hidden: true },
    { name: "valid_from", data_type: "datetime2", generated_always_type: 1 },
    { name: "valid_to", data_type: "datetime2", generated_always_type: 2 },
    { name: "rv", data_type: "rowversion" },
    { name: "ts", data_type: "TIMESTAMP" },
  ];
  getColumns.mockResolvedValue([id, code, ...columns.map(({ name, data_type }) => ({ name, data_type }))]);
  getSqlServerColumnMetadata.mockResolvedValue([{ name: "id", data_type: "int", is_identity: true }, code, ...columns]);
  mountDialog();
  await expandTable();
  expect(checkbox("items").indeterminate).toBe(false);
  for (const column of columns) expect(checkbox(column.name).disabled).toBe(true);
  await expectOnlyCodeInPreview();
});

it("cannot reselect an IDENTITY column after selecting the whole table", async () => {
  mountDialog();
  await expandTable();
  const identity = checkbox("id");
  identity.click();
  expect(identity.checked).toBe(false);
  expect(identity.disabled).toBe(true);
  checkbox("code").click();
  await vi.waitFor(() => expect(button(en.dataGenerate.nextStep)?.disabled).toBe(true));
  checkbox("code").click();
  await expectOnlyCodeInPreview();
  expect(executeQuery).not.toHaveBeenCalled();
});

it.each([
  { db_type: "sqlserver", driver_profile: "sqlserver-legacy" },
  { db_type: "jdbc", jdbc_driver_class: "com.microsoft.sqlserver.jdbc.SQLServerDriver" },
])("uses catalog flags for $db_type JDBC columns with no extra metadata", async (connection) => {
  getConfig.mockReturnValue(connection);
  getColumns.mockResolvedValue([{ ...id, extra: null }, code, { name: "total", data_type: "int" }]);
  executeQuery.mockResolvedValue({
    rows: [
      ["code", "0", "0", null, null],
      ["id", "1", "0", null, null],
      ["total", 0, 1, null, null],
    ],
  });
  mountDialog();
  await expectOnlyCodeInPreview();
  expect(getSqlServerColumnMetadata).not.toHaveBeenCalled();
  expect(executeQuery).toHaveBeenCalledTimes(1);
});

it("stops instead of guessing when a JDBC column is missing from the catalog", async () => {
  getConfig.mockReturnValue({ db_type: "sqlserver", driver_profile: "sqlserver-legacy" });
  executeQuery.mockResolvedValue({ rows: [["code", 0, 0, null, null]], truncated: true });
  mountDialog();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("[dbo].[items]"));
  expect(button(en.dataGenerate.nextStep)?.disabled).toBe(true);
});

it("disables the preview if only generated columns remain", async () => {
  getSqlServerColumnMetadata.mockResolvedValue([id, { name: "version", data_type: "timestamp" }]);
  mountDialog();
  await vi.waitFor(() => expect(checkbox("items").checked).toBe(true));
  row("items").querySelector("button")!.click();
  await vi.waitFor(() => expect(checkbox("version").disabled).toBe(true));
  expect(button(en.dataGenerate.nextStep)?.disabled).toBe(true);
});

it("does not let a saved profile put generated columns back in the INSERT", async () => {
  mountDialog();
  await expandTable();
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  const profile = {
    configs: { "dbo.items": { schema: "dbo", tableName: "items", rowCount: 2, columns: ["id", "code"].map((columnName) => ({ columnName, dataType: "int" })) } },
    checkedTables: { "dbo.items": true },
    checkedColumns: { "dbo.items.id": true, "dbo.items.code": true },
  };
  Object.defineProperty(input, "files", { value: [new File([JSON.stringify(profile)], "saved.json")] });
  input.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe("2"));
  await expectOnlyCodeInPreview();
});

it("names a saved profile in local time", async () => {
  // The suite runs in Asia/Shanghai, where this instant is already 02:47 on the next day.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T18:47:09Z") });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  onTestFinished(() => {
    vi.useRealTimers();
    click.mockRestore();
  });
  mountDialog();
  await expandTable();
  button(en.dataGenerate.saveProfile)!.click();
  expect(click.mock.contexts.map((anchor) => (anchor as HTMLAnchorElement).download)).toEqual(["items-2026-12-28T02-47-09.json"]);
});

it("keeps UUIDs and constrained text read-only and rolls back an oversized edit", async () => {
  const fields = [
    { name: "key_id", data_type: "uuid", is_primary_key: true },
    { name: "key_text", data_type: "varchar", character_maximum_length: 24 },
    { name: "note", data_type: "nvarchar", character_maximum_length: 10 },
  ];
  getColumns.mockResolvedValue(fields);
  getSqlServerColumnMetadata.mockResolvedValue(fields);
  listIndexes.mockResolvedValue([{ columns: ["key_text"], is_unique: true }]);
  mountDialog();
  await vi.waitFor(() => expect(button(en.dataGenerate.nextStep)?.disabled).toBe(false));
  const count = document.querySelector<HTMLInputElement>('input[type="number"]')!;
  count.value = "1";
  count.dispatchEvent(new Event("input"));
  button(en.dataGenerate.nextStep)!.click();
  await vi.waitFor(() => expect(document.querySelector('input[aria-label="note 1"]')).toBeTruthy());
  expect(document.querySelector('input[aria-label="key_id 1"]')).toBeNull();
  expect(document.querySelector('input[aria-label="key_text 1"]')).toBeNull();
  const input = document.querySelector<HTMLInputElement>('input[aria-label="note 1"]')!;
  const original = input.value;
  input.value = "12345678901";
  input.dispatchEvent(new Event("change"));
  expect(input.value).toBe(original);
  expect(toast).toHaveBeenCalledWith(expect.stringContaining("note"), 5000);
  input.value = "O'Neil";
  input.dispatchEvent(new Event("change"));
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  onTestFinished(() => copy.mockRestore());
  button(en.dataGenerate.copySampleSql)!.click();
  expect(copy).toHaveBeenCalledWith(expect.stringContaining("O''Neil"));
});

it.each(["native", "sqlserver-legacy"])("applies %s SQL Server catalog collations from loaded columns through editable sample SQL", async (driver) => {
  const fields = [
    { name: "note", data_type: "varchar", character_maximum_length: 10, collation: "Chinese_PRC_CI_AS" },
    { name: "memo", data_type: "varchar", character_maximum_length: 10, collation: "Latin1_General_CI_AS" },
    { name: "title", data_type: "varchar", character_maximum_length: 10, collation: "Chinese_PRC_100_CI_AS_SC_UTF8" },
    { name: "cyrillic", data_type: "varchar", character_maximum_length: 10, collation: "Cyrillic_General_CI_AS", code_page: 1251 },
    { name: "polish", data_type: "varchar", character_maximum_length: 10, collation: "SQL_Latin1_General_CP1250_CI_AS", code_page: 1250 },
    { name: "french", data_type: "varchar", character_maximum_length: 10, collation: "French_CI_AS", code_page: 1252 },
    { name: "greek", data_type: "varchar", character_maximum_length: 10, collation: "Greek_CI_AS", code_page: 1253 },
    { name: "kana", data_type: "varchar", character_maximum_length: 10, collation: "Japanese_XJIS_100_CI_AS", code_page: 932 },
  ];
  if (driver === "native") getSqlServerColumnMetadata.mockResolvedValue(fields);
  else {
    getConfig.mockReturnValue({ db_type: "sqlserver", driver_profile: driver });
    getColumns.mockResolvedValue(fields.map(({ name, data_type }) => ({ name, data_type })));
    executeQuery.mockResolvedValue({ rows: fields.map(({ name, collation, code_page }) => [name, 0, 0, null, null, collation, "10", code_page?.toString()]) });
  }
  mountDialog();
  await vi.waitFor(() => expect(button(en.dataGenerate.nextStep)?.disabled).toBe(false));
  if (driver !== "native") expect(executeQuery.mock.calls[0]?.[2]).toContain("COLLATIONPROPERTY(c.collation, 'CodePage')");
  const count = document.querySelector<HTMLInputElement>('input[type="number"]')!;
  count.value = "1";
  count.dispatchEvent(new Event("input"));
  button(en.dataGenerate.nextStep)!.click();
  await vi.waitFor(() => expect(document.querySelector('input[aria-label="note 1"]')).toBeTruthy());
  for (const [name, accepted, excess] of [
    ["note", "中文测试字", "中文测试字节"],
    ["memo", "é".repeat(10), "é".repeat(11)],
    ["title", "中文测", "中文测试"],
    ["cyrillic", "Я".repeat(10), "Я".repeat(11)],
    ["polish", "Ł".repeat(10), "Ł".repeat(11)],
    ["french", "ç".repeat(10), "ç".repeat(11)],
    ["greek", "Θ".repeat(10), "Θ".repeat(11)],
    ["kana", "ｶ".repeat(10), "ｶ".repeat(11)],
  ] as const) {
    const input = document.querySelector<HTMLInputElement>(`input[aria-label="${name} 1"]`)!;
    input.value = accepted;
    input.dispatchEvent(new Event("change"));
    expect(input.value).toBe(accepted);
    input.value = excess;
    input.dispatchEvent(new Event("change"));
    expect(input.value).toBe(accepted);
  }
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  onTestFinished(() => copy.mockRestore());
  button(en.dataGenerate.copySampleSql)!.click();
  expect(copy).toHaveBeenCalledWith(expect.stringContaining("中文测试字"));
  expect(copy).toHaveBeenCalledWith(expect.stringContaining("é".repeat(10)));
  expect(copy).toHaveBeenCalledWith(expect.stringContaining("Θ".repeat(10)));
});

it("does not generate values for generated columns of other databases", async () => {
  getConfig.mockReturnValue({ db_type: "sqlite" });
  getColumns.mockResolvedValue([code, { name: "total", data_type: "int", extra: "generated always as virtual" }]);
  mountDialog();
  await vi.waitFor(() => expect(button(en.dataGenerate.nextStep)?.disabled).toBe(false));
  row("items").querySelector("button")!.click();
  await vi.waitFor(() => expect(checkbox("total").disabled).toBe(true));
  expect(checkbox("code").disabled).toBe(false);
});
