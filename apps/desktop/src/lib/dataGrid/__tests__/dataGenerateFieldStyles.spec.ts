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

it("keeps the existing bounds for keys, unrelated names and decimals", () => {
  const base = { dataType: "int", numericPrecision: 10 };
  expect(defaultGeneratorParams("age", { ...base, uniqueConstraint: true }, "number")).toMatchObject({ max: 999999, unique: true });
  expect(defaultGeneratorParams("sex", { ...base, isPrimaryKey: true }, "number").max).toBe(999999);
  expect(defaultGeneratorParams("package", base, "number").max).toBe(999999);
  expect(defaultGeneratorParams("age", { dataType: "decimal(5,2)" }, "number").numberType).toBe("decimal");
  expect(findGeneratorKey("gender", "varchar(10)")).toBe("gender");
  expect(findGeneratorKey("sex", "tinyint(1)")).toBe("enum");
  expect(generateValue("age", "integer", "number", 0, { min: 121, max: 121 })).toBe(121);
});

it("fits digits to the character budget and leaves other formats available", () => {
  expect(generateValue("code", "varchar(7)", "text", 0, { digitsOnly: true, minLength: 16, maxLength: 32 }, null, "mysql")).toMatch(/^\d{7}$/);
  expect(generateValue("code", "varchar(50)", "text", 0, { digitsOnly: true, minLength: 28, maxLength: 32 }, null, "mysql")).toMatch(/^\d{28,32}$/);
  expect(generateValue("code", "varchar(50)", "text", 0, { digitsOnly: false, textFormat: "version" })).toMatch(/^v?\d+\.\d+\.\d+$/);
});

it("samples every selected name language while preserving Chinese text gender", () => {
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    const options = { languages: ["en", "zh_hans"] };
    expect(generateValue("name", "varchar(32)", "full_name", 0, options)).toMatch(/^[a-z]+ [a-z]+$/i);
    expect(generateValue("sex", "varchar(2)", "gender", 0, { languages: ["zh"] })).toBe("男");
    random.mockReturnValue(0.999);
    expect(generateValue("name", "varchar(32)", "full_name", 1, options)).toMatch(/^[\u4e00-\u9fff]+$/);
    expect(generateValue("sex", "varchar(2)", "gender", 1, { languages: ["zh"] })).toBe("女");
  } finally {
    random.mockRestore();
  }
});
