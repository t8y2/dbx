import { describe, expect, it } from "vitest";
import { resolveResultColumnLineage } from "../columnLineage";

function names(sql: string): Array<string | null> {
  return resolveResultColumnLineage(sql).map((lineage) => (lineage ? `${lineage.table.catalog ? `${lineage.table.catalog}.` : ""}${lineage.table.schema ? `${lineage.table.schema}.` : ""}${lineage.table.tableName}.${lineage.column}` : null));
}

describe("resolveResultColumnLineage", () => {
  it("resolves plain columns of a single table", () => {
    expect(names("SELECT order_no, buyer_code FROM dwm.fact_orders")).toEqual(["dwm.fact_orders.order_no", "dwm.fact_orders.buyer_code"]);
  });

  it("resolves the workbench-style CTE plus join report", () => {
    const sql = `
      WITH latest_customer AS (
        SELECT customer_code,
               customer_name,
               row_number() OVER (PARTITION BY customer_code ORDER BY updated_at DESC) AS rn
        FROM   dwd.dim_customer
        WHERE  coalesce(delete_flag, '0') <> '1'
      )
      SELECT o.order_no,                       -- order number
             o.line_no,
             c.customer_name  AS buyer_name,
             c.customer_code,
             upper(o.status)  AS status_upper
      FROM   dwm.fact_orders o
      LEFT JOIN latest_customer c
             ON  trim(o.buyer_code) = trim(c.customer_code)
             AND c.rn = 1
      WHERE  o.order_no IN ('X1')
      DISTRIBUTE BY o.order_no
      SORT BY o.order_no, o.line_no;
    `;
    expect(names(sql)).toEqual(["dwm.fact_orders.order_no", "dwm.fact_orders.line_no", "dwd.dim_customer.customer_name", "dwd.dim_customer.customer_code", null]);
  });

  it("honours a CTE column list", () => {
    expect(names("WITH renamed(a, b) AS (SELECT id, label FROM app.tags) SELECT a, b FROM renamed")).toEqual(["app.tags.id", "app.tags.label"]);
  });

  it("resolves an unaliased derived table", () => {
    expect(names("SELECT d.v FROM (SELECT id AS v FROM app.items) d")).toEqual(["app.items.id"]);
  });

  it("leaves computed projections unresolved", () => {
    const sql = "SELECT count(*) AS total, a + b AS sum_ab, CASE WHEN a > 0 THEN a ELSE 0 END AS flag FROM app.metrics";
    expect(names(sql)).toEqual([null, null, null]);
  });

  it("does not guess an unqualified column across several sources", () => {
    expect(names("SELECT id FROM app.left_t l JOIN app.right_t r ON l.id = r.id")).toEqual([null]);
  });

  it("resolves a qualified column from a joined table", () => {
    expect(names("SELECT l.id, r.label FROM app.left_t l JOIN app.right_t r ON l.id = r.id")).toEqual(["app.left_t.id", "app.right_t.label"]);
  });

  it("supports three-part names and quoted identifiers", () => {
    expect(names('SELECT "id" FROM cat."db"."orders"')).toEqual(["cat.db.orders.id"]);
  });

  it("ignores trailing Hive distribution clauses", () => {
    expect(names("SELECT order_no FROM dwm.fact_orders DISTRIBUTE BY order_no")).toEqual(["dwm.fact_orders.order_no"]);
  });

  it("returns nothing for set operations", () => {
    expect(resolveResultColumnLineage("SELECT a FROM x UNION ALL SELECT a FROM y")).toEqual([]);
  });
});
