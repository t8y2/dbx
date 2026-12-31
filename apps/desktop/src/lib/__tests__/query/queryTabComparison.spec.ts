import { describe, expect, it, vi } from "vitest";
import { dataGridColumnLayoutScopeKey, saveDataGridColumnLayout } from "@/lib/dataGrid/dataGridColumnLayoutStorage";
import { canCompareQueryTab, compareLoadedRows, comparableQueryColumns } from "@/lib/query/queryTabComparison";
import type { QueryResult } from "@/types/database";

function result(columns: string[], rows: QueryResult["rows"]): QueryResult {
  return { columns, rows, affected_rows: 0, execution_time_ms: 1 };
}

describe("compareLoadedRows", () => {
  const a = result(
    ["id", "name"],
    [
      [1, "甲"],
      [1, "甲"],
      [2, null],
      [3, ""],
    ],
  );
  const b = result(
    ["name", "id"],
    [
      ["", 3],
      ["甲", 1],
      ["", 2],
      ["乙", 4],
    ],
  );
  it("aligns selected fields in SQL results by label, ignoring order but counting duplicates", () => {
    expect(compareLoadedRows(a, b, [0, 1], [1, 0])).toEqual({ matched: 2, leftOnly: 2, rightOnly: 2 });
    expect(compareLoadedRows(a, b, [0], [1])).toEqual({ matched: 3, leftOnly: 1, rightOnly: 1 });
  });

  it("compares typed values without confusing delimiters, nulls or large integer strings", () => {
    const left = result(
      ["a", "b"],
      [
        ["1|2", "3"],
        ["9007199254740993", null],
        ["1", ""],
      ],
    );
    const right = result(
      ["a", "b"],
      [
        ["1", "2|3"],
        ["9007199254740992", null],
        [1, ""],
      ],
    );
    expect(compareLoadedRows(left, right, [0, 1], [0, 1])).toEqual({ matched: 0, leftOnly: 3, rightOnly: 3 });
    expect(compareLoadedRows(a, result(["id"], []), [0], [0])).toEqual({ matched: 0, leftOnly: 4, rightOnly: 0 });
  });

  it("skips ambiguous, hidden, preview-only and masked columns", () => {
    const page = result(["name", "id", "id", "hidden", "secret", "large", "visible"], []);
    page.hidden_column_indexes = [3];
    page.local_hidden_column_keys = ["name\u00000"];
    page.large_value_cells = [{ row_index: 0, column_index: 5, original_bytes: 100 }];
    expect([...comparableQueryColumns(page, { querySourceColumns: page.columns, tableMeta: { tableName: "orders", columns: [], primaryKeys: [] } }, { connectionId: "c" }, new Set(["c::::::orders::secret"]))]).toEqual([["visible", 6]]);
  });
});

it("rejects missing cells, non-finite values, unsafe integers and oversized results", () => {
  const indexes = [0];
  const a = result(["n"], [[1]]);
  for (const rows of [[[]], [[NaN]], [[Number.MAX_SAFE_INTEGER + 1]], [["a".repeat(8 * 1024 * 1024 + 1)]], Array(100_000).fill([1])]) {
    expect(compareLoadedRows(a, result(["n"], rows), indexes, indexes)).toBeUndefined();
  }
  expect(compareLoadedRows(a, a, indexes, indexes)).toEqual({ matched: 1, leftOnly: 0, rightOnly: 0 });
});

it("does not choose a duplicate label when one copy is hidden or rely on a lossy display value", () => {
  const page = result(["id", "id", "shape", "bytes", "value", "visible"], []);
  page.hidden_column_indexes = [0];
  page.spatial_columns = [{ column_index: 2, srid: 0 }];
  page.raw_blob_cells = [{ column_index: 3, row_index: 0, hex: "00" }];
  page.raw_key_cells = [{ column_index: 4, row_index: 0, value: "original" }];
  expect([...comparableQueryColumns(page, {}, { connectionId: "c" }, new Set())]).toEqual([["visible", 5]]);
});

it("honors alias masks even when only the original field is in the single-table mapping", () => {
  const page = result(["contact", "id"], []);
  const tab = { querySourceColumns: ["phone", "id"], tableMeta: { tableName: "users", columns: [], primaryKeys: [] } };
  const scope = { connectionId: "c", database: "d", databaseType: "mysql" as const };
  for (const key of ["c::d::::users::contact", "c::d::d::users::phone"]) {
    expect([...comparableQueryColumns(page, tab, scope, new Set([key]))]).toEqual([["id", 1]]);
  }
});

it("reads saved visibility before a legacy snapshot and excludes physical locators", () => {
  const page = result(["id", "region", "__DBX_ROWID"], []);
  const tableMeta = { tableName: "orders", tableType: "BASE TABLE", columns: [], primaryKeys: [] };
  const scope = { connectionId: "c", database: "d", databaseType: "postgres" as const };
  page.local_hidden_column_keys = ["id\u00000"];
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) });
  try {
    const key = dataGridColumnLayoutScopeKey({ ...scope, columns: page.columns, context: "results", tableName: "orders" });
    saveDataGridColumnLayout(key, { orderKeys: [], hiddenKeys: ["region\u00000"] });
    expect([...comparableQueryColumns(page, { tableMeta }, scope, new Set())]).toEqual([["id", 0]]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("excludes projected Neo4j nodes and retained single-connection runs after a switch", () => {
  const page = result(["n"], [["same label"]]);
  const run = { id: "retained", title: "result", connectionId: "a", sequence: 1, sql: "select 1", createdAt: 1 };
  const tab = { mode: "query" as const, isExecuting: false, connectionId: "b", result: page, resultRuns: [run], activeResultRunId: run.id };
  expect(canCompareQueryTab(tab)).toBe(false);
  tab.connectionId = "a";
  expect(canCompareQueryTab(tab)).toBe(true);
  page.neo4j_node_cells = [{ row_index: 0, column_index: 0, properties: [] }];
  expect(canCompareQueryTab(tab)).toBe(false);
});

it("requires a result-owned target before comparing an ambiguously attributed retained result", () => {
  const page = result(["id"], [[1]]);
  page.sourceStatementAmbiguous = true;
  const run = { id: "retained", title: "result", connectionId: "c", sequence: 1, sql: "select 1", createdAt: 1 };
  const tab = { mode: "query" as const, isExecuting: false, connectionId: "c", result: page, resultRuns: [run], activeResultRunId: run.id };

  expect(canCompareQueryTab(tab)).toBe(false);
  page.sourceExecutionTarget = { connectionId: "c", database: "reporting" };
  expect(canCompareQueryTab(tab)).toBe(true);
});

it("does not exclude a same-named column masked only in another database", () => {
  const page = result(["phone"], []);
  const tab = { querySourceColumns: ["phone"], tableMeta: { tableName: "users", columns: [], primaryKeys: [] } };
  expect([...comparableQueryColumns(page, tab, { connectionId: "c", database: "public_demo", databaseType: "mysql" }, new Set(["c::other::::users::phone"]))]).toEqual([["phone", 0]]);
});
