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

  it("does not split a multi-line SELECT or UPDATE statement", () => {
    const selectSql = "select a,\ndescription";
    expect(getSqlCompletionContext(selectSql, selectSql.length, options()).selectListColumnContext).toBe(true);

    const updateSql = "update t\nset a = 1";
    expect(getSqlCompletionContext(updateSql, updateSql.length, options()).prefix).toBe("");

    const columnPrefixSql = "SELECT * FROM users WHERE id = #{id};\nsel";
    expect(getSqlCompletionContext(columnPrefixSql, columnPrefixSql.length, options()).referencedTables.map((table) => table.name)).toEqual(["users"]);
  });
});
