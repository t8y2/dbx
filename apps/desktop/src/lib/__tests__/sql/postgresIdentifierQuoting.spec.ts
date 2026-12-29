import { describe, expect, it } from "vitest";
import { buildSqlCompletionItems } from "@/lib/sql/sqlCompletion";

// #17794 review feedback: PostgreSQL folds every unquoted identifier to lowercase,
// so a catalog column `Amount` keeps its quotes even with "quote identifiers in
// generated SQL" off — a bare `Amount` folds to `amount` and addresses the sibling
// column when both exist. The completion apply path already quotes exactly the
// names whose bare spelling would address a different object, so the tightened
// rule leaves it unchanged; these specs pin that behaviour, alongside the
// grid-save statements covered by `data_grid_sql.rs`.
const columns = [
  { name: "Amount", table: "t_demo", schema: "demo_schema" },
  { name: "amount", table: "t_demo", schema: "demo_schema" },
  { name: "col_name", table: "t_demo", schema: "demo_schema" },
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

describe("PostgreSQL completion keeps the catalog spelling of case-sensitive names (#17794)", () => {
  const aliasedSql = "SELECT * FROM t_demo roo WHERE roo.";
  const cursor = aliasedSql.length;

  it("keeps a mixed-case column quoted next to its lowercase sibling", () => {
    // `"Amount"` addresses the case-sensitive column; bare `Amount` would fold to
    // `amount` and silently complete the wrong object. Duplicate name detection
    // qualifies both candidates with the typed alias `roo.`.
    expect(applyOf(aliasedSql, cursor, "roo.Amount", { quoteIdentifiers: false })).toBe('"Amount"');
    expect(applyOf(aliasedSql, cursor, "roo.Amount")).toBe('"Amount"');
    expect(applyOf(aliasedSql, cursor, "roo.amount", { quoteIdentifiers: false })).toBe("amount");
  });

  it("leaves pure lowercase column names bare", () => {
    expect(applyOf(aliasedSql, cursor, "col_name", { quoteIdentifiers: false })).toBe("col_name");
    expect(applyOf(aliasedSql, cursor, "col_name")).toBe("col_name");
  });

  it("keeps quotes the PostgreSQL grammar requires", () => {
    expect(applyOf(aliasedSql, cursor, "order", { quoteIdentifiers: false })).toBe('"order"');
    expect(applyOf(aliasedSql, cursor, "my col", { quoteIdentifiers: false })).toBe('"my col"');
  });

  it("applies only the column name after an alias dot", () => {
    // The document already ends in `roo.`; the qualifier stays as the user typed it
    // and the apply text is the catalog spelling of the column.
    const sql = "SELECT * FROM t_demo roo WHERE roo.Am";
    expect(applyOf(sql, sql.length, "roo.Amount", { quoteIdentifiers: false })).toBe('"Amount"');
  });

  it("keeps mixed-case table completion quoted", () => {
    const sql = "SELECT * FROM t_de";
    const tableItems = (extra: { quoteIdentifiers?: boolean }) =>
      buildSqlCompletionItems(sql, sql.length, {
        databaseType: "postgres" as const,
        dialect: "postgres" as const,
        tables: [{ name: "T_DEMO", schema: "demo_schema", type: "table" as const }],
        columnsByTable: new Map(),
        currentSchema: "demo_schema",
        ...extra,
      });
    expect(tableItems({ quoteIdentifiers: false }).find((item) => item.label === "T_DEMO")?.apply).toBe('"T_DEMO"');
    expect(tableItems({}).find((item) => item.label === "T_DEMO")?.apply).toBe('"T_DEMO"');
  });

  it("quotes only the names that need it in alias star expansion", () => {
    const sql = "SELECT roo. FROM t_demo roo";
    const starOf = (extra: { quoteIdentifiers?: boolean }) => buildSqlCompletionItems(sql, "SELECT roo.".length, postgresInput(extra)).find((item) => item.label === "roo.*")?.apply;
    // Case-insensitive duplicate collapsing keeps `Amount` and skips its `amount`
    // sibling (existing behaviour), so the expansion still names the quoted column.
    expect(starOf({ quoteIdentifiers: false })).toBe('"Amount", roo.col_name, roo."order", roo."my col"');
    expect(starOf({})).toBe('"Amount", roo.col_name, roo."order", roo."my col"');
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
