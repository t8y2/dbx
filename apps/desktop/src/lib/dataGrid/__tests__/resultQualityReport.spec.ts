// @vitest-environment happy-dom
import { expect, it } from "vitest";
import type { QueryResult } from "@/types/database";
import { sampleResultColumns } from "../resultColumnStatistics";
import { buildResultQualityHtml } from "../resultQualityReport";

const result: QueryResult = {
  columns: ["id", "<img src=x>", "masked", "partial", "id"],
  rows: [
    [1, "sensitive", "private", "part", null],
    [1, "", "private", "part", null],
    [0, null, "private", "part", null],
  ],
  large_value_cells: [{ row_index: 1, column_index: 3, original_bytes: 4096 }],
  execution_time_ms: 0,
  affected_rows: 0,
  has_more: true,
};

it("reports missing, empty and repeated values separately without embedding raw cells or excluded fields", () => {
  const sample = sampleResultColumns(result, [0, 1, 3, 4]);
  const html = buildResultQualityHtml(result, sample, ["integer", "string", "string", "string", "integer"], "zh-CN", (key) => key);
  const doc = new DOMParser().parseFromString(html, "text/html");
  expect(doc.querySelector("script, img, a")).toBeNull();
  expect(doc.querySelector("meta[http-equiv='Content-Security-Policy']")?.getAttribute("content")).toContain("default-src 'none'");
  expect(html).not.toMatch(/private|sensitive|masked|partial/);
  const rows = Array.from(doc.querySelectorAll("tbody tr"), (row) => Array.from(row.querySelectorAll("th,td"), (cell) => cell.textContent?.trim()));
  expect(rows).toEqual([
    ["1", "id", "integer", "100%", "0", "0", "2", "1"],
    ["2", "<img src=x>", "string", "66.67%", "1", "1", "2", "0"],
    ["5", "id", "integer", "0%", "3", "0", "0", "0"],
  ]);
});

it("limits analysis to the same prefix in every field and marks constant non-null values", () => {
  const wide = { ...result, columns: ["code"], rows: Array.from({ length: 10001 }, (_, i) => [i === 10000 ? 2 : 1]), large_value_cells: [] };
  const sample = sampleResultColumns(wide, [0]);
  expect(sample.count).toBe(10000);
  const html = buildResultQualityHtml(wide, sample, ["integer"], "en", (key) => key);
  const doc = new DOMParser().parseFromString(html, "text/html");
  expect(doc.querySelector("tbody tr td:nth-child(7) mark")?.textContent).toBe("1");
  expect(doc.querySelector("tbody tr td:last-child")?.textContent).toBe("9999");
});
