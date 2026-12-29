import { expect, it } from "vitest";
import { createTableGenerateState, defaultGeneratorParams, findGeneratorKey, generateTableData, generateTableRowsChunk, generateValue, UniqueValueGenerationError } from "@/lib/dataGrid/dataGenerate";

it("respects MySQL character limits for named generators in previews and subsequent chunks", () => {
  const attrs = { dataType: "varchar", characterMaximumLength: 1 };
  const generatorKey = findGeneratorKey("sex_desc", attrs.dataType);
  const column = { ...attrs, columnName: "sex_desc", generatorKey, generatorParams: defaultGeneratorParams("sex_desc", attrs, generatorKey, "mysql"), rowCount: 3 };
  const config = { tableName: "sc_wechat_mp_user", schema: "", database: "app", columns: [column], rowCount: 3 };
  const state = createTableGenerateState(config, "mysql");
  const rows = [...generateTableData(config, "mysql").rows, ...generateTableRowsChunk(config, state, 1), ...generateTableRowsChunk(config, state, 2)];
  expect(rows).toHaveLength(6);
  for (const [value] of rows) expect(value).toMatch(/^[MF]$/);
});

it("counts MySQL characters without splitting supplementary characters or affecting other dialects", () => {
  const params = { values: "𠮷野" };
  expect(generateValue("label", "CHAR(1)", "enum", 0, params, null, "mysql")).toBe("𠮷");
  expect(generateValue("label", "VARCHAR(2)", "enum", 0, params, null, "mysql")).toBe("𠮷野");
  expect(generateValue("label", "VARCHAR(1)", "enum", 0, params, null, "postgres")).toBe("𠮷野");
});

it("checks uniqueness after fitting MySQL values to the declared width", () => {
  const columns = [{ columnName: "code", dataType: "varchar(1)", rowCount: 2, generatorKey: "enum", generatorParams: { values: "AB\nAC", unique: true } }];
  expect(() => generateTableData({ tableName: "items", schema: "", database: "app", rowCount: 2, columns }, "mysql")).toThrow(UniqueValueGenerationError);
});
