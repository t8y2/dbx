import { describe, expect, it } from "vitest";
import type { DatabaseType } from "@/types/database";
import { buildSqlCompletionItemsFromContext } from "@/lib/sql/sqlCompletion";
import { analyzeSqlCompletion } from "@/lib/sql/sqlCompletionAnalysis";

describe.each([false, true])("clause keywords after MySQL placeholders, semantic=%s (#7216)", (semanticCompletionEnabled) => {
  function complete(sql: string, enabledSyntaxes: string[] = ["positional", "mybatis", "shell"], databaseType: DatabaseType = "mysql") {
    const { completionContext } = analyzeSqlCompletion({ sql, cursor: sql.length, databaseType, semanticCompletionEnabled, parameterOptions: { enabledSyntaxes } });
    const items = buildSqlCompletionItemsFromContext(completionContext, { databaseType, keywordCase: "upper", tables: [{ name: "users" }], columnsByTable: new Map([["users", [{ name: "order_id", table: "users" }]]]) });
    return { completionContext, items };
  }
  it.each(["?", "${id}", "#{item.id}"])("ranks ORDER and ORDER BY ahead of ORD and matching fields after %s", (value) => {
    const { items } = complete(`SELECT * FROM users WHERE id = ${value} ord`);
    expect(items.slice(0, 2).map((i) => i.label)).toEqual(["ORDER", "ORDER BY"]);
    expect(items.some((i) => i.label === "order_id")).toBe(true);
  });
  it.each(["doris", "starrocks", "sqlite", "duckdb", "clickhouse"] as const)("recognizes enabled predicate values in %s", (dialect) => {
    for (const value of ["?", "${id}", "#{id}", "/* value */ ? /* end */"]) {
      const sql = `SELECT * FROM users WHERE id = ${value} ord`;
      expect(complete(sql, undefined, dialect).completionContext.afterConditionExpression, sql).toBe(true);
      expect(complete(sql, [], dialect).completionContext.afterConditionExpression, sql).toBeFalsy();
    }
  });
  it("distinguishes a positional parameter in a value slot from a PostgreSQL JSON operator", () => {
    for (const operator of ["=", "ILIKE", "NOT ILIKE", "~", "IS DISTINCT FROM"]) {
      const sql = `SELECT * FROM users WHERE name ${operator} ? ord`;
      expect(complete(sql, undefined, "postgres").completionContext.afterConditionExpression, sql).toBe(true);
    }
    expect(complete("SELECT * FROM users WHERE id = /* comment */ ? ord", undefined, "postgres").items[0]?.label).toBe("ORDER");
    expect(complete("SELECT * FROM users WHERE name REGEXP ? ord").items[0]?.label).toBe("ORDER");
    for (const value of ["payload ?", "payload /* ignored */ ?", "payload @?", "payload ?|", "payload ?&"]) {
      expect(complete(`SELECT * FROM users WHERE ${value} ord`, undefined, "postgres").completionContext.afterConditionExpression).toBeFalsy();
    }
  });
  it("ignores placeholder openings inside quoted identifiers", () => {
    for (const name of ["foo#{bar", "foo${bar"]) expect(complete("SELECT `" + name + "` FROM users WHERE id = 1 ord").items[0]?.label).toBe("ORDER");
  });
  it("also recognizes a finished join predicate and HAVING clause", () => {
    expect(complete("SELECT * FROM users u JOIN users v ON u.id = ? ord").completionContext.afterJoinCondition).toBe(true);
    expect(complete("SELECT id FROM users GROUP BY id HAVING COUNT(*) > #{min} ord").items[0]?.label).toBe("ORDER");
  });
  it("does not complete a predicate after an operator, invalid or disabled syntax, or a PostgreSQL JSON operator", () => {
    for (const value of ["? +", "${}", "${id", "${id} +"]) expect(complete(`SELECT * FROM users WHERE id = ${value} ord`).completionContext.afterConditionExpression).toBeFalsy();
    for (const value of ["?", "${id}"]) expect(complete(`SELECT * FROM users WHERE id = ${value} ord`, []).completionContext.afterConditionExpression).toBeFalsy();
    expect(complete("SELECT * FROM users WHERE payload ? ord", ["positional"], "postgres").completionContext.afterConditionExpression).toBeFalsy();
  });
});
