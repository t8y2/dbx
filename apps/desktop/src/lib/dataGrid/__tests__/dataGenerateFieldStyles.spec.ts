import { expect, it, vi } from "vitest";
import { createTableGenerateState, defaultGeneratorParams, findGeneratorKey, generateTableData, generateTableRowsChunk, generateValue } from "@/lib/dataGrid/dataGenerate";

it.each([
  ["age", "integer", 120],
  ["AGE", "smallint", 120],
  ["sex", "int", 1],
  ["gender", "tinyint unsigned", 1],
] as const)("provides editable numeric bounds for %s", (name, dataType, upper) => {
  const params = defaultGeneratorParams(name, { dataType }, findGeneratorKey(name, dataType), "mysql");
  expect(params).toMatchObject({ min: 0, max: upper, numberType: "integer" });
});

it("preserves long digit strings and leading zeros through preview, INSERT and streaming", () => {
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    const columns = [{ columnName: "code", dataType: "varchar(32)", generatorKey: "text", generatorParams: { minLength: 32, maxLength: 32, digitsOnly: true }, rowCount: 2 }];
    const config = { columns, tableName: "customers", database: "demo", schema: "", rowCount: 2 };
    const zeros = "0".repeat(32);
    const preview = generateTableData(config, "mysql");
    expect(preview.rows).toEqual([[zeros], [zeros]]);
    expect(preview.sql).toContain("('" + zeros + "')");
    const state = createTableGenerateState(config, "mysql");
    expect(generateTableRowsChunk(config, state, 1)).toEqual([[zeros]]);
    random.mockReturnValue(0.999);
    expect(generateTableRowsChunk(config, state, 1)).toEqual([["9".repeat(32)]]);
  } finally {
    random.mockRestore();
  }
});
