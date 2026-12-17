import { describe, expect, it } from "vitest";
import { BUILTIN_SQL_SHORTCUT_COUNT_ID, buildSqlShortcutExecutionSql, DEFAULT_SQL_SHORTCUTS, type SqlShortcutAction } from "@/lib/sql/sqlShortcutActions";
import { resolveSqlShortcutTableToken } from "@/lib/sql/sqlShortcutTableTarget";
import { DEFAULT_SQL_SHORTCUT_SELECT_LIMIT } from "@/lib/sql/sqlDialectSelectLimit";
import { buildSqlCompletionItems } from "@/lib/sql/sqlCompletion";

const selectLimit: SqlShortcutAction = {
  id: "builtin-select-limit",
  label: "Select first N rows",
  shortcut: "Mod+Shift+1",
  kind: "select-limit",
  limit: DEFAULT_SQL_SHORTCUT_SELECT_LIMIT,
  sql: "SELECT *\nFROM ${table}\nLIMIT 10",
};

const customTemplate: SqlShortcutAction = {
  id: "custom",
  label: "custom",
  shortcut: "Mod+Shift+9",
  sql: "SELECT COUNT(*) FROM ${table}",
};

describe("SQL quick actions follow the formatter keyword case (#17301)", () => {
  it("generates lower-case keywords for the select-limit action when configured", () => {
    expect(buildSqlShortcutExecutionSql(selectLimit, "u", "postgres", "lower")).toBe("select *\nfrom u\nlimit 10");
  });

  it("keeps the canonical upper-case template for upper, preserve and the default", () => {
    expect(buildSqlShortcutExecutionSql(selectLimit, "u", "postgres", "upper")).toBe("SELECT *\nFROM u\nLIMIT 10");
    expect(buildSqlShortcutExecutionSql(selectLimit, "u", "postgres", "preserve")).toBe("SELECT *\nFROM u\nLIMIT 10");
    expect(buildSqlShortcutExecutionSql(selectLimit, "u", "postgres")).toBe("SELECT *\nFROM u\nLIMIT 10");
  });

  it("keeps the dialect-specific select-limit syntax while re-casing only keywords", () => {
    expect(buildSqlShortcutExecutionSql(selectLimit, "u", "sqlserver", "lower")).toBe("select top 10 *\nfrom u");
    expect(buildSqlShortcutExecutionSql(selectLimit, "u", "oracle", "lower")).toBe("select *\nfrom u\nwhere ROWNUM <= 10");
  });

  it("re-cases the built-in count template but leaves a custom template as the user wrote it", () => {
    const count = DEFAULT_SQL_SHORTCUTS.find((item) => item.id === BUILTIN_SQL_SHORTCUT_COUNT_ID)!;
    expect(buildSqlShortcutExecutionSql(count, "u", "postgres", "lower")).toBe("select COUNT(*) as row_count from u");
    expect(buildSqlShortcutExecutionSql(customTemplate, "u", "postgres", "lower")).toBe("SELECT COUNT(*) FROM u");
  });

  it("keeps alias-qualified keyword suggestions in the configured case", () => {
    const sql = "select u. from users u";
    const options = { tables: [{ name: "users", schema: "public", type: "table" as const }], columnsByTable: new Map(), databaseType: "postgres" as const };
    const lower = buildSqlCompletionItems(sql, sql.length, { ...options, keywordCase: "lower" });
    const upper = buildSqlCompletionItems(sql, sql.length, { ...options, keywordCase: "upper" });
    const keywordLabels = (items: typeof lower) => items.filter((item) => item.type === "keyword").map((item) => item.label);
    expect(keywordLabels(lower).length).toBeGreaterThan(0);
    expect(keywordLabels(lower).every((label) => label === label.toLowerCase())).toBe(true);
    expect(keywordLabels(upper).every((label) => label === label.toUpperCase())).toBe(true);
  });

  it("resolves the table alias under the cursor and then applies the configured keyword case", () => {
    const sql = "select * from users u";
    const alias = sql.lastIndexOf(" u") + 1;
    const token = resolveSqlShortcutTableToken(sql, { from: alias, to: alias, empty: true, head: alias }, "postgres");
    expect(token).toBe("u");
    expect(buildSqlShortcutExecutionSql(selectLimit, token!, "postgres", "lower")).toBe("select *\nfrom u\nlimit 10");
  });
});
