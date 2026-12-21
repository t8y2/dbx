import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sqlShortcutListDisplaySql } from "@/lib/sql/sqlShortcutActions";
import type { SqlShortcutAction } from "@/types/database";

function action(overrides: Partial<SqlShortcutAction> = {}): SqlShortcutAction {
  return {
    id: "custom",
    label: "custom",
    shortcut: "Mod+Shift+3",
    sql: "SELECT * FROM ${table}",
    enabled: true,
    ...overrides,
  };
}

// Issue #17163: a scoped custom action keeps an edited body under
// sqlByDatabaseType[db] while `sql` stays the fallback default, so the settings
// table showed the stale default after editing the template.
describe("sqlShortcutListDisplaySql (#17163)", () => {
  it("shows the edited body for a database-scoped custom action", () => {
    const scoped = action({
      databaseTypes: ["transwarp"],
      sql: "show partitions ${table}",
      sqlByDatabaseType: { transwarp: "select dt, count(*) as cnt\nfrom ${table}\ngroup by dt" },
    });
    expect(sqlShortcutListDisplaySql(scoped)).toBe("select dt, count(*) as cnt\nfrom ${table}\ngroup by dt");
  });

  it("prefers the first scoped database that has an edited body", () => {
    const scoped = action({
      databaseTypes: ["mysql", "postgres"],
      sql: "SELECT 1 FROM ${table}",
      sqlByDatabaseType: { postgres: "SELECT 2 FROM ${table}" },
    });
    expect(sqlShortcutListDisplaySql(scoped)).toBe("SELECT 2 FROM ${table}");
  });

  it("shows the edited body when only a later scoped database was edited", () => {
    const scoped = action({
      databaseTypes: ["mysql", "postgres", "oracle"],
      sql: "SELECT 1 FROM ${table}",
      sqlByDatabaseType: { oracle: "SELECT 3 FROM ${table}" },
    });
    expect(sqlShortcutListDisplaySql(scoped)).toBe("SELECT 3 FROM ${table}");
  });

  it("falls back to the default sql when no scoped database has an override", () => {
    const scoped = action({
      databaseTypes: ["mysql", "postgres"],
      sql: "SELECT 1 FROM ${table}",
    });
    expect(sqlShortcutListDisplaySql(scoped)).toBe("SELECT 1 FROM ${table}");
  });

  it("uses the default sql for an all-databases action", () => {
    const plain = action({ sql: "SELECT COUNT(*) FROM ${table}" });
    expect(sqlShortcutListDisplaySql(plain)).toBe("SELECT COUNT(*) FROM ${table}");
  });
});

// The settings table used to call sqlShortcutDisplaySql(action) without a
// database type, so the edited per-database template never reached the column.
describe("settings SQL shortcut list wiring (#17163)", () => {
  it("resolves the list column through sqlShortcutListDisplaySql", () => {
    const source = readFileSync(new URL("../../../components/editor/EditorSettingsDialog.vue", import.meta.url), "utf8");
    const fnStart = source.indexOf("function sqlShortcutListSql(action: SqlShortcutAction): string");
    expect(fnStart).toBeGreaterThan(-1);
    const fnSource = source.slice(fnStart, source.indexOf("\n}", fnStart));
    expect(fnSource).toContain("sqlShortcutListDisplaySql(action)");
    expect(fnSource).not.toContain("sqlShortcutDisplaySql(action)");
    expect(source).toContain("sqlShortcutListSql(action)");
  });
});
