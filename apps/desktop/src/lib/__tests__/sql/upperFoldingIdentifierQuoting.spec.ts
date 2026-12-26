import { describe, expect, it } from "vitest";
import { buildSqlCompletionItems } from "@/lib/sql/sqlCompletion";

describe("upper-folding completion with identifier quoting disabled (#9775)", () => {
  const sql = "SELECT t.c FROM abc t";
  const cursor = "SELECT t.c".length;
  const columnApplyOf = (databaseType: "dameng" | "db2", extra: { quoteIdentifiers?: boolean }) =>
    buildSqlCompletionItems(sql, cursor, {
      databaseType,
      tables: [{ name: "abc", type: "table" as const }],
      columnsByTable: new Map([["abc", [{ name: "col1", table: "abc" }]]]),
      ...extra,
    }).find((item) => item.label === "col1")?.apply;

  it.each(["dameng", "db2"] as const)("keeps lowercase columns bare on %s when quoting is disabled", (databaseType) => {
    expect(columnApplyOf(databaseType, { quoteIdentifiers: false })).toBe("col1");
  });

  it.each(["dameng", "db2"] as const)("still quotes lowercase columns on %s by default and when quoting is enabled", (databaseType) => {
    expect(columnApplyOf(databaseType, {})).toBe('"col1"');
    expect(columnApplyOf(databaseType, { quoteIdentifiers: true })).toBe('"col1"');
  });

  it.each(["dameng", "db2"] as const)("keeps mixed-case table names bare on %s when quoting is disabled", (databaseType) => {
    const tableSql = "SELECT * FROM Ab";
    const items = buildSqlCompletionItems(tableSql, tableSql.length, {
      databaseType,
      tables: [{ name: "Abc", type: "table" as const }],
      columnsByTable: new Map(),
      quoteIdentifiers: false,
    });
    expect(items.find((item) => item.label === "Abc")?.apply).toBe("Abc");
  });

  it.each(["dameng", "db2"] as const)("keeps all-uppercase columns bare on %s regardless of the setting", (databaseType) => {
    const upperSql = "SELECT t.c FROM abc t";
    const applyOf = (extra: { quoteIdentifiers?: boolean }) =>
      buildSqlCompletionItems(upperSql, "SELECT t.c".length, {
        databaseType,
        tables: [{ name: "abc", type: "table" as const }],
        columnsByTable: new Map([["abc", [{ name: "COL1", table: "abc" }]]]),
        ...extra,
      }).find((item) => item.label === "COL1")?.apply;
    expect(applyOf({ quoteIdentifiers: false })).toBe("COL1");
    expect(applyOf({ quoteIdentifiers: true })).toBe("COL1");
  });
});

describe("star and select-all expansions honor identifier quoting disabled (#17328)", () => {
  const columnsByTable = new Map([
    [
      "abc",
      [
        { name: "OrderId", table: "abc" },
        { name: "userId", table: "abc" },
        { name: "COL3", table: "abc" },
      ],
    ],
  ]);

  it.each(["dameng", "oracle"] as const)("keeps t.* select-all column expansion bare on %s when quoting is disabled", (databaseType) => {
    const sql = "SELECT t. FROM abc t";
    const itemOf = (quoteIdentifiers?: boolean) =>
      buildSqlCompletionItems(sql, "SELECT t.".length, {
        databaseType,
        tables: [{ name: "abc", type: "table" as const }],
        columnsByTable,
        quoteIdentifiers,
      }).find((item) => item.label === "t.*");
    expect(itemOf(false)?.apply).toBe("OrderId, t.userId, t.COL3");
    expect(itemOf(true)?.apply).toBe(databaseType === "dameng" ? '"OrderId", t."userId", t."COL3"' : '"OrderId", t."userId", t.COL3');
    expect(itemOf(undefined)?.apply).toBe(databaseType === "dameng" ? '"OrderId", t."userId", t."COL3"' : '"OrderId", t."userId", t.COL3');
  });

  it.each(["dameng", "oracle"] as const)("keeps the unqualified * → columns snippet bare on %s when quoting is disabled", (databaseType) => {
    const sql = "SELECT * FROM abc";
    const itemOf = (quoteIdentifiers?: boolean) =>
      buildSqlCompletionItems(sql, "SELECT *".length, {
        databaseType,
        tables: [{ name: "abc", type: "table" as const }],
        columnsByTable,
        quoteIdentifiers,
      }).find((item) => item.label === "* → columns");
    expect(itemOf(false)?.apply).toBe("OrderId, userId, COL3");
    expect(itemOf(true)?.apply).toBe(databaseType === "dameng" ? '"OrderId", "userId", "COL3"' : '"OrderId", "userId", COL3');
  });

  it("applies the setting to postgres but leaves mysql quoting untouched", () => {
    for (const [databaseType, expected] of [
      // #17794: PostgreSQL is a folding dialect too, so the setting now reaches it;
      // delimiter-required names stay quoted.
      ["postgres", "OrderId, t.userId"],
      ["mysql", "`OrderId`, t.`userId`"],
    ] as const) {
      const items = buildSqlCompletionItems("SELECT t. FROM abc t", "SELECT t.".length, {
        databaseType,
        dialect: databaseType,
        tables: [{ name: "abc", type: "table" as const }],
        columnsByTable: new Map([
          [
            "abc",
            [
              { name: "OrderId", table: "abc" },
              { name: "userId", table: "abc" },
            ],
          ],
        ]),
        quoteIdentifiers: false,
      });
      expect(items.find((item) => item.label === "t.*")?.apply).toBe(expected);
    }
  });
});
