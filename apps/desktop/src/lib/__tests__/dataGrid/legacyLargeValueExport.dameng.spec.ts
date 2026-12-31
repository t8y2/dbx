import { expect, it, vi } from "vitest";
import { chunkLegacyLargeValueRequests, resolveCapturedLegacyLargeValueCells, type LegacyLargeValueContext } from "@/lib/dataGrid/legacyLargeValueExport";

const api = vi.hoisted(() => ({
  buildDataGridContextFilterCondition: vi.fn(async ({ value }: { value: number }) => `"ID" = ${value}`),
  buildTableSelectSql: vi.fn(async () => "SELECT ID, BODY FROM APP.LOGS"),
  executeMulti: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => api);

it("达梦导出按主键匹配乱序返回的全文，不会把预览当成原文", async () => {
  const prefix = "达".repeat(511) + "🌏";
  const context: LegacyLargeValueContext = {
    databaseType: "dameng",
    connectionId: "dm",
    executionDatabase: "APP",
    tableMeta: { schema: "APP", tableName: "LOGS", primaryKeys: ["ID"], columns: [] },
    sourceColumns: ["ID", "BODY"],
    rows: [
      [1, prefix + "..."],
      [2, prefix + "..."],
    ],
    identifierQuote: undefined,
    serverVersion: undefined,
    includeDatabaseName: true,
    includeRowId: false,
    timeoutSecs: 10,
  };
  // 两行前 512 个字符相同，第二行超过 DM8 可配置的最小计算阈值 8 KiB。
  const fullValues = [prefix + "甲", prefix + "x".repeat(8 * 1024) + "乙"];
  const read = () =>
    resolveCapturedLegacyLargeValueCells(
      context,
      fullValues.map((value, sourceIndex) => ({ rowId: sourceIndex + 10, sourceIndex, columnIndex: 1, originalBytes: new TextEncoder().encode(value).byteLength })),
      new AbortController().signal,
      { uuid: () => "request", translate: (key) => key, translateBackendError: String },
      () => {},
    );
  api.executeMulti.mockResolvedValueOnce([
    {
      columns: ["ID", "BODY"],
      rows: [
        [2, fullValues[1]],
        [1, fullValues[0]],
      ],
    },
  ]);
  const values = await read();
  expect(api.executeMulti).toHaveBeenCalledOnce();
  expect(values.get(10)?.get(1)).toBe(fullValues[0]);
  expect(values.get(11)?.get(1)).toBe(fullValues[1]);
  expect(api.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "dameng", schema: "APP", columns: ["ID", "BODY"], whereInput: '(("ID" = 1)) OR (("ID" = 2))' }));
  expect(api.buildTableSelectSql).not.toHaveBeenCalledWith(expect.objectContaining({ largeValuePreviewSize: expect.any(Number) }));
  api.executeMulti.mockResolvedValueOnce([
    {
      columns: ["ID", "BODY"],
      rows: [
        [2, ""],
        [1, null],
      ],
    },
  ]);
  const cleared = await read();
  expect(cleared.get(10)?.get(1)).toBeNull();
  expect(cleared.get(11)?.get(1)).toBe("");
  api.executeMulti.mockResolvedValueOnce([{ columns: ["ID", "BODY"], rows: [[1, prefix + "..."]], large_value_cells: [{ row_index: 0, column_index: 1 }] }]);
  await expect(read()).rejects.toThrow("grid.largeValueLoadFailed");
});

it("达梦按标记字节数合并小文本，未知长度和超预算时仍分批", () => {
  const mib = 1024 * 1024;
  const requests = (sizes: number[]) => sizes.map((originalBytes, sourceIndex) => ({ rowId: sourceIndex, sourceIndex, columnIndex: 1, originalBytes }));
  const batchSizes = (sizes: number[]) => chunkLegacyLargeValueRequests(requests(sizes), "dameng").map((batch) => batch.length);

  expect(batchSizes(Array(100).fill(2048))).toEqual([100]);
  expect(batchSizes([32 * mib, 32 * mib, 2048])).toEqual([2, 1]);
  // 兼容没有长度标记的旧预览，后端将未知长度计为整批预算。
  expect(batchSizes(Array(100).fill(64 * mib))).toEqual(Array(100).fill(1));
});
