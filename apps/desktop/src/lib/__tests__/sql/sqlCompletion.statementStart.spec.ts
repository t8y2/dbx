import { describe, expect, it } from "vitest";
import { buildSqlCompletionItems, getSqlCompletionContext, shouldAutoOpenSqlCompletion } from "@/lib/sql/sqlCompletion";

function options(databaseType = "mysql") {
  return { databaseType: databaseType as never };
}

describe("SQL completion after a semicolon-free statement line (#18063)", () => {
  it("starts a fresh statement block for a new line with a typed statement prefix", () => {
    const sql = "show create table `dwd`.`t_dwd`\ndr";
    const context = getSqlCompletionContext(sql, sql.length, options());

    expect(context.prefix).toBe("dr");
    expect(context.showCreateTableTarget).toBeUndefined();
    expect(context.selectListColumnContext).toBe(false);
    expect(shouldAutoOpenSqlCompletion(sql, sql.length, options(), context)).toBe(true);
    expect(buildSqlCompletionItems(sql, sql.length, { ...options(), tables: [], columnsByTable: new Map() }).map((item) => item.label)).toContain("DROP");
  });

  it.each(["d", "dr", "DR", "dro", "drop", "drop ", "drop t", "sel", "SEL", "upd", "UPD", "create ", "alter "])("starts a new statement for the evolving keyword input %s after SHOW CREATE TABLE", (input) => {
    const sql = `show create table t\n${input}`;
    const context = getSqlCompletionContext(sql, sql.length, options());

    expect(context.showCreateTableTarget).toBeUndefined();
    expect(context.selectListColumnContext).toBe(false);
  });

  it("does not mistake a column prefix for a statement in a multi-line SELECT", () => {
    expect(getSqlCompletionContext("select a,\ndr", "select a,\ndr".length, options()).selectListColumnContext).toBe(true);
    const continuedContexts = ["select * from t where\ndr", "select * from t order by\ndr", "update t\nset\ndr", "select * from users u\njoin\ndr", "select * from users u\njoin users v\non\ndr", "select * from users\nunion\ndr"];
    for (const sql of continuedContexts) {
      const context = getSqlCompletionContext(sql, sql.length, options());
      expect(context.showCreateTableTarget, sql).toBeUndefined();
      expect(context.referencedTables.length, sql).toBeGreaterThan(0);
    }
    expect(getSqlCompletionContext("select a, -- comment\ndr", "select a, -- comment\ndr".length, options()).selectListColumnContext).toBe(true);
    expect(getSqlCompletionContext("select case\nwhen dr", "select case\nwhen dr".length, options()).selectListColumnContext).toBe(true);
    for (const sql of ["select\ns", "select\ndr", "select distinct\ns", "select distinct\ndr", "select\nselected_at", "select distinct\nselected_at", "select case\nthen dr"]) {
      expect(getSqlCompletionContext(sql, sql.length, options()).selectListColumnContext, sql).toBe(true);
    }

    const longerColumnSql = "select a,\ndriver_id";
    expect(getSqlCompletionContext(longerColumnSql, longerColumnSql.length, options()).selectListColumnContext).toBe(true);
    const selectedColumnSql = "select a,\nselected_at";
    expect(getSqlCompletionContext(selectedColumnSql, selectedColumnSql.length, options()).selectListColumnContext).toBe(true);

    const updateSql = "update t\nset a = 1";
    expect(getSqlCompletionContext(updateSql, updateSql.length, options()).prefix).toBe("");

    const columnPrefixSql = "SELECT * FROM users WHERE id = #{id};\nsel";
    expect(getSqlCompletionContext(columnPrefixSql, columnPrefixSql.length, options()).referencedTables.map((table) => table.name)).toEqual(["users"]);
  });
});
