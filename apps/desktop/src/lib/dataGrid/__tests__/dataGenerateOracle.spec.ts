import { afterEach, describe, expect, it, vi } from "vitest";
import { createTableGenerateState, defaultGeneratorParams, findGeneratorKey, generateTableData, generateTableRowsChunk, generateValue, UniqueValueGenerationError, type ColumnAttrs, type ColumnGenerateConfig } from "@/lib/dataGrid/dataGenerate";
import type { DatabaseType } from "@/types/database";

function column(columnName: string, attrs: ColumnAttrs, databaseType: DatabaseType = "oracle"): ColumnGenerateConfig {
  const generatorKey = findGeneratorKey(columnName, attrs.dataType);
  return { columnName, ...attrs, rowCount: 10, generatorKey, generatorParams: defaultGeneratorParams(columnName, attrs, generatorKey, databaseType) };
}

const table = { tableName: "ZJ_SYNC_CONFIG", schema: "CSDATA", database: "orcl", rowCount: 10 };

describe("Oracle data generation respects column limits (#16989)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("fits multibyte text into VARCHAR2 BYTE without shortening CHAR or national character columns", () => {
    // Select the longest sample and a Chinese paragraph, not the ASCII fallback.
    vi.spyOn(Math, "random").mockReturnValue(0.9999);
    const columns = [column("VALID_FLAG", { dataType: "VARCHAR2(210 BYTE)", characterMaximumLength: 210 }), column("A", { dataType: "VARCHAR2(210 CHAR)" }), column("B", { dataType: "NVARCHAR2(210)" })];
    const { rows, sql } = generateTableData({ ...table, columns }, "oracle");
    const [bytes, chars, national] = rows[0] as string[];
    expect(bytes).toMatch(/^\p{Script=Han}/u);
    expect(new TextEncoder().encode(bytes).length).toBeLessThanOrEqual(210);
    expect(chars).toHaveLength(210);
    expect(national).toHaveLength(210);
    expect(sql).toContain(`'${bytes}'`);
  });

  it("does not generate empty strings (NULL in Oracle) for narrow byte columns", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.9999);
    const columns = [column("X", { dataType: "VARCHAR2(1 BYTE)" })];
    const { rows } = generateTableData({ ...table, columns }, "oracle");
    expect(rows[0][0]).toMatch(/^[\x20-\x7e]$/);
  });

  it("never splits a Unicode character or counts a surrogate pair as two CHARs", () => {
    const values = "A\u{1F600}B";
    expect(generateValue("C", "VARCHAR2(4 BYTE)", "enum", 0, { values })).toBe("A");
    expect(generateValue("C", "VARCHAR2(2 CHAR)", "enum", 0, { values })).toBe("A\u{1F600}");
  });

  it("bounds NUMBER defaults by precision and scale, including metadata-only and amount columns", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.9999);
    const columns = [column("N", { dataType: "NUMBER", numericPrecision: 1, numericScale: 0 }), column("QTY", { dataType: "NUMBER(2)" }), column("AMOUNT", { dataType: "NUMBER(4, 2)" }), column("RATE", { dataType: "NUMBER(2,2)" }), column("STATUS", { dataType: "NUMBER(1)" })];
    expect(columns[0].generatorParams).toMatchObject({ min: 0, max: 9 });
    const { rows } = generateTableData({ ...table, columns }, "oracle");
    const [n, qty, amount, rate, status] = rows[0];
    expect(n).toBe(9);
    expect(qty).toBe(99);
    expect(amount).toBeGreaterThan(0);
    expect(amount).toBeLessThan(100);
    expect(rate).toBeGreaterThan(0);
    expect(rate).toBeLessThan(1);
    expect(status).toMatch(/^[012]$/);
  });

  it("keeps valid exact integer settings and prevents rounding a fractional maximum into overflow", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const max = "99999999999999999999";
    expect(generateValue("ID", "NUMBER(20)", "number", 0, { min: max, max }, undefined, "oracle")).toBe(99999999999999999999n);
    expect(generateValue("N", "NUMBER(1)", "number", 0, { min: -100, max: 100 }, undefined, "oracle")).toBe(-9);
    vi.mocked(Math.random).mockReturnValue(0.9999);
    expect(generateValue("N", "NUMBER(3,2)", "number", 0, { min: 0, max: 100, decimalPlaces: 1 }, undefined, "oracle")).toBe(9.9);
  });

  it("keeps NUMBER columns outside the Oracle family on their generic defaults", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.9999);
    const rate = column("RATE", { dataType: "NUMBER(38,0)" }, "snowflake");
    const qty = column("QTY", { dataType: "NUMBER(1)", numericPrecision: 1, numericScale: 0 }, "dameng");
    expect(rate.generatorParams).toMatchObject({ numberType: "integer", min: 0, max: 100 });
    expect(qty.generatorParams).toMatchObject({ numberType: "integer", min: 0, max: 127 });
    expect(generateValue("QTY", "NUMBER(1)", "number", 0, qty.generatorParams, undefined, "dameng")).toBe(127);
    expect(generateValue("QTY", "NUMBER(1)", "number", 0, qty.generatorParams, undefined, "oracle")).toBe(9);
  });

  it("also bounds old profile parameters across streamed chunks without changing the profile", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.9999);
    const columns = [
      { columnName: "N", dataType: "NUMBER(1)", rowCount: 10, generatorKey: "number", generatorParams: { min: 0, max: 127 } },
      { columnName: "VALID_FLAG", dataType: "VARCHAR2(10)", rowCount: 10, generatorKey: "text", generatorParams: { minLength: 50, maxLength: 500 } },
    ];
    const config = { ...table, columns };
    const state = createTableGenerateState(config, "oracle");
    for (const size of [3, 7]) {
      for (const [n, text] of generateTableRowsChunk(config, state, size)) {
        expect(n).toBeLessThan(10);
        expect(new TextEncoder().encode(String(text)).length).toBeLessThanOrEqual(10);
      }
    }
    expect(columns[0].generatorParams.max).toBe(127);
    expect(columns[1].generatorParams.maxLength).toBe(500);
  });

  it("checks uniqueness after fitting generated values to the column", () => {
    const columns = [{ columnName: "ID", dataType: "VARCHAR2(1 CHAR)", rowCount: 2, generatorKey: "enum", generatorParams: { unique: true, values: "AB\nAC" } }];
    let index = 0;
    vi.spyOn(Math, "random").mockImplementation(() => (index++ % 2) / 2);
    expect(() => generateTableData({ ...table, rowCount: 2, columns }, "oracle")).toThrow(UniqueValueGenerationError);
  });
});
