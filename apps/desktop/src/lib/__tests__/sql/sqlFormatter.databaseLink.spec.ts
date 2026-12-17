import { describe, expect, it } from "vitest";
import { formatSqlText, sqlFormatDialectForDbType } from "@/lib/sql/sqlFormatter";
import { extractSqlParameters } from "@/lib/sql/sqlParameters";

const databaseTypes = ["oracle", "dameng"] as const;

describe("database link formatting", () => {
  it.each(databaseTypes)("keeps the database link suffix attached for %s", async (databaseType) => {
    const dialect = sqlFormatDialectForDbType(databaseType);
    const expected = "SELECT * FROM BDS_TS_ASSETCHG@BDS b WHERE rownum < 10";

    expect(await formatSqlText("select * from BDS_TS_ASSETCHG@BDS b where rownum < 10", dialect)).toBe(expected);
    expect(await formatSqlText(expected, dialect)).toBe(expected);
    expect(extractSqlParameters(expected, { databaseType })).toEqual([]);
  });

  it.each(databaseTypes)("keeps quoted, schema-qualified and qualified links attached for %s", async (databaseType) => {
    const dialect = sqlFormatDialectForDbType(databaseType);
    const cases = [
      ['select * from "BDS_TS_ASSETCHG"@BDS b', '"BDS_TS_ASSETCHG"@BDS'],
      ["select * from schema1.BDS_TS_ASSETCHG@BDS b", "schema1.BDS_TS_ASSETCHG@BDS"],
      ["select * from BDS_TS_ASSETCHG@BDS.BDS b", "BDS_TS_ASSETCHG@BDS.BDS"],
      ["select * from BDS_TS_ASSETCHG@BDS@INST b", "BDS_TS_ASSETCHG@BDS@INST"],
      ["select * from BDS_TS_ASSETCHG@BDS b, other@LINK2 c", "BDS_TS_ASSETCHG@BDS b, other@LINK2 c"],
      ['select * from t@"Quoted Link" b', 't@"Quoted Link"'],
    ] as const;

    for (const [source, expected] of cases) {
      const formatted = await formatSqlText(source, dialect);
      expect(formatted).toContain(expected);
      expect(await formatSqlText(formatted, dialect)).toBe(formatted);
    }
  });

  it("keeps database links attached across layout styles and identifier case", async () => {
    const source = "select * from BDS_TS_ASSETCHG@BDS b where rownum < 10";
    for (const layoutStyle of ["dbx", "classic", "clauseNewline", "tabularRightFirstKeyword"] as const) {
      const formatted = await formatSqlText(source, "oracle", { layoutStyle });
      expect(formatted).toContain("BDS_TS_ASSETCHG@BDS");
      expect(formatted).not.toMatch(/\s@BDS/);
    }

    const lowered = await formatSqlText(source, "oracle", { identifierCase: "lower" });
    expect(lowered).toContain("bds_ts_assetchg@BDS");
    expect(lowered).not.toContain("__DBX_SQL_DBLINK_");
  });

  it("normalizes a spaced database link and leaves non-link @ placeholders alone", async () => {
    expect(await formatSqlText("select * from BDS_TS_ASSETCHG @BDS b", "oracle")).toBe("SELECT * FROM BDS_TS_ASSETCHG@BDS b");
    expect(await formatSqlText("select content @value from dual", "oracle")).toBe("SELECT content @value FROM dual");
  });
});
