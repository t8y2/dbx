import { describe, expect, it } from "vitest";
import { buildSqlCompletionItems } from "@/lib/sql/sqlCompletion";

// #17794: turning off "quote identifiers in generated SQL" left PostgreSQL
// completions quoting every mixed-case name (`roo."COL_NAME"`), so an openGauss
// backend that rejects delimited identifiers could not run the inserted SQL.
// PostgreSQL folds unquoted identifiers to lowercase, so an ordinary name is
// safe to insert bare; only quotes the grammar requires (reserved words,
// spaces, punctuation) stay.
const columns = [
  { name: "COL_NAME", table: "t_demo", schema: "demo_schema" },
  { name: "ID", table: "t_demo", schema: "demo_schema" },
  { name: "order", table: "t_demo", schema: "demo_schema" },
  { name: "my col", table: "t_demo", schema: "demo_schema" },
];

const postgresInput = (extra: { quoteIdentifiers?: boolean } = {}) => ({
  databaseType: "postgres" as const,
  dialect: "postgres" as const,
  tables: [{ name: "t_demo", schema: "demo_schema", type: "table" as const }],
  columnsByTable: new Map([["demo_schema.t_demo", columns]]),
  currentSchema: "demo_schema",
  ...extra,
});

const applyOf = (sql: string, cursor: number, label: string, extra: { quoteIdentifiers?: boolean } = {}) => buildSqlCompletionItems(sql, cursor, postgresInput(extra)).find((item) => item.label === label)?.apply;

describe("PostgreSQL completion with identifier quoting disabled (#17794)", () => {
  const aliasedSql = "SELECT * FROM t_demo roo WHERE roo.";
  const cursor = aliasedSql.length;

  it("inserts ordinary column names bare after an alias dot", () => {
    // The alias stays as the user typed it; only the column name is applied.
    expect(applyOf(aliasedSql, cursor, "COL_NAME", { quoteIdentifiers: false })).toBe("COL_NAME");
    expect(applyOf(aliasedSql, cursor, "ID", { quoteIdentifiers: false })).toBe("ID");
  });

  it("still quotes ordinary column names by default and when quoting is enabled", () => {
    expect(applyOf(aliasedSql, cursor, "COL_NAME")).toBe('"COL_NAME"');
    expect(applyOf(aliasedSql, cursor, "COL_NAME", { quoteIdentifiers: true })).toBe('"COL_NAME"');
    expect(applyOf(aliasedSql, cursor, "ID")).toBe('"ID"');
  });

  it("keeps quotes the PostgreSQL grammar requires so the SQL stays valid", () => {
    // Never emit a bare reserved word or a bare name with a space: those can
    // only be written delimited, and the setting must not trade one syntax
    // error for another.
    expect(applyOf(aliasedSql, cursor, "order", { quoteIdentifiers: false })).toBe('"order"');
    expect(applyOf(aliasedSql, cursor, "my col", { quoteIdentifiers: false })).toBe('"my col"');
  });

  it("keeps mixed-case table completion bare but quoted when the setting is on", () => {
    const sql = "SELECT * FROM t_de";
    const label = "T_DEMO";
    const tableInput = (extra: { quoteIdentifiers?: boolean }) => ({
      databaseType: "postgres" as const,
      dialect: "postgres" as const,
      tables: [{ name: "T_DEMO", schema: "demo_schema", type: "table" as const }],
      columnsByTable: new Map(),
      currentSchema: "demo_schema",
      ...extra,
    });
    expect(buildSqlCompletionItems(sql, sql.length, tableInput({ quoteIdentifiers: false })).find((item) => item.label === label)?.apply).toBe("T_DEMO");
    expect(buildSqlCompletionItems(sql, sql.length, tableInput({})).find((item) => item.label === label)?.apply).toBe('"T_DEMO"');
  });

  it("follows the setting in alias star expansion (#17359 parity for postgres)", () => {
    const sql = "SELECT roo. FROM t_demo roo";
    const starOf = (extra: { quoteIdentifiers?: boolean }) => buildSqlCompletionItems(sql, "SELECT roo.".length, postgresInput(extra)).find((item) => item.label === "roo.*")?.apply;
    expect(starOf({ quoteIdentifiers: false })).toBe('COL_NAME, roo.ID, roo."order", roo."my col"');
    expect(starOf({})).toBe('"COL_NAME", roo."ID", roo."order", roo."my col"');
  });
});

describe("neighbour dialects keep their identifier quotes when quoting is disabled", () => {
  it("leaves MySQL reserved-word column quoting untouched", () => {
    const sql = "SELECT * FROM orders o WHERE o.";
    const items = buildSqlCompletionItems(sql, sql.length, {
      databaseType: "mysql",
      dialect: "mysql",
      tables: [{ name: "orders", type: "table" as const }],
      columnsByTable: new Map([["orders", [{ name: "order", table: "orders" }]]]),
      quoteIdentifiers: false,
    });
    expect(items.find((item) => item.label === "order")?.apply).toBe("`order`");
  });

  it("leaves SQL Server bracketed identifiers untouched", () => {
    const sql = "SELECT * FROM orders o WHERE o.";
    const items = buildSqlCompletionItems(sql, sql.length, {
      databaseType: "sqlserver",
      dialect: "sqlserver",
      tables: [{ name: "orders", type: "table" as const }],
      columnsByTable: new Map([["orders", [{ name: "Order", table: "orders" }]]]),
      quoteIdentifiers: false,
    });
    expect(items.find((item) => item.label === "Order")?.apply).toBe("[Order]");
  });
});
