import { expect, it, vi } from "vitest";
import { resolveCapturedLegacyLargeValueCells, type LegacyLargeValueContext } from "@/lib/dataGrid/legacyLargeValueExport";

const api = vi.hoisted(() => ({
  buildDataGridContextFilterCondition: vi.fn(async ({ value }: { value: number }) => `"ID" = ${value}`),
  buildTableSelectSql: vi.fn(async () => "SELECT ID, BODY FROM APP.LOGS"),
  executeMulti: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => api);

it("达梦导出按主键匹配乱序返回的全文，不会把预览当成原文", async () => {
  const context: LegacyLargeValueContext = {
    databaseType: "dameng",
    connectionId: "dm",
    executionDatabase: "APP",
    tableMeta: { schema: "APP", tableName: "LOGS", primaryKeys: ["ID"], columns: [] },
    sourceColumns: ["ID", "BODY"],
    rows: [
      [1, "甲..."],
      [2, "乙..."],
    ],
    identifierQuote: undefined,
    serverVersion: undefined,
    includeDatabaseName: true,
    includeRowId: false,
    timeoutSecs: 10,
  };
  const read = () =>
    resolveCapturedLegacyLargeValueCells(
      context,
      [0, 1].map((sourceIndex) => ({ rowId: sourceIndex + 10, sourceIndex, columnIndex: 1, originalBytes: 0 })),
      new AbortController().signal,
      { uuid: () => "request", translate: (key) => key, translateBackendError: String },
      () => {},
    );
  api.executeMulti.mockResolvedValueOnce([
    {
      columns: ["ID", "BODY"],
      rows: [
        [2, "乙行全文"],
        [1, "甲行全文"],
      ],
    },
  ]);
  const values = await read();
  expect(values.get(10)?.get(1)).toBe("甲行全文");
  expect(values.get(11)?.get(1)).toBe("乙行全文");
  expect(api.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "dameng", schema: "APP", columns: ["ID", "BODY"], whereInput: '(("ID" = 1)) OR (("ID" = 2))' }));
  api.executeMulti.mockResolvedValueOnce([{ columns: ["ID", "BODY"], rows: [[1, "甲..."]], large_value_cells: [{ row_index: 0, column_index: 1 }] }]);
  await expect(read()).rejects.toThrow("grid.largeValueLoadFailed");
});
