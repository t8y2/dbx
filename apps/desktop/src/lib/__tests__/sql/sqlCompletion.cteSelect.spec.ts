import { describe, expect, it } from "vitest";
import { analyzeSqlCompletion } from "@/lib/sql/sqlCompletionAnalysis";
import { buildSqlCompletionItemsFromContext } from "@/lib/sql/sqlCompletion";

const metadata = {
  tables: [{ name: "orders" }, { name: "users" }],
  columnsByTable: new Map([
    [
      "orders",
      [
        { name: "id", table: "orders", dataType: "bigint", comment: "Order ID" },
        { name: "user_id", table: "orders", dataType: "bigint" },
        { name: "total_amount", table: "orders", dataType: "decimal(10,2)" },
      ],
    ],
    [
      "users",
      [
        { name: "id", table: "users", dataType: "bigint" },
        { name: "username", table: "users", dataType: "varchar(64)" },
      ],
    ],
  ]),
};

function completeColumns(markedSql: string) {
  const cursor = markedSql.indexOf("|");
  expect(cursor).toBeGreaterThanOrEqual(0);
  const sql = markedSql.slice(0, cursor) + markedSql.slice(cursor + 1);
  const analysis = analyzeSqlCompletion({ sql, cursor, databaseType: "mysql", semanticCompletionEnabled: true });
  const items = buildSqlCompletionItemsFromContext(analysis.completionContext, { ...metadata, databaseType: "mysql" });
  return {
    context: analysis.completionContext,
    items: items.filter((item) => item.type === "column"),
    labels: items.filter((item) => item.type === "column").map((item) => item.label),
  };
}

describe("WITH CTE columns in SELECT completion (#17428)", () => {
  it("expands SELECT * FROM physical table inside a CTE for bare, CTE-qualified, and alias-qualified SELECT completion", () => {
    for (const sql of ["WITH cte AS (SELECT * FROM orders) SELECT | FROM cte", "WITH cte AS (SELECT * FROM orders) SELECT cte.| FROM cte", "WITH cte AS (SELECT * FROM orders) SELECT c.| FROM cte c", "WITH cte AS (SELECT * FROM orders) SELECT |"]) {
      const { labels, items } = completeColumns(sql);
      expect(labels, sql).toEqual(expect.arrayContaining(["id", "user_id", "total_amount"]));
      expect(
        labels.some((label) => label.startsWith("orders.")),
        sql,
      ).toBe(false);
      expect(items.find((item) => item.label === "id")?.comment).toBe("Order ID");
    }
  });

  it("expands qualified alias.* inside a CTE without emitting the inner alias as a fake column", () => {
    for (const sql of ["WITH cte AS (SELECT o.* FROM orders o) SELECT | FROM cte", "WITH cte AS (SELECT o.* FROM orders o) SELECT c.| FROM cte c", "WITH cte AS (SELECT DISTINCT * FROM orders) SELECT c.| FROM cte c", "WITH cte AS (SELECT DISTINCT o.* FROM orders o) SELECT c.| FROM cte c"]) {
      const { labels } = completeColumns(sql);
      expect(labels, sql).toEqual(expect.arrayContaining(["id", "user_id", "total_amount"]));
      expect(labels, sql).not.toContain("o");
      expect(labels, sql).not.toContain("DISTINCT");
      expect(
        labels.some((label) => label.startsWith("o.")),
        sql,
      ).toBe(false);
    }
  });

  it("combines explicit columns and qualified star columns in a joined CTE without leaking unprojected tables", () => {
    const { labels } = completeColumns("WITH cte AS (SELECT o.*, u.username FROM orders o JOIN users u ON o.user_id = u.id) SELECT c.| FROM cte c");
    expect(labels).toEqual(expect.arrayContaining(["username", "id", "user_id", "total_amount"]));
    expect(labels).not.toContain("o");
  });

  it("propagates columns through chained CTEs with SELECT *", () => {
    const physicalChain = completeColumns("WITH a AS (SELECT * FROM orders), b AS (SELECT * FROM a) SELECT b.| FROM b");
    expect(physicalChain.labels).toEqual(expect.arrayContaining(["id", "user_id", "total_amount"]));

    const explicitChain = completeColumns("WITH a AS (SELECT id, total_amount FROM orders), b AS (SELECT * FROM a) SELECT b.| FROM b");
    expect(explicitChain.labels).toEqual(expect.arrayContaining(["id", "total_amount"]));
    expect(explicitChain.labels).not.toContain("user_id");
  });

  it("deduplicates referenced CTEs so SELECT cte. displays bare column labels instead of cte.col", () => {
    const { labels, context } = completeColumns("WITH cte AS (SELECT id, total_amount FROM orders) SELECT cte.| FROM cte");
    expect(context.referencedTables.filter((table) => table.name === "cte")).toHaveLength(1);
    expect(labels).toEqual(["id", "total_amount"]);
  });

  it("does not loop on recursive CTEs with SELECT *", () => {
    const { labels } = completeColumns("WITH RECURSIVE tree AS (SELECT id, user_id FROM orders UNION ALL SELECT t.* FROM tree t) SELECT tree.| FROM tree");
    expect(labels).toEqual(expect.arrayContaining(["id", "user_id"]));
  });

  it("qualifies star-CTE columns by the CTE alias in a multi-source SELECT instead of leaking the inner physical table name", () => {
    const { labels } = completeColumns("WITH a AS (SELECT * FROM orders), b AS (SELECT id, username FROM users) SELECT | FROM a JOIN b ON a.id = b.id");
    expect(labels).toEqual(expect.arrayContaining(["a.id", "a.user_id", "a.total_amount", "b.id", "b.username"]));
    expect(labels.some((label) => label.startsWith("orders."))).toBe(false);
  });

  it("suggests an earlier star-CTE's columns inside a later CTE's SELECT list", () => {
    const { labels } = completeColumns("WITH a AS (SELECT * FROM orders), b AS (SELECT | FROM a) SELECT * FROM b");
    expect(labels).toEqual(expect.arrayContaining(["id", "user_id", "total_amount"]));
    expect(labels.some((label) => label.startsWith("orders."))).toBe(false);
  });
});
