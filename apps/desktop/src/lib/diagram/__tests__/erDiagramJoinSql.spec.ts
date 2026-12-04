import { describe, expect, it } from "vitest";
import { buildDiagramJoinSql, type DiagramRelationship } from "../erDiagram";

function relationship(id: string, sourceTable: string, sourceColumn: string, targetTable: string, targetColumn: string): DiagramRelationship {
  return {
    id,
    name: id,
    kind: "foreign-key",
    sourceTable,
    sourceColumn,
    targetTable,
    targetColumn,
    sourceCardinality: "N",
    targetCardinality: "1",
  };
}

describe("buildDiagramJoinSql", () => {
  it("builds one join per table along a connected relationship path", () => {
    const sql = buildDiagramJoinSql([relationship("ab", "accounts", "id", "orders", "account_id"), relationship("bc", "orders", "id", "items", "order_id")], { rootTable: "accounts" });

    expect(sql).toBe(["SELECT", "  t1.*,", "  t2.*,", "  t3.*", "FROM accounts t1", "LEFT JOIN orders t2 ON t1.id = t2.account_id", "LEFT JOIN items t3 ON t2.id = t3.order_id"].join("\n"));
  });

  it("keeps cycle constraints and documents disconnected relationships", () => {
    const sql = buildDiagramJoinSql([relationship("ab", "a", "id", "b", "a_id"), relationship("bc", "b", "id", "c", "b_id"), relationship("ca", "c", "a_id", "a", "id"), relationship("xy", "x", "id", "y", "x_id")], { rootTable: "a" });

    expect(sql).toContain("LEFT JOIN c t3 ON t2.id = t3.b_id AND t3.a_id = t1.id");
    expect(sql).toContain("-- Disconnected relationship skipped: x.id = y.x_id");
    expect(sql).not.toContain("FROM x");
  });

  it("skips self references and duplicate predicates and quotes qualified table parts", () => {
    const sql = buildDiagramJoinSql([relationship("self", "sales.order", "parent_id", "sales.order", "id"), relationship("first", "sales.order", "customer_id", "sales.customer table", "id"), relationship("duplicate", "sales.customer table", "id", "sales.order", "customer_id")]);

    expect(sql).toBe(["SELECT", "  t1.*,", "  t2.*", "FROM sales.order t1", 'LEFT JOIN sales."customer table" t2 ON t1.customer_id = t2.id'].join("\n"));
  });
});
