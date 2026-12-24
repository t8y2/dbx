import { describe, expect, it } from "vitest";
import type { SqlServerSecurityDetail } from "@/types/sqlServerSecurity";
import { buildSqlServerCreateBatch, formatSqlServerCreateScript } from "../sqlServerCreateScript";
import {
  buildSqlServerSecurityChanges,
  parseSqlServerStepError,
  sqlServerSecurityChangedFolders,
  sqlServerSecurityChangeRisks,
  sqlServerSecurityChangeScript,
  sqlServerSecurityEditForm,
  type SqlServerPermissionChange,
  type SqlServerSecurityChanges,
  type SqlServerSecurityEditForm,
} from "../sqlServerSecurityEdit";

const LOGIN: SqlServerSecurityDetail = {
  kind: "logins",
  name: "app]x",
  properties: [
    { key: "disabled", value: false },
    { key: "connect_denied", value: false },
    { key: "default_database", value: "master" },
    { key: "default_language", value: "us_english" },
    { key: "password_policy", value: true },
    { key: "password_expiration", value: false },
  ],
  member_of: ["dbcreator"],
  ddl: "",
};

function changes(detail: SqlServerSecurityDetail, edit: Partial<SqlServerSecurityEditForm> = {}, extra: Partial<SqlServerSecurityChanges> = {}): SqlServerSecurityChanges {
  const before = sqlServerSecurityEditForm(detail);
  return { kind: detail.kind, name: detail.name, before, after: { ...before, ...edit }, mappings: [], permissions: [], ...extra };
}
const build = (value: SqlServerSecurityChanges, legacy = false, mask = false) => buildSqlServerSecurityChanges(value, legacy, mask);

describe("SQL Server security changes", () => {
  it("writes nothing when nothing changed", () => {
    expect(build(changes(LOGIN))).toEqual([]);
  });

  it("changes only the edited login options", () => {
    expect(build(changes(LOGIN, { defaultDatabase: "sales" }))).toEqual(["ALTER LOGIN [app]]x] WITH DEFAULT_DATABASE = [sales];"]);
    expect(build(changes(LOGIN, { enforcePolicy: false, disabled: true, connect: "deny", memberOf: ["sysadmin"] }))).toEqual([
      "ALTER LOGIN [app]]x] WITH CHECK_POLICY = OFF;",
      "DENY CONNECT SQL TO [app]]x];",
      "ALTER LOGIN [app]]x] DISABLE;",
      "ALTER SERVER ROLE [sysadmin] ADD MEMBER [app]]x];",
      "ALTER SERVER ROLE [dbcreator] DROP MEMBER [app]]x];",
    ]);
  });

  it("resets a password and masks it on request", () => {
    const reset = changes(LOGIN, { password: "a'b", enforceExpiration: true, mustChange: true });
    expect(build(reset)).toEqual(["ALTER LOGIN [app]]x] WITH PASSWORD = N'a''b' MUST_CHANGE, CHECK_EXPIRATION = ON, CHECK_POLICY = ON;"]);
    expect(build(reset, false, true).join()).not.toContain("a'");
    expect(build(reset, false, true)[0]).toContain("PASSWORD = N'******' MUST_CHANGE");
  });

  it("maps, changes and unmaps users in their own database", () => {
    const mappings = [
      { database: "a", before: null, after: { user: " app ", defaultSchema: "sales", roles: ["db_owner"] } },
      { database: "b", before: { user: "u", defaultSchema: "dbo", roles: ["r1", "r2"] }, after: { user: "u", defaultSchema: "s", roles: ["r2", "r3"] } },
      { database: "c]", before: { user: "o'k", defaultSchema: "dbo", roles: ["r1"] }, after: null },
    ];
    expect(build(changes(LOGIN, {}, { mappings }))).toEqual([
      "EXEC [a].sys.sp_executesql N'CREATE USER [app] FOR LOGIN [app]]x] WITH DEFAULT_SCHEMA = [sales];';",
      "EXEC [a].sys.sp_executesql N'ALTER ROLE [db_owner] ADD MEMBER [app];';",
      "EXEC [b].sys.sp_executesql N'ALTER USER [u] WITH DEFAULT_SCHEMA = [s];';",
      "EXEC [b].sys.sp_executesql N'ALTER ROLE [r3] ADD MEMBER [u];';",
      "EXEC [b].sys.sp_executesql N'ALTER ROLE [r1] DROP MEMBER [u];';",
      "EXEC [c]]].sys.sp_executesql N'DROP USER [o''k];';",
    ]);
    expect(sqlServerSecurityChangedFolders("c", undefined, changes(LOGIN, {}, { mappings }))).toEqual(["c:a:__sqlserver_security:users", "c:c]:__sqlserver_security:users"]);
  });

  it("changes users and roles", () => {
    const user = changes({ kind: "users", name: "u", properties: [{ key: "default_schema", value: "dbo" }], member_of: ["r"], owned_schemas: ["old"], ddl: "" }, { login: "l", defaultSchema: "s", memberOf: [], ownedSchemas: ["old", "new"] });
    expect(build(user)).toEqual(["ALTER USER [u] WITH LOGIN = [l];", "ALTER USER [u] WITH DEFAULT_SCHEMA = [s];", "ALTER AUTHORIZATION ON SCHEMA::[new] TO [u];", "ALTER ROLE [r] DROP MEMBER [u];"]);
    expect(sqlServerSecurityChangeRisks(user)).toEqual({ removal: false, ownership: true });
    expect(sqlServerSecurityChangedFolders("c", "app", user)).toEqual(["c:app:__sqlserver_security:schemas"]);
    const role = (kind: "server_roles" | "database_roles") => build(changes({ kind, name: "r", properties: [{ key: "owner", value: "a" }], members: ["m1"], ddl: "" }, { owner: "b", members: ["m2"] }));
    expect(role("server_roles")).toEqual(["ALTER AUTHORIZATION ON SERVER ROLE::[r] TO [b];", "ALTER SERVER ROLE [r] ADD MEMBER [m2];", "ALTER SERVER ROLE [r] DROP MEMBER [m1];"]);
    expect(role("database_roles")[0]).toBe("ALTER AUTHORIZATION ON ROLE::[r] TO [b];");
  });

  it("writes each permission transition for the grantor it belongs to", () => {
    const change = (before: SqlServerPermissionChange["before"], after: SqlServerPermissionChange["after"], extra: Partial<SqlServerPermissionChange> = {}) =>
      build(changes({ kind: "users", name: "u", properties: [], ddl: "" }, {}, { permissions: [{ target: "OBJECT::[s].[t]", permission: "SELECT", before, after, ...extra }] }));
    expect(change("none", "grant")).toEqual(["GRANT SELECT ON OBJECT::[s].[t] TO [u];"]);
    expect(change("grant", "grant_with_grant_option", { grantor: "dbo" })).toEqual(["GRANT SELECT ON OBJECT::[s].[t] TO [u] WITH GRANT OPTION AS [dbo];"]);
    expect(change("grant", "deny", { column: "c]" })).toEqual(["DENY SELECT ON OBJECT::[s].[t] ([c]]]) TO [u];"]);
    expect(change("deny", "none", { grantor: "lead" })).toEqual(["REVOKE SELECT ON OBJECT::[s].[t] FROM [u] AS [lead];"]);
    expect(change("grant_with_grant_option", "grant")).toEqual(["REVOKE GRANT OPTION FOR SELECT ON OBJECT::[s].[t] FROM [u] CASCADE;"]);
    expect(change("grant_with_grant_option", "deny")).toEqual(["DENY SELECT ON OBJECT::[s].[t] TO [u] CASCADE;"]);
    expect(change("grant", "deny", { grantor: "dbo" })).toEqual(["DENY SELECT ON OBJECT::[s].[t] TO [u];"]);
    // A delegated grantor cannot be named by DENY.
    expect(change("grant_with_grant_option", "deny", { grantor: "lead", column: "c" })).toEqual(["REVOKE SELECT ON OBJECT::[s].[t] ([c]) FROM [u] CASCADE AS [lead];", "DENY SELECT ON OBJECT::[s].[t] ([c]) TO [u] CASCADE;"]);
    expect(change("none", "grant", { target: "", permission: "CONNECT" })).toEqual(["GRANT CONNECT TO [u];"]);
  });

  it("keeps column permissions that a change of the whole object would reset", () => {
    const keptColumns = [
      { column: "a", grantor: "dbo", state: "deny" as const },
      { column: "b", grantor: "dbo", state: "revoke" as const },
    ];
    const permissions = (after: "grant" | "none"): SqlServerPermissionChange[] => [
      { target: "OBJECT::[s].[t]", permission: "SELECT", column: "z", before: "none", after: "deny" },
      { target: "OBJECT::[s].[t]", permission: "SELECT", before: "deny", after, keptColumns },
    ];
    const run = (after: "grant" | "none") => build(changes({ kind: "users", name: "u", properties: [], ddl: "" }, {}, { permissions: permissions(after) }));
    expect(run("grant")).toEqual(["GRANT SELECT ON OBJECT::[s].[t] TO [u];", "DENY SELECT ON OBJECT::[s].[t] ([a]) TO [u];", "REVOKE SELECT ON OBJECT::[s].[t] ([b]) FROM [u] AS [dbo];", "DENY SELECT ON OBJECT::[s].[t] ([z]) TO [u];"]);
    expect(run("none")).toHaveLength(3);
  });

  it("asks before access is taken away", () => {
    const risk = (value: SqlServerSecurityChanges) => sqlServerSecurityChangeRisks(value).removal;
    expect(risk(changes(LOGIN, { password: "x", disabled: true }))).toBe(false);
    expect(risk(changes(LOGIN, { connect: "deny" }))).toBe(true);
    expect(risk(changes(LOGIN, {}, { mappings: [{ database: "a", before: { user: "u", defaultSchema: "", roles: [] }, after: null }] }))).toBe(true);
    const permission = (before: "none" | "grant", after: "none" | "grant" | "deny") => risk(changes(LOGIN, {}, { permissions: [{ target: "", permission: "X", before, after }] }));
    expect([permission("none", "grant"), permission("none", "deny"), permission("grant", "none")]).toEqual([false, true, true]);
  });

  it("runs step by step before SQL Server 2012 and reports the step that failed", () => {
    const statements = build(changes(LOGIN, { password: "secret", memberOf: [] }), true);
    expect(statements[1]).toBe("EXEC sys.sp_dropsrvrolemember N'app]x', N'dbcreator';");
    const batch = buildSqlServerCreateBatch(sqlServerSecurityChangeScript(statements, true, false));
    expect(batch).not.toContain("BEGIN TRANSACTION");
    expect(batch).not.toContain("THROW");
    expect(batch.indexOf("SET @dbx_step = 2;")).toBeGreaterThan(batch.indexOf("ALTER LOGIN"));
    // The preview stays readable.
    expect(formatSqlServerCreateScript(sqlServerSecurityChangeScript(statements, true, true))).not.toContain("dbx_step");
    expect(parseSqlServerStepError("Error: DBX_STEP=3 Role 'x' does not exist")).toEqual({ message: "Error: Role 'x' does not exist", completed: 2 });
    expect(parseSqlServerStepError("timeout")).toEqual({ message: "timeout", completed: 0 });
    expect(buildSqlServerCreateBatch(sqlServerSecurityChangeScript(["A;", "B;"], false, false))).toContain("BEGIN TRANSACTION");
  });
});
