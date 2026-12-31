// @vitest-environment happy-dom
import { createApp, h, nextTick, type App } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { createPinia } from "pinia";
import { useQueryStore } from "@/stores/queryStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { buildColumnFormatterKey } from "@/lib/dataGrid/columnFormatter";
import { formatColumnNamesForCopy } from "@/lib/dataGrid/dataGridColumnNameCopy";
import { extractorUnavailableForDatabase } from "@/lib/dataGrid/dataGridCopyExtractor";
import type { ConnectionConfig, DatabaseType, QueryResult } from "@/types/database";
import type { ResultItem } from "../resultSetNavigator";
import ResultSetComparisonDialog from "../ResultSetComparisonDialog.vue";

const grid = vi.hoisted(() => vi.fn());
vi.mock("vue-virtual-scroller", () => ({ RecycleScroller: { template: "<div data-comparison-list />" } }));
vi.mock("../ResultSetComparisonGrid.vue", () => ({ default: {} }));
vi.mock("@/components/grid/DataGrid.vue", () => ({
  default: {
    props: ["connectionId", "databaseType", "database", "schema", "sql", "tableMeta", "hasUniqueQueryInsertTarget", "result", "editable", "databaseSortEnabled", "loadAllRowsEnabled", "paginationEnabled"],
    setup(props: Record<string, unknown>) {
      grid(props);
      return () => null;
    },
  },
}));

function item(index: number, result: Partial<QueryResult>): ResultItem {
  return { index, n: index + 1, incomplete: !!result.has_more, label: "orders", labelTruncated: false, result: { columns: ["id"], rows: [], affected_rows: 0, execution_time_ms: 1, ...result } };
}

let app: App;
let host: HTMLDivElement;
async function mount(items: ResultItem[], databaseType?: DatabaseType) {
  host = document.body.appendChild(document.createElement("div"));
  app = createApp({ render: () => h(ResultSetComparisonDialog, { open: true, tabId: "one", items, databaseType, connectionId: "primary", database: "sales", schema: "reporting" }) });
  app.use(createPinia()).use(i18n).mount(host);
  await nextTick();
  return document.querySelector<HTMLButtonElement>("button[data-merge-comparison]");
}
afterEach(() => {
  app.unmount();
  host.remove();
  grid.mockClear();
});

it("merges only on request, identifies duplicate source names and leaves the original results intact", async () => {
  const a = item(0, { columns: ["id", "value", "private"], rows: [[1, "东", "hidden"]], hidden_column_indexes: [2], has_more: true });
  const b = item(1, { columns: ["value", "id", "value"], rows: [["西", 2, "extra"]] });
  const button = await mount([a, b]);
  expect(grid).not.toHaveBeenCalled();
  expect(button).not.toBeNull();
  button!.click();
  await nextTick();
  const props = grid.mock.calls[0]![0];
  expect(props).toMatchObject({ editable: false, databaseSortEnabled: false, loadAllRowsEnabled: false, paginationEnabled: false });
  expect(props.result.columns).toEqual([i18n.global.t("multiDbExecute.mergedSourceColumn"), "id", "value", "value"]);
  expect(props.result.rows).toEqual([
    [`${i18n.global.t("tabs.resultN", { n: 1 })} · orders`, 1, "东", null],
    [`${i18n.global.t("tabs.resultN", { n: 2 })} · orders`, 2, "西", "extra"],
  ]);
  expect(props.result.sourceStatement).toBeUndefined();
  expect(a.result.rows).toEqual([[1, "东", "hidden"]]);
  button!.click();
  await nextTick();
  expect(document.querySelector("[data-comparison-list]")).not.toBeNull();
});

it.each([{ execution_error: true }, { large_value_refs: ["unresolved"] }, { server_message: true }])("does not combine unavailable source values: %j", async (result) => {
  const button = await mount([item(0, { rows: [[1]] }), item(1, result)]);
  expect(button).toBeNull();
  expect(grid).not.toHaveBeenCalled();
});

it("warns about the merged preview cap without truncating either source", async () => {
  const first = item(0, { rows: Array.from({ length: 49_999 }, () => ["first"]) });
  const second = item(1, { rows: [["last visible"], ["not loaded into the preview"]] });
  const button = await mount([first, second]);
  button!.click();
  await nextTick();
  const result: QueryResult = grid.mock.calls[0]![0].result;
  expect(result.rows).toHaveLength(50_000);
  expect(result.rows.at(-1)?.[1]).toBe("last visible");
  expect(document.body.textContent).toContain(i18n.global.t("multiDbExecute.mergedTruncated", { count: 50_000 }));
  expect(second.result.rows).toHaveLength(2);
});

it.each([
  ["mysql", "`order`"],
  ["sqlserver", "[order]"],
] as const)("keeps %s quoting without inferring a writable source from the merged columns", async (databaseType, quoted) => {
  const button = await mount([item(0, { columns: ["order"], rows: [[1]] }), item(1, { columns: ["order"], rows: [[2]] })], databaseType);
  button!.click();
  await nextTick();
  const props = grid.mock.calls[0]![0];
  expect(formatColumnNamesForCopy([props.result.columns[1]], { separator: "comma", quote: true, databaseType: props.databaseType })).toBe(quoted);
  expect(props).toMatchObject({ connectionId: "primary", databaseType, database: "sales", schema: "reporting", editable: false });
  expect(props.sql).toBeUndefined();
  expect(props.tableMeta).toBeUndefined();
  expect(props.hasUniqueQueryInsertTarget).not.toBe(true);
});

it.each(["neo4j", "tdengine", "mongodb"] as const)("retains unsupported SQL extractor restrictions for %s", async (databaseType) => {
  const button = await mount([item(0, {}), item(1, {})], databaseType);
  button!.click();
  await nextTick();
  const props = grid.mock.calls[0]![0];
  expect(extractorUnavailableForDatabase("sql-deletes", props.databaseType)).toBe(true);
  expect(extractorUnavailableForDatabase("where-clause", props.databaseType)).toBe(true);
  expect(extractorUnavailableForDatabase("json", props.databaseType)).toBe(false);
});

it("passes only source-specific masked values to grid details and copy, without changing either result", async () => {
  const a = item(0, { columns: ["label", "label"], rows: [["demo-east", "public"]] });
  const b = item(1, { columns: ["label"], rows: [["demo-west"], [null]] });
  const button = await mount([a, b], "mysql");
  const key = (tableName: string) => buildColumnFormatterKey({ connectionId: "primary", database: "sales", tableName, column: "code" });
  useSettingsStore().editorSettings.columnFormatters = {
    [key("east")]: { kind: "mask", prefix: 2, suffix: 0 },
    [key("west")]: { kind: "mask", prefix: 0, suffix: 2 },
  };
  const metadata = vi.spyOn(useQueryStore(), "resolveResultMetadataForBatch").mockImplementation(async (_, result) => ({
    queryDisplaySourceColumns: result.columns.map((_, i) => ({ sourceKey: "t", sourceColumn: i ? "name" : "code", database: "sales", schema: "sales", tableName: result === a.result ? "east" : "west" })),
  }));
  button!.click();
  await vi.waitFor(() => expect(grid).toHaveBeenCalledOnce());
  expect(metadata).toHaveBeenCalledWith("one", a.result, "display");
  expect(grid.mock.calls[0]![0].result.rows.map((row: string[]) => row.slice(1))).toEqual([
    ["de*******", "public"],
    ["*******st", null],
    [null, null],
  ]);
  expect(a.result.rows[0]![0]).toBe("demo-east");
  expect(b.result.rows[0]![0]).toBe("demo-west");
});

it("never forwards raw values when masked source metadata is missing or failed", async () => {
  const button = await mount([item(0, { rows: [["private-a"]] }), item(1, { rows: [["private-b"]] })], "mysql");
  useSettingsStore().editorSettings.columnFormatters = { "primary::sales::::users::id": { kind: "mask", prefix: 0, suffix: 0 } };
  vi.spyOn(useQueryStore(), "resolveResultMetadataForBatch").mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("unavailable"));
  button!.click();
  await vi.waitFor(() => expect(grid).toHaveBeenCalledOnce());
  expect(grid.mock.calls[0]![0].result.rows.map((row: string[]) => row[1])).toEqual(["****", "****"]);
  expect(JSON.stringify(grid.mock.calls[0]![0].result)).not.toContain("private-");
});

it("recalculates the row budget after later columns widen every earlier row", async () => {
  const a = item(0, { rows: Array.from({ length: 2000 }, () => [1]) });
  const b = item(1, { columns: Array.from({ length: 498 }, (_, i) => "c" + i), rows: [[]] });
  const button = await mount([a, b]);
  button!.click();
  await nextTick();
  const result = grid.mock.calls[0]![0].result;
  expect(result.columns.length).toBe(500);
  expect(result.rows.length).toBe(1000);
  expect(result.rows[0]).toHaveLength(500);
  expect(result.truncated).toBeUndefined();
  expect(document.body.textContent).toContain(i18n.global.t("tabs.compareResultsCellLimit", { count: 500000, rows: 1000 }));
  expect(a.result.rows).toHaveLength(2000);
});

it("does not render pending or stale raw data while the mask changes", async () => {
  const button = await mount([item(0, { rows: [["sample-east"]] }), item(1, { rows: [["sample-west"]] })], "mysql");
  const settings = useSettingsStore();
  const key = buildColumnFormatterKey({ connectionId: "primary", database: "sales", tableName: "users", column: "id" });
  settings.editorSettings.columnFormatters = { [key]: { kind: "mask", prefix: 1, suffix: 0 } };
  const lookup = Promise.withResolvers<undefined>();
  const metadata = vi
    .spyOn(useQueryStore(), "resolveResultMetadataForBatch")
    .mockImplementationOnce(() => lookup.promise)
    .mockResolvedValue({ queryDisplaySourceColumns: [{ sourceKey: "u", sourceColumn: "id", tableName: "users" }] });
  button!.click();
  await nextTick();
  expect(grid).not.toHaveBeenCalled();
  expect(document.querySelector('[role="status"]')).toBeTruthy();
  button!.click();
  await nextTick();
  lookup.resolve(undefined);
  await lookup.promise;
  await nextTick();
  expect(grid).not.toHaveBeenCalled();
  settings.editorSettings.columnFormatters = { [key]: { kind: "mask", prefix: 0, suffix: 1 } };
  button!.click();
  await vi.waitFor(() => expect(grid).toHaveBeenCalledOnce());
  expect(metadata).toHaveBeenCalledTimes(3);
  expect(grid.mock.calls[0]![0].result.rows[0][1]).toBe("**********t");
});

it("does not trust a guessed table for an ambiguous statement or mask a different connection", async () => {
  const a = item(0, { sourceStatementAmbiguous: true, rows: [["private"]] });
  const b = item(1, { sourceExecutionTarget: { connectionId: "other", database: "sales" }, rows: [["public"]] });
  const button = await mount([a, b], "mysql");
  useSettingsStore().editorSettings.columnFormatters = { "primary::sales::::users::id": { kind: "mask", prefix: 0, suffix: 0 } };
  const metadata = vi.spyOn(useQueryStore(), "resolveResultMetadataForBatch");
  button!.click();
  await vi.waitFor(() => expect(grid).toHaveBeenCalledOnce());
  expect(metadata).not.toHaveBeenCalled();
  expect(grid.mock.calls[0]![0].result.rows.map((row: string[]) => row[1])).toEqual(["****", "public"]);
});

it.each(["postgres", "mysql"] as const)("applies each source dialect's formatter keys independently of the active %s result", async (activeType) => {
  const pg = activeType === "postgres" ? "primary" : "secondary";
  const my = activeType === "mysql" ? "primary" : "secondary";
  const source = (connectionId: string, value: string, index: number) => item(index, { sourceExecutionTarget: { connectionId, database: "orders" }, rows: [[value]] });
  const button = await mount([source(pg, "PG-809", 0), source(my, "MY-701", 1), source("removed", "DB-913", 2)], activeType);
  useConnectionStore().connections = [
    { id: pg, db_type: "postgres" },
    { id: my, db_type: "mysql" },
  ] as ConnectionConfig[];
  const key = (connectionId: string, schema: string) => buildColumnFormatterKey({ connectionId, database: "orders", schema, tableName: "users", column: "id" });
  useSettingsStore().editorSettings.columnFormatters = {
    [key(pg, "app")]: { kind: "mask", prefix: 0, suffix: 2 },
    [key(my, "")]: { kind: "mask", prefix: 2, suffix: 0 },
    [key("removed", "")]: { kind: "mask", prefix: 0, suffix: 0 },
  };
  vi.spyOn(useQueryStore(), "resolveResultMetadataForBatch").mockImplementation(async (_, result) => ({
    queryDisplaySourceColumns: [{ sourceKey: "u", sourceColumn: "id", tableName: "users", database: "orders", schema: result.sourceExecutionTarget?.connectionId === pg ? "app" : "orders" }],
  }));
  button!.click();
  await vi.waitFor(() => expect(grid).toHaveBeenCalledOnce());
  const result = grid.mock.calls[0]![0].result;
  expect(result.rows.map((row: string[]) => row[1])).toEqual(["****09", "MY****", "****"]);
  expect(JSON.stringify(result)).not.toMatch(/PG-809|MY-701|DB-913/);
});
