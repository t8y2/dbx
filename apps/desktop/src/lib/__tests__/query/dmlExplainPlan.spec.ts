import { describe, expect, it } from "vitest";
import { flattenExplainPlanNodes, parseExplainResult } from "@/lib/diagram/explainPlan";
import type { QueryResult } from "@/types/database";

function result(plan: unknown): QueryResult {
  return { columns: ["EXPLAIN"], rows: [[JSON.stringify(plan)]], affected_rows: 0, execution_time_ms: 1 };
}

describe("MySQL estimated DML plans", () => {
  it.each(["insert", "replace"])("shows the %s target and the source SELECT's index", (operation) => {
    const plan = {
      query_block: {
        select_id: 1,
        table: { [operation]: true, table_name: "dest", access_type: "ALL" },
        insert_from: { table: { table_name: "src", access_type: "range", key: "PRIMARY", rows_examined_per_scan: 4 } },
      },
    };
    const nodes = flattenExplainPlanNodes(parseExplainResult("mysql", result(plan)).nodes);
    expect(nodes[0].rows).toBeUndefined();
    expect(nodes.find((node) => node.relation === "dest")?.nodeType).toContain(operation.toUpperCase());
    expect(nodes.find((node) => node.relation === "src")).toMatchObject({ nodeType: "range", index: "PRIMARY", rows: "4" });
  });

  it.each(["update", "delete"])("marks only the %s target in a join", (operation) => {
    const nested_loop = [{ table: { [operation]: true, table_name: "dest", access_type: "range", key: "PRIMARY" } }, { table: { table_name: "src", access_type: "eq_ref" } }];
    const [root] = parseExplainResult("mysql", result({ query_block: { nested_loop } })).nodes;
    expect(root.children).toMatchObject([{ nodeType: `${operation.toUpperCase()} (range)`, index: "PRIMARY" }, { nodeType: "eq_ref" }]);
  });
});

describe("PostgreSQL estimated DML plans", () => {
  it.each(["Insert", "Update", "Delete", "Merge"])("identifies %s and preserves the source scan", (operation) => {
    const plan = {
      "Node Type": "ModifyTable",
      Operation: operation,
      "Relation Name": "inventory",
      "Plan Rows": 0,
      Plans: [{ "Node Type": "Index Scan", "Index Name": "inventory_pkey", "Plan Rows": 1 }],
    };
    const [root] = parseExplainResult("postgres", result([{ Plan: plan }])).nodes;
    expect(root).toMatchObject({ nodeType: operation, title: `${operation} on inventory`, rows: "0", children: [{ nodeType: "Index Scan", index: "inventory_pkey", rows: "1" }] });
  });
});
