import { describe, expect, it } from "vitest";
import type { SqlServerLoginMapping, SqlServerSecurables, SqlServerSecurityDetail } from "@/types/sqlServerSecurity";
import { sqlServerPermissionLabel, sqlServerSecurableTypeLabel } from "../sqlServerPermissionLabels";
import { sortSqlServerLoginMappings, sqlServerSecurityPropertiesScript } from "../sqlServerSecurityProperties";

const detail = (kind: SqlServerSecurityDetail["kind"]): SqlServerSecurityDetail => ({ kind, name: "n", properties: [], ddl: "CREATE X;" });
const securables = (value: Partial<SqlServerSecurables>): SqlServerSecurables => ({ items: [], truncated: false, limited: false, ddl: "", ...value });

describe("SQL Server security properties", () => {
  it("adds the permissions to the script of database principals", () => {
    expect(sqlServerSecurityPropertiesScript(detail("users"), securables({ ddl: "GRANT CONNECT TO [n];" }))).toBe("CREATE X;\n\nGRANT CONNECT TO [n];\n");
    expect(sqlServerSecurityPropertiesScript(detail("users"), securables({}))).toBe("CREATE X;\n");
    expect(sqlServerSecurityPropertiesScript(detail("logins"), null)).toBe("CREATE X;\n");
  });

  it("states in the script when permissions are missing", () => {
    for (const missing of [null, securables({ unavailable: "permission_denied" })]) {
      expect(sqlServerSecurityPropertiesScript(detail("database_roles"), missing)).toContain("could not be read");
    }
  });

  it("lists mapped databases first and keeps the server order otherwise", () => {
    const item = (database: string, status: SqlServerLoginMapping["status"]): SqlServerLoginMapping => ({ database, status, roles: [] });
    const sorted = sortSqlServerLoginMappings([item("a", "unmapped"), item("b", "offline"), item("c", "mapped"), item("d", "no_access"), item("e", "mapped")]);
    expect(sorted.map((mapping) => mapping.database)).toEqual(["c", "e", "b", "d", "a"]);
  });

  it("translates known names for Chinese only and keeps unknown ones", () => {
    expect(sqlServerPermissionLabel("SELECT", "zh-CN")).toBe("选择");
    expect(sqlServerPermissionLabel("SELECT", "zh-TW")).toBe("選取");
    expect(sqlServerPermissionLabel("SELECT", "fr")).toBe("SELECT");
    expect(sqlServerPermissionLabel("ALTER ANY SENSITIVITY CLASSIFICATION", "zh-CN")).toBe("ALTER ANY SENSITIVITY CLASSIFICATION");
    expect(sqlServerPermissionLabel("constructor", "zh-CN")).toBe("constructor");
    expect(sqlServerSecurableTypeLabel("USER_TABLE", "zh-CN")).toBe("表");
    expect(sqlServerSecurableTypeLabel("USER_TABLE", "en")).toBe("USER TABLE");
  });
});
