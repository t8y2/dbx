import { expect, it } from "vitest";
import { filterDataCompareResult, type DataCompareResult } from "../dataCompare";

it("restricts differences to exact scalar values and never turns boundary changes into deletes", () => {
  const row = { key: "1", keyValues: { id: 1 }, values: { name: "张三" } };
  const edited = { key: row.key, keyValues: row.keyValues, sourceValues: row.values, targetValues: row.values, changes: [] };
  const diff: DataCompareResult = {
    added: [row, { ...row, values: { name: "张三丰" } }],
    removed: [{ ...row, values: { name: null } }],
    modified: [edited, { ...edited, targetValues: { name: "李四" } }],
    ignoredOnlyCount: 5,
  };
  const full = { result: diff, sourceTruncated: false, targetTruncated: false, syncEligible: true };
  for (const partial of [{ sourceTruncated: true }, { targetTruncated: true }, { syncEligible: false }]) {
    expect(filterDataCompareResult({ ...full, ...partial }, { column: "id", value: "1" })).toBeNull();
    expect(filterDataCompareResult({ ...full, ...partial, verificationMethod: "filtered_full_compare" }, { column: "id", value: "1" })).toBeNull();
  }
  expect(filterDataCompareResult(full, { column: "name", value: "张三" })).toEqual({ added: [row], removed: [], modified: [edited] });
  expect(filterDataCompareResult(full, { column: "id", value: "1" })!.added).toHaveLength(2);
  expect(filterDataCompareResult(full, { column: "name", value: "null" })!.removed).toEqual([]);
  expect(diff.modified).toHaveLength(2);
});
