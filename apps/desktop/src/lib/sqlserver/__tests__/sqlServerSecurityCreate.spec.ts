import { describe, expect, it } from "vitest";
import type { TreeNode } from "@/types/database";
import { buildSqlServerCreateBatch, formatSqlServerCreateScript } from "../sqlServerCreateScript";
import {
  applySqlServerPasswordPolicy,
  buildSqlServerSecurityScript,
  canCreateSqlServerSecurityObject,
  emptySqlServerSecurityForm,
  sqlServerPlatformSupports,
  sqlServerSecurityCreateObjects,
  sqlServerSecurityFolderFor,
  sqlServerUserTypes,
  type SqlServerPlatform,
  type SqlServerSecurityCreateForm,
  type SqlServerSecurityObject,
} from "../sqlServerSecurityCreate";

const CURRENT: SqlServerPlatform = { engineEdition: 3, majorVersion: 16, containedDatabase: false };
const OLD: SqlServerPlatform = { ...CURRENT, majorVersion: 10 };
const AZURE: SqlServerPlatform = { ...CURRENT, engineEdition: 5, majorVersion: 12 };
const PASSWORD = "p'w]d-Secret1";

const form = (values: Partial<SqlServerSecurityCreateForm>) => ({ ...emptySqlServerSecurityForm(), ...values });
const sql = (object: SqlServerSecurityObject, values: Partial<SqlServerSecurityCreateForm>, platform = CURRENT) => buildSqlServerSecurityScript(object, form(values), platform, false).statements;

describe("SQL for each object", () => {
  it("creates a SQL login with policy, roles, mappings and status", () => {
    expect(
      sql("login", {
        name: "a]b",
        password: PASSWORD,
        defaultLanguage: "简体中文",
        disabled: true,
        memberOf: ["dbcreator"],
        mappings: [{ database: "d]b", user: "o'k", defaultSchema: "s", roles: ["db_datareader"] }],
      }),
    ).toEqual([
      "CREATE LOGIN [a]]b] WITH PASSWORD = N'p''w]d-Secret1' MUST_CHANGE, DEFAULT_DATABASE = [master], DEFAULT_LANGUAGE = [简体中文], CHECK_EXPIRATION = ON, CHECK_POLICY = ON;",
      "ALTER SERVER ROLE [dbcreator] ADD MEMBER [a]]b];",
      "EXEC [d]]b].sys.sp_executesql N'CREATE USER [o''k] FOR LOGIN [a]]b] WITH DEFAULT_SCHEMA = [s];';",
      "EXEC [d]]b].sys.sp_executesql N'ALTER ROLE [db_datareader] ADD MEMBER [o''k];';",
      "ALTER LOGIN [a]]b] DISABLE;",
    ]);
  });

  it("creates a Windows login without any password option", () => {
    expect(sql("login", { name: "DOM\\bob", authentication: "windows", password: PASSWORD, defaultDatabase: "" })).toEqual(["CREATE LOGIN [DOM\\bob] FROM WINDOWS;"]);
  });

  it("creates a server role with owner, members and parent roles", () => {
    expect(sql("server_role", { name: "r]1", owner: "sa", members: ["bob"], memberOf: ["diskadmin"] })).toEqual(["CREATE SERVER ROLE [r]]1] AUTHORIZATION [sa];", "ALTER SERVER ROLE [r]]1] ADD MEMBER [bob];", "ALTER SERVER ROLE [diskadmin] ADD MEMBER [r]]1];"]);
  });

  it("creates a credential with an optional secret", () => {
    expect(sql("credential", { name: "c]", identity: "it's", password: PASSWORD })).toEqual(["CREATE CREDENTIAL [c]]] WITH IDENTITY = N'it''s', SECRET = N'p''w]d-Secret1';"]);
    expect(sql("credential", { name: "c", identity: "id" })).toEqual(["CREATE CREDENTIAL [c] WITH IDENTITY = N'id';"]);
  });

  it("creates every user type and ignores fields of the other types", () => {
    const stale = { name: "u]", login: "l]", password: PASSWORD, defaultSchema: "s" };
    expect(sql("user", { ...stale, ownedSchemas: ["o]"], memberOf: ["db_owner"] })).toEqual(["CREATE USER [u]]] FOR LOGIN [l]]] WITH DEFAULT_SCHEMA = [s];", "ALTER AUTHORIZATION ON SCHEMA::[o]]] TO [u]]];", "ALTER ROLE [db_owner] ADD MEMBER [u]]];"]);
    expect(sql("user", { ...stale, userType: "without_login" })).toEqual(["CREATE USER [u]]] WITHOUT LOGIN WITH DEFAULT_SCHEMA = [s];"]);
    expect(sql("user", { ...stale, userType: "password" })).toEqual(["CREATE USER [u]]] WITH PASSWORD = N'p''w]d-Secret1', DEFAULT_SCHEMA = [s];"]);
    expect(sql("user", { name: "DOM\\bob", userType: "windows" })).toEqual(["CREATE USER [DOM\\bob];"]);
    expect(sql("user", { name: "bob", login: "DOM\\bob", userType: "windows" })).toEqual(["CREATE USER [bob] FOR LOGIN [DOM\\bob];"]);
  });

  it("creates database roles, application roles and schemas", () => {
    expect(sql("database_role", { name: "r]", owner: "dbo", ownedSchemas: ["s"], members: ["m'"] })).toEqual(["CREATE ROLE [r]]] AUTHORIZATION [dbo];", "ALTER AUTHORIZATION ON SCHEMA::[s] TO [r]]];", "ALTER ROLE [r]]] ADD MEMBER [m'];"]);
    expect(sql("application_role", { name: "a]", password: PASSWORD, defaultSchema: "s", ownedSchemas: ["s"] })).toEqual(["CREATE APPLICATION ROLE [a]]] WITH PASSWORD = N'p''w]d-Secret1', DEFAULT_SCHEMA = [s];", "ALTER AUTHORIZATION ON SCHEMA::[s] TO [a]]];"]);
    expect(sql("schema", { name: "s]'", owner: "dbo" })).toEqual(["EXEC sys.sp_executesql N'CREATE SCHEMA [s]]''] AUTHORIZATION [dbo];';"]);
  });

  it("uses the old role procedures, outside a transaction, before SQL Server 2012", () => {
    const script = buildSqlServerSecurityScript("user", form({ name: "u'", userType: "without_login", memberOf: ["r"] }), OLD, false);
    expect(script.statements[1]).toBe("EXEC sys.sp_addrolemember N'r', N'u''';");
    expect(buildSqlServerCreateBatch(script)).not.toContain("TRANSACTION");
    expect(sql("login", { name: "l", authentication: "windows", memberOf: ["sysadmin"] }, OLD)[1]).toBe("EXEC sys.sp_addsrvrolemember N'l', N'sysadmin';");
  });

  it("never puts a password in the masked script", () => {
    const cases: [SqlServerSecurityObject, Partial<SqlServerSecurityCreateForm>][] = [
      ["login", {}],
      ["credential", { identity: "id" }],
      ["user", { userType: "password" }],
      ["application_role", {}],
    ];
    for (const [object, values] of cases) {
      const text = formatSqlServerCreateScript(buildSqlServerSecurityScript(object, form({ name: "n", password: PASSWORD, ...values }), CURRENT, true));
      expect(text, object).toContain("N'******'");
      expect(text, object).not.toMatch(/Secret1/);
    }
  });
});

describe("form rules", () => {
  it("follows the SSMS password policy dependencies", () => {
    const value = form({ enforcePolicy: false });
    applySqlServerPasswordPolicy(value);
    expect([value.enforceExpiration, value.mustChange]).toEqual([false, false]);
    const partial = form({ enforceExpiration: false });
    applySqlServerPasswordPolicy(partial);
    expect([partial.enforcePolicy, partial.mustChange]).toEqual([true, false]);
  });

  it("requires the fields each object needs", () => {
    const can = (object: SqlServerSecurityObject, values: Partial<SqlServerSecurityCreateForm>) => canCreateSqlServerSecurityObject(object, form(values));
    expect(can("schema", { name: "  " })).toBe(false);
    expect(can("schema", { name: "s" })).toBe(true);
    expect(can("login", { name: "l" })).toBe(false);
    expect(can("login", { name: "l", password: "a", confirmPassword: "b" })).toBe(false);
    expect(can("login", { name: "l", password: "a", confirmPassword: "a" })).toBe(true);
    expect(can("login", { name: "l", authentication: "windows", mappings: [{ database: "d", user: " ", defaultSchema: "", roles: [] }] })).toBe(false);
    expect(can("credential", { name: "c", identity: "i" })).toBe(true);
    expect(can("credential", { name: "c", identity: "i", confirmPassword: "x" })).toBe(false);
    expect(can("user", { name: "u" })).toBe(false);
    expect(can("user", { name: "u", login: "l" })).toBe(true);
    expect(can("user", { name: "u", userType: "without_login", password: "left over" })).toBe(true);
  });

  it("limits objects and user types to what the platform has", () => {
    expect(["login", "server_role", "credential", "user"].map((object) => sqlServerPlatformSupports(object as SqlServerSecurityObject, AZURE))).toEqual([false, false, false, true]);
    expect(sqlServerPlatformSupports("server_role", OLD)).toBe(false);
    expect(sqlServerPlatformSupports("server_role", { engineEdition: null, majorVersion: null, containedDatabase: false })).toBe(true);
    expect(sqlServerUserTypes(CURRENT)).not.toContain("password");
    expect(sqlServerUserTypes({ ...CURRENT, containedDatabase: true })).toContain("password");
    expect(sqlServerUserTypes(AZURE)).toEqual(["login", "without_login", "password"]);
  });
});

describe("menu objects", () => {
  const group = (kind: string, unsupported = false, database?: string) =>
    ({ id: `f:${kind}`, type: "sqlserver-security-group", label: kind, sqlServerSecurityKind: kind, database, children: unsupported ? [{ id: "n", type: "sqlserver-security-notice", label: "sqlServerSecurity.notices.unsupported" }] : [] }) as TreeNode;

  it("offers the matching object on a folder and all of them on the security folder", () => {
    expect(sqlServerSecurityCreateObjects(group("logins"))).toEqual(["login"]);
    expect(sqlServerSecurityCreateObjects(group("schemas", false, "app"))).toEqual(["schema"]);
    expect(sqlServerSecurityCreateObjects(group("application_roles", false, "app"))).toEqual(["application_role"]);
    expect(sqlServerSecurityCreateObjects({ id: "f", type: "sqlserver-security", label: "", children: [] })).toEqual(["login", "server_role", "credential"]);
    expect(sqlServerSecurityCreateObjects({ id: "f", type: "sqlserver-security", label: "", database: "app", children: [] })).toEqual(["user", "database_role", "application_role", "schema"]);
    expect(sqlServerSecurityCreateObjects({ id: "t", type: "table", label: "", database: "app" })).toEqual([]);
  });

  it("hides objects the server does not support", () => {
    expect(sqlServerSecurityCreateObjects(group("server_roles", true))).toEqual([]);
    expect(sqlServerSecurityCreateObjects({ id: "f", type: "sqlserver-security", label: "", children: [group("server_roles", true), group("logins")] })).toEqual(["login", "credential"]);
  });

  it("finds the folder to refresh", () => {
    const folder: TreeNode = { id: "f", type: "sqlserver-security", label: "", database: "app" };
    expect(sqlServerSecurityFolderFor(folder, "user").id).toBe("f:users");
    expect(sqlServerSecurityFolderFor(folder, "application_role").id).toBe("f:application_roles");
    expect(sqlServerSecurityFolderFor(group("logins"), "login").id).toBe("f:logins");
  });
});
