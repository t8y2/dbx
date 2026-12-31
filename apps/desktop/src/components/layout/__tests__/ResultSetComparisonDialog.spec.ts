// @vitest-environment happy-dom
import { createApp, h, nextTick, type App } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { formatColumnNamesForCopy } from "@/lib/dataGrid/dataGridColumnNameCopy";
import { extractorUnavailableForDatabase } from "@/lib/dataGrid/dataGridCopyExtractor";
import type { DatabaseType, QueryResult } from "@/types/database";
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
  app.use(i18n).mount(host);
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
