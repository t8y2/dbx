import { describe, expect, it } from "vitest";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import { applyColumnFormatter, type ColumnFormatterConfig } from "@/lib/dataGrid/columnFormatter";
import { createRowLowerTextCache, dataGridCellSearchText } from "@/lib/dataGrid/dataGridRowLowerText";

describe("grid search text of formatted numbers (#18171)", () => {
  function finds(query: string, value: CellValue, formatter: ColumnFormatterConfig | undefined) {
    const cache = createRowLowerTextCache((cell) => dataGridCellSearchText(applyColumnFormatter(cell, formatter), cell, formatter));
    return cache.get([value], 0).includes(query);
  }

  const grouped: ColumnFormatterConfig = { kind: "number", useGrouping: true };

  it.each<[string, CellValue]>([
    ["1234", 1234],
    ["1,234", 1234],
    ["1234567.5", "1234567.50"],
    ["-1234", -1234],
    ["9007199254740993", "9007199254740993"],
  ])("finds %s in a grouped column", (query, value) => {
    expect(finds(query, value, grouped)).toBe(true);
  });

  it("does not join the displayed and the stored value into a new match", () => {
    expect(finds("2341234", 1234, grouped)).toBe(false);
  });

  it("keeps other formatters on the displayed text", () => {
    expect(finds("1.239", 1.239, { kind: "number", decimalPlaces: 2 })).toBe(false);
    expect(dataGridCellSearchText("****", "secret", { kind: "mask", prefix: 0, suffix: 0 } as ColumnFormatterConfig)).toBe("****");
  });
});
