// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { isAggregateTableProjection, mysqlTableProjection } from "../mysqlTableProjection";
import { buildTableSelectSql } from "../tableSelectSql";
import { loadDataGridConditionHistory, rememberDataGridConditionHistory } from "@/lib/dataGrid/dataGridConditionHistory";
import * as api from "@/lib/backend/api";
const cols = ["Id", "a,b", "a`b", "数量", "$&"];
it("accepts known fields in input order and re-quotes MySQL names", () => {
  expect(mysqlTableProjection("id, `a,b`, `a``b`, 数量", cols)).toEqual({ sql: "`Id`, `a,b`, `a``b`, `数量`", aggregate: false });
  expect(mysqlTableProjection("count(1), sum(数量), MAX(Id)", cols)).toEqual({ sql: "COUNT(1), SUM(`数量`), MAX(`Id`)", aggregate: true });
  expect(mysqlTableProjection(" * ", cols)?.sql).toBe("");
});
it.each(["Id;", ",Id", "Id,", "Id,id", "Id from t", "unknown", "SUM(*)", "COUNT(1),Id", "Id FROM users --", "sleep(2)", "(select 1)", "`Id` --", "id;delete from x"])("rejects extra clauses and invalid projections %s", (value) => {
  expect(mysqlTableProjection(value, cols)).toBeNull();
});
it("keeps the existing WHERE and paging and never falls back to a wildcard when the dialect output is unexpected", async () => {
  const builder = vi.spyOn(api, "buildTableSelectSql").mockResolvedValue("SELECT * FROM `orders` WHERE x = 4 LIMIT 20 OFFSET 20");
  try {
    const base = { databaseType: "mysql" as const, tableName: "orders", columns: cols, whereInput: "x = 4", limit: 20, offset: 20, orderBy: "Id" };
    expect(await buildTableSelectSql({ ...base, tableSelectInput: "`$&`,ID" })).toBe("SELECT `$&`, `Id` FROM `orders` WHERE x = 4 LIMIT 20 OFFSET 20");
    expect(await buildTableSelectSql({ ...base, tableSelectInput: "COUNT(1)" })).toMatch(/^SELECT COUNT\(1\) FROM/);
    expect(builder).toHaveBeenLastCalledWith(expect.objectContaining({ orderBy: undefined, limit: 20, offset: 20, whereInput: "x = 4" }));
    builder.mockResolvedValue("unexpected");
    await expect(buildTableSelectSql({ ...base, tableSelectInput: "Id" })).rejects.toThrow();
  } finally {
    builder.mockRestore();
  }
});
it("recalls the latest 20 distinct projections per connection, database, schema and table", () => {
  const scope = { connectionId: "a", database: "db", schema: "main", tableName: "orders" };
  for (let i = 0; i < 24; i++) rememberDataGridConditionHistory("select", scope, "id" + i);
  rememberDataGridConditionHistory("select", scope, "id20");
  const history = loadDataGridConditionHistory("select", scope);
  expect(history).toHaveLength(20);
  expect(history.slice(0, 2)).toEqual(["id20", "id23"]);
  expect(loadDataGridConditionHistory("select", { ...scope, schema: "other" })).toHaveLength(0);
  expect(loadDataGridConditionHistory("where", scope)).toHaveLength(0);
});

it("distinguishes aggregate functions from literal column names when counting or exporting rows", () => {
  expect(isAggregateTableProjection("`COUNT(1)`, `a(b`")).toBe(false);
  expect(isAggregateTableProjection("count (1)")).toBe(true);
  expect(isAggregateTableProjection("SUM(`a(b`), AVG(id)")).toBe(true);
  expect(isAggregateTableProjection(undefined)).toBe(false);
});

it("classifies aggregate results before metadata is available without allowing an unknown column through the SQL builder", () => {
  const input = "SUM(unloaded_column)";
  expect(isAggregateTableProjection(input)).toBe(true);
  expect(mysqlTableProjection(input, ["SUM(unloaded_column)"])).toBeNull();
});
