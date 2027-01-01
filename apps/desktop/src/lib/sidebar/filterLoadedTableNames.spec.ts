import { it, expect } from "vitest";
import type { TreeNode } from "@/types/database";
import { filterLoadedTableNames as filter } from "./filterLoadedTableNames";
const db = (label: string): TreeNode => ({ id: label, label, type: "database", children: [...["Users", "Role", "p|q"].map((name) => ({ type: "table" as const, id: label + name, label: name })), { type: "load-more", id: "next", label: "next" }] });
it("combines separate literal alternatives without losing pagination or the original list", () => {
  const original = [db("dev"), db("qa"), db("orders")];
  const result = filter(original, "Dev| QA", "role|USER");
  expect(result.map((n) => n.id)).toEqual(["dev", "qa"]);
  expect(result[1].children?.map((n) => n.label)).toEqual(["Users", "Role", "next"]);
  expect(filter(original, "", "p\\|q")[2].children?.map((n) => n.label)).toEqual(["p|q", "next"]);
  expect(filter(original, "orders", "")[0].children).toHaveLength(4);
  expect(filter(original, "", "|")).toBe(original);
});

it("keeps ancestor paths to matching subpartitions without counting columns or a pager as hits", () => {
  const row = (type: TreeNode["type"], label: string, children?: TreeNode[]): TreeNode => ({ id: label, label, type, children });
  const pager = row("load-more", "next");
  const child = row("table", "Q2");
  const year = row("table", "year", [row("group-partitions", "quarters", [row("table", "Q1"), child, pager])]);
  const parts = row("group-partitions", "years", [year, pager]);
  const table = row("table", "orders", [row("group-columns", "columns"), parts]);
  const original = [row("database", "dev", [table]), row("database", "prod", [table])];
  const filtered = filter(original, "dev", "Q2");
  expect(filtered).toHaveLength(1);
  const path = filtered[0].children![0];
  expect(path.children?.map((x) => x.label)).toEqual(["years"]);
  expect(path.children?.[0].children?.[0].children?.[0].children).toEqual([child, pager]);
  expect(filter(original, "dev", "absent")[0].children).toEqual([]);
  expect(table.children).toHaveLength(2);
  expect(parts.children?.[0]).toBe(year);
});

it.each(["mongo-db", "vector-database", "redis-db", "linked-server-catalog"] as const)("respects the visible %s scope instead of a local execution database", (type) => {
  const rows = ["qa", "prod"].map((label) => ({ id: label, label, type, linkedCatalog: type === "linked-server-catalog" ? label : undefined, database: type === "linked-server-catalog" ? "master" : label, children: [{ type: "view" as const, id: "orders", label: "orders", database: "master" }] }));
  expect(filter(rows, "qa", "orders")).toEqual([rows[0]]);
  expect(filter(rows, "master", "orders")).toEqual([]);
});
it.each(["mongo-collection", "mongo-bucket", "vector-collection", "dynamodb-table", "elasticsearch-index", "view", "materialized_view"] as const)("filters loaded %s names", (type) => {
  const rows = ["sales", "users"].map((label) => ({ id: label, label, type, database: "qa" }));
  expect(filter(rows, "qa", "user")).toEqual([rows[1]]);
  expect(filter(rows, "prod", "user")).toEqual([]);
});
it("treats only connection-root schemas as database entries", () => {
  const schemas = ["hr", "acct"].map((label) => ({ id: label, label, type: "schema" as const, schema: label, connectionId: "oracle", database: "service", children: [{ type: "table" as const, id: "orders", label: "orders", database: "service" }] }));
  expect(filter(schemas, "hr", "order", (id) => id === "oracle")).toEqual([schemas[0]]);
  const dbNode = { ...db("dev"), children: schemas };
  expect(filter([dbNode], "dev", "order", () => true)).toEqual([dbNode]);
});
