import { strict as assert } from "node:assert";
import { test } from "vitest";
import { buildDataGridColumnLookupItems, filterDataGridColumnLookupItems } from "../../apps/desktop/src/lib/dataGrid/dataGridColumnLookup.ts";
import {
  allNullColumnIndexes,
  areCellValuesEqual,
  filterColumnVisibilityOptions,
  hiddenColumnIndexesAfterHiding,
  hiddenColumnIndexesAfterInverting,
  hiddenColumnIndexesAfterShowing,
  hiddenColumnIndexesForKeys,
  hiddenColumnIndexesWithAllNullColumns,
  hiddenColumnKeysForIndexes,
  identicalValueColumnIndexes,
  invertedHiddenColumnIndexes,
  nextHiddenColumnIndexes,
  removeAutoHiddenColumnIndexes,
  visibleColumnIndexesForFilter,
} from "../../apps/desktop/src/lib/dataGrid/dataGridColumnVisibility.ts";

test("filters column visibility options by trimmed case-insensitive text", () => {
  const options = filterColumnVisibilityOptions(["id", "created_at", "CustomerName"], "  NAME ");

  assert.deepEqual(options, [{ column: "CustomerName", index: 2 }]);
});

test("filters column visibility options by column comments", () => {
  const options = filterColumnVisibilityOptions(["id", "created_at", "customer_name"], "created time", {
    commentByColumn: new Map([["created_at", "Created time"]]),
  });

  assert.deepEqual(options, [{ column: "created_at", comment: "Created time", index: 1 }]);
});

test("builds go-to column lookup items with source column comments first", () => {
  const items = buildDataGridColumnLookupItems({
    columns: ["display_name"],
    sourceColumns: ["name"],
    commentByColumn: new Map([
      ["display_name", "Alias label"],
      ["name", "Customer name"],
    ]),
  });

  assert.deepEqual(items, [{ index: 0, name: "display_name", sourceName: "name", comment: "Customer name" }]);
});

test("filters go-to column lookup items by source column and comment", () => {
  const items = buildDataGridColumnLookupItems({
    columns: ["label", "created_at"],
    sourceColumns: ["user_name", undefined],
    commentByColumn: new Map([["user_name", "Customer name"]]),
  });

  assert.deepEqual(filterDataGridColumnLookupItems(items, "user_name").map((item) => item.index), [0]);
  assert.deepEqual(filterDataGridColumnLookupItems(items, "customer").map((item) => item.index), [0]);
});

test("keeps go-to column lookup usable without metadata", () => {
  const items = buildDataGridColumnLookupItems({ columns: ["id", "display_name"] });

  assert.deepEqual(filterDataGridColumnLookupItems(items, "display"), [{ index: 1, name: "display_name" }]);
});

test("removes hidden indexes from visible columns", () => {
  const indexes = visibleColumnIndexesForFilter([0, 1, 2, 3], new Set([1, 3]));

  assert.deepEqual(indexes, [0, 2]);
});

test("round-trips manually hidden columns by stable column key", () => {
  const columnKeys = ["id\0\0", "name\0\0", "email\0\0"];
  const serialized = hiddenColumnKeysForIndexes(new Set([1, 2]), new Set([2]), columnKeys, [0, 1, 2]);

  assert.deepEqual(serialized, ["name\0\0"]);
  assert.deepEqual([...hiddenColumnIndexesForKeys(serialized, columnKeys, [0, 1, 2])], [1]);
});

test("ignores stale hidden keys and keeps one column visible", () => {
  const columnKeys = ["id\0\0", "name\0\0"];

  assert.deepEqual([...hiddenColumnIndexesForKeys(["missing\0\0", ...columnKeys], columnKeys, [0, 1])], [1]);
});

test("keeps the last visible column when toggling visibility", () => {
  const hidden = nextHiddenColumnIndexes({
    columnIndex: 0,
    hiddenIndexes: new Set([1, 2]),
    totalColumns: 3,
  });

  assert.deepEqual([...hidden].sort(), [1, 2]);
});

test("shows a hidden column again when toggled", () => {
  const hidden = nextHiddenColumnIndexes({
    columnIndex: 1,
    hiddenIndexes: new Set([1, 2]),
    totalColumns: 4,
  });

  assert.deepEqual([...hidden].sort(), [2]);
});

test("inverts hidden column indexes", () => {
  const hidden = invertedHiddenColumnIndexes([0, 1, 2, 3], new Set([1, 3]));

  assert.deepEqual([...hidden].sort(), [0, 2]);
});

test("hides a batch of columns in one step", () => {
  const hidden = hiddenColumnIndexesAfterHiding({
    columnIndexes: [1, 2],
    hiddenIndexes: new Set(),
    availableIndexes: [0, 1, 2, 3],
  });

  assert.deepEqual([...hidden].sort(), [1, 2]);
});

test("batch hiding is idempotent for duplicates and already hidden columns", () => {
  const hidden = hiddenColumnIndexesAfterHiding({
    columnIndexes: [1, 1, 2, 2],
    hiddenIndexes: new Set([2]),
    availableIndexes: [0, 1, 2, 3],
  });

  assert.deepEqual([...hidden].sort(), [1, 2]);
});

test("batch hiding ignores empty input and unavailable indexes", () => {
  const empty = hiddenColumnIndexesAfterHiding({ columnIndexes: [], hiddenIndexes: new Set([1]), availableIndexes: [0, 1, 2] });
  assert.deepEqual([...empty], [1]);

  const unavailable = hiddenColumnIndexesAfterHiding({ columnIndexes: [9], hiddenIndexes: new Set(), availableIndexes: [0, 1, 2] });
  assert.deepEqual([...unavailable], []);
});

test("batch hiding keeps the last visible column", () => {
  const noneLeft = hiddenColumnIndexesAfterHiding({
    columnIndexes: [2],
    hiddenIndexes: new Set([0, 1]),
    availableIndexes: [0, 1, 2],
  });

  assert.deepEqual([...noneLeft].sort(), [0, 1]);
});

test("batch hiding every visible column keeps the first one visible", () => {
  const hidden = hiddenColumnIndexesAfterHiding({
    columnIndexes: [0, 1, 2],
    hiddenIndexes: new Set(),
    availableIndexes: [0, 1, 2],
  });

  assert.deepEqual([...hidden].sort(), [1, 2]);
});

test("keeps one column visible when inverting all visible columns", () => {
  const hidden = invertedHiddenColumnIndexes([0, 1, 2], new Set());

  assert.deepEqual([...hidden].sort(), [1, 2]);
});

test("batch showing unhides only the requested available columns", () => {
  const hidden = hiddenColumnIndexesAfterShowing({
    columnIndexes: [1, 2, 9],
    hiddenIndexes: new Set([1, 2, 3]),
    availableIndexes: [0, 1, 2, 3],
  });

  assert.deepEqual([...hidden], [3]);
});

test("batch showing is idempotent for duplicates and already visible columns", () => {
  const duplicate = hiddenColumnIndexesAfterShowing({ columnIndexes: [0, 0], hiddenIndexes: new Set([2]), availableIndexes: [0, 1, 2] });
  assert.deepEqual([...duplicate], [2]);

  const empty = hiddenColumnIndexesAfterShowing({ columnIndexes: [], hiddenIndexes: new Set([1]), availableIndexes: [0, 1] });
  assert.deepEqual([...empty], [1]);
});

test("scoped inversion flips only the target columns", () => {
  const hidden = hiddenColumnIndexesAfterInverting({
    columnIndexes: [1, 2],
    hiddenIndexes: new Set([1, 3]),
    availableIndexes: [0, 1, 2, 3],
  });

  assert.deepEqual([...hidden].sort(), [2, 3]);
});

test("scoped inversion ignores unavailable and duplicate indexes", () => {
  const hidden = hiddenColumnIndexesAfterInverting({
    columnIndexes: [2, 2, 9],
    hiddenIndexes: new Set(),
    availableIndexes: [0, 1, 2],
  });

  assert.deepEqual([...hidden], [2]);
});

test("scoped inversion keeps one column visible", () => {
  const hidden = hiddenColumnIndexesAfterInverting({
    columnIndexes: [1],
    hiddenIndexes: new Set([0, 2]),
    availableIndexes: [0, 1, 2],
  });

  assert.deepEqual([...hidden].sort(), [0, 2]);
});

test("scoped inversion leaves non-target columns untouched", () => {
  const hidden = hiddenColumnIndexesAfterInverting({
    columnIndexes: [0, 2],
    hiddenIndexes: new Set([1, 2]),
    availableIndexes: [0, 1, 2, 3],
  });

  assert.deepEqual([...hidden].sort(), [0, 1]);
  assert.equal(hidden.has(3), false);
});

test("finds columns where every row is NULL", () => {
  const indexes = allNullColumnIndexes(
    [
      [1, null, null, "x"],
      [2, null, null, null],
    ],
    [0, 1, 2, 3],
  );

  assert.deepEqual(indexes, [1, 2]);
});

test("all-null scan handles sparse, ragged and non-candidate columns", () => {
  // 前缀多 null 但尾行非 null 的列必须被剔除；availableIndexes 之外的列不参与
  const rows = [
    [null, 1, null, null],
    [null, null, null, null],
    [null, null, 2, null],
  ];
  assert.deepEqual(allNullColumnIndexes(rows, [0, 1, 2]), [0]);
  // 不等宽行：短行缺失的单元格为 undefined ≠ null，剔除该列（与原实现一致）
  assert.deepEqual(allNullColumnIndexes([[null, null], [null]], [0, 1]), [0]);
  // 全部候选都非 null：提前收敛返回空
  assert.deepEqual(allNullColumnIndexes([[1, 2]], [0, 1]), []);
  // 乱序候选：返回顺序保持 availableIndexes 原序
  assert.deepEqual(allNullColumnIndexes([[null, 1, null]], [2, 0]), [2, 0]);
});

test("does not treat empty results as all-null columns", () => {
  assert.deepEqual(allNullColumnIndexes([], [0, 1, 2]), []);
});

test("hides all-null columns without restoring manually hidden columns", () => {
  const result = hiddenColumnIndexesWithAllNullColumns({
    availableIndexes: [0, 1, 2, 3],
    hiddenIndexes: new Set([3]),
    allNullIndexes: new Set([1, 2, 3]),
  });

  assert.deepEqual([...result.hiddenIndexes].sort(), [1, 2, 3]);
  assert.deepEqual([...result.autoHiddenIndexes].sort(), [1, 2]);
  assert.deepEqual([...removeAutoHiddenColumnIndexes(result.hiddenIndexes, result.autoHiddenIndexes)].sort(), [3]);
});

test("keeps one all-null column visible when every column is NULL", () => {
  const result = hiddenColumnIndexesWithAllNullColumns({
    availableIndexes: [0, 1, 2],
    hiddenIndexes: new Set(),
    allNullIndexes: new Set([0, 1, 2]),
  });

  assert.deepEqual([...result.hiddenIndexes].sort(), [1, 2]);
  assert.deepEqual([...result.autoHiddenIndexes].sort(), [1, 2]);
});

test("compares cell values for equality correctly", () => {
  assert.equal(areCellValuesEqual(1, 1), true);
  assert.equal(areCellValuesEqual(1, 2), false);
  assert.equal(areCellValuesEqual("a", "a"), true);
  assert.equal(areCellValuesEqual("a", "b"), false);
  assert.equal(areCellValuesEqual(null, null), true);
  assert.equal(areCellValuesEqual(undefined, undefined), true);
  assert.equal(areCellValuesEqual(null, undefined), false);
  assert.equal(areCellValuesEqual(null, ""), false);
  assert.equal(areCellValuesEqual(Number.NaN, Number.NaN), true);
  assert.equal(areCellValuesEqual(new Date("2026-01-01"), new Date("2026-01-01")), true);
  assert.equal(areCellValuesEqual(new Date("2026-01-01"), new Date("2026-01-02")), false);
  assert.equal(areCellValuesEqual({ a: 1 }, { a: 1 }), true);
  assert.equal(areCellValuesEqual({ a: 1 }, { a: 2 }), false);
  assert.equal(areCellValuesEqual([1, 2], [1, 2]), true);
  assert.equal(areCellValuesEqual([1, 2], [1, 3]), false);
  assert.equal(areCellValuesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2])), true);
  assert.equal(areCellValuesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3])), false);
});

test("finds columns where all rows have identical values", () => {
  const rows = [
    [1, "status_ok", "same", 100],
    [2, "status_ok", "diff", 100],
    [3, "status_ok", "diff2", 100],
  ];

  const identical = identicalValueColumnIndexes(rows, [0, 1, 2, 3]);
  assert.deepEqual(identical, [1, 3]);
});

test("returns empty array when fewer than 2 rows exist", () => {
  assert.deepEqual(identicalValueColumnIndexes([], [0, 1]), []);
  assert.deepEqual(identicalValueColumnIndexes([[1, "a"]], [0, 1]), []);
});

test("returns empty array when candidate indexes is empty", () => {
  assert.deepEqual(identicalValueColumnIndexes([[1, 2], [1, 2]], []), []);
});

test("returns empty array when no columns have identical values", () => {
  const rows = [
    [1, "a"],
    [2, "b"],
  ];
  assert.deepEqual(identicalValueColumnIndexes(rows, [0, 1]), []);
});

test("detects identical values by original index when middle column is hidden", () => {
  // 行保持全宽、候选是原始列索引（模拟第 1 列被隐藏后只剩 [0, 2, 3] 可见）
  const rows = [
    [1, "hidden_a", "same", 100],
    [2, "hidden_b", "same", 101],
    [3, "hidden_c", "same", 102],
  ];
  assert.deepEqual(identicalValueColumnIndexes(rows, [0, 2, 3]), [2]);
});

test("identifies identical columns with null and json objects", () => {
  const rows = [
    [null, { k: 1 }, "x"],
    [null, { k: 1 }, "y"],
  ];
  assert.deepEqual(identicalValueColumnIndexes(rows, [0, 1, 2]), [0, 1]);
});
