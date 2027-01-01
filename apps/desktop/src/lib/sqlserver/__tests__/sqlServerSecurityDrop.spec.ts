import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ executeQuery: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);

import { loadSqlServerDropFindings, sqlServerSecurityDropStatement } from "../sqlServerSecurityDrop";
import { searchSqlServerSecurables, sqlServerApplicablePermissions, sqlServerPermissionAllowsColumns, sqlServerSecurableClass } from "../sqlServerSecurables";

const rows = (...names: string[]) => ({ rows: names.map((name) => [name]) });

describe("SQL Server security drop", () => {
  beforeEach(() => vi.resetAllMocks());

  it("names each kind of object", () => {
    expect((["logins", "server_roles", "credentials", "users", "database_roles", "application_roles", "schemas"] as const).map((kind) => sqlServerSecurityDropStatement(kind, "a]b"))).toEqual([
      "DROP LOGIN [a]]b];",
      "DROP SERVER ROLE [a]]b];",
      "DROP CREDENTIAL [a]]b];",
      "DROP USER [a]]b];",
      "DROP ROLE [a]]b];",
      "DROP APPLICATION ROLE [a]]b];",
      "DROP SCHEMA [a]]b];",
    ]);
  });

  it("collects reasons, shortens long lists and skips checks that fail", async () => {
    api.executeQuery.mockImplementation(async (_id: string, _database: string, sql: string) => {
      if (sql.includes("sys.schemas")) return rows("s1", "s2", "s3", "s4", "s5", "s6");
      if (sql.includes("sys.sql_modules")) throw new Error("denied");
      return rows();
    });
    expect(await loadSqlServerDropFindings("c", "app", "users", "o'k")).toEqual([{ reason: "schemas", names: ["s1", "s2", "s3", "s4", "s5"], more: true, blocks: true }]);
    for (const [, database, sql] of api.executeQuery.mock.calls) {
      expect(database).toBe("app");
      expect(sql).toContain("N'o''k'");
    }
  });

  it("treats users of a credential as an effect, not as an obstacle", async () => {
    api.executeQuery.mockResolvedValue(rows("x"));
    expect((await loadSqlServerDropFindings("c", "master", "credentials", "cred")).map(({ reason, blocks }) => [reason, blocks])).toEqual([
      ["logins", false],
      ["proxies", false],
    ]);
  });
});

describe("SQL Server securables", () => {
  beforeEach(() => vi.resetAllMocks());

  it("names what was found the way GRANT needs it", async () => {
    api.executeQuery.mockResolvedValue({
      rows: [
        [0, 0, null, "app", "DATABASE"],
        [1, 7, "s", "t]1", "USER_TABLE"],
        [3, 5, null, "s", "SCHEMA"],
        [6, 9, "s", "ty", "TYPE"],
      ],
    });
    const { items, truncated } = await searchSqlServerSecurables("c", "app", "x'y");
    expect(truncated).toBe(false);
    expect(items.map((item) => item.target)).toEqual(["", "OBJECT::[s].[t]]1]", "SCHEMA::[s]", "TYPE::[s].[ty]"]);
    expect(items.map(sqlServerSecurableClass)).toEqual(["DATABASE", "OBJECT", "SCHEMA", "TYPE"]);
    expect(api.executeQuery.mock.calls[0]![2]).toContain("CHARINDEX(N'x''y'");
  });

  it("offers only permissions that fit the object type and exist on the server", () => {
    const item = (type_desc: string | null, cls = 1) => ({ class: cls, id: 1, class_desc: "", type_desc, target: "OBJECT::[a].[b]", permissions: [] });
    const known = ["ALTER", "EXECUTE", "RECEIVE", "SELECT"];
    expect(sqlServerApplicablePermissions(known, item("USER_TABLE"))).toEqual(["ALTER", "SELECT"]);
    expect(sqlServerApplicablePermissions(known, item("SQL_STORED_PROCEDURE"))).toEqual(["ALTER", "EXECUTE"]);
    expect(sqlServerApplicablePermissions(known, item(null, 3))).toEqual(known);
    expect(sqlServerPermissionAllowsColumns(item("VIEW"), "SELECT")).toBe(true);
    expect(sqlServerPermissionAllowsColumns(item("VIEW"), "ALTER")).toBe(false);
    expect(sqlServerPermissionAllowsColumns(item("SQL_STORED_PROCEDURE"), "REFERENCES")).toBe(false);
  });
});
