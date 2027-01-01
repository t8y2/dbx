import * as api from "@/lib/backend/api";
import type { SqlServerSecurityKind } from "@/types/sqlServerSecurity";
import { quoteSqlServerIdentifier, sqlServerStringLiteral } from "./sqlServerCreateScript";

export type SqlServerDropReason = "sessions" | "databases" | "jobs" | "endpoints" | "roles" | "schemas" | "objects" | "modules" | "grants" | "members" | "contents" | "logins" | "proxies";

export interface SqlServerDropFinding {
  reason: SqlServerDropReason;
  names: string[];
  /** More exist than are listed. */
  more: boolean;
  /** SQL Server refuses to drop the object while this holds; otherwise it is only affected. */
  blocks: boolean;
}

const MAX_NAMES = 5;

const OBJECT_CLASSES: Record<SqlServerSecurityKind, string> = {
  logins: "LOGIN",
  server_roles: "SERVER ROLE",
  credentials: "CREDENTIAL",
  users: "USER",
  database_roles: "ROLE",
  application_roles: "APPLICATION ROLE",
  schemas: "SCHEMA",
};

export function sqlServerSecurityDropStatement(kind: SqlServerSecurityKind, name: string): string {
  return `DROP ${OBJECT_CLASSES[kind]} ${quoteSqlServerIdentifier(name)};`;
}

type Check = { reason: SqlServerDropReason; sql: string; blocks?: false };

/** Each query returns one name column. They run separately, because views and permissions differ between servers. */
function checks(kind: SqlServerSecurityKind, name: string): Check[] {
  const literal = sqlServerStringLiteral(name);
  const top = `SELECT DISTINCT TOP (${MAX_NAMES + 1})`;
  const server = `(SELECT principal_id FROM sys.server_principals WHERE name = ${literal})`;
  const principal = `(SELECT principal_id FROM sys.database_principals WHERE name = ${literal})`;
  const serverGrants: Check = { reason: "grants", sql: `${top} p.name FROM sys.server_permissions g JOIN sys.server_principals p ON p.principal_id = g.grantee_principal_id WHERE g.grantor_principal_id = ${server}` };
  const serverRoles: Check = { reason: "roles", sql: `${top} name FROM sys.server_principals WHERE type = 'R' AND owning_principal_id = ${server}` };
  const databaseOwner: Check[] = [
    { reason: "schemas", sql: `${top} name FROM sys.schemas WHERE principal_id = ${principal}` },
    { reason: "roles", sql: `${top} name FROM sys.database_principals WHERE type = 'R' AND owning_principal_id = ${principal}` },
    { reason: "objects", sql: `${top} SCHEMA_NAME(schema_id) + N'.' + name FROM sys.objects WHERE principal_id = ${principal}` },
    { reason: "grants", sql: `${top} p.name FROM sys.database_permissions g JOIN sys.database_principals p ON p.principal_id = g.grantee_principal_id WHERE g.grantor_principal_id = ${principal}` },
  ];
  switch (kind) {
    case "logins":
      return [
        { reason: "sessions", sql: `${top} CAST(session_id AS nvarchar(10)) + ISNULL(N' (' + host_name + N')', N'') FROM sys.dm_exec_sessions WHERE is_user_process = 1 AND security_id = SUSER_SID(${literal})` },
        { reason: "databases", sql: `${top} name FROM sys.databases WHERE owner_sid = SUSER_SID(${literal})` },
        { reason: "jobs", sql: `${top} name FROM msdb.dbo.sysjobs WHERE owner_sid = SUSER_SID(${literal})` },
        { reason: "endpoints", sql: `${top} name FROM sys.endpoints WHERE principal_id = ${server}` },
        serverRoles,
        serverGrants,
      ];
    case "server_roles":
      return [{ reason: "members", sql: `${top} p.name FROM sys.server_role_members m JOIN sys.server_principals p ON p.principal_id = m.member_principal_id WHERE m.role_principal_id = ${server}` }, serverRoles, serverGrants];
    case "credentials":
      return [
        { reason: "logins", blocks: false, sql: `${top} p.name FROM sys.server_principals p JOIN sys.credentials c ON c.credential_id = p.credential_id WHERE c.name = ${literal}` },
        { reason: "proxies", blocks: false, sql: `${top} p.name FROM msdb.dbo.sysproxies p JOIN sys.credentials c ON c.credential_id = p.credential_id WHERE c.name = ${literal}` },
      ];
    case "users":
      return [...databaseOwner, { reason: "modules", sql: `${top} SCHEMA_NAME(o.schema_id) + N'.' + o.name FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id WHERE m.execute_as_principal_id = ${principal}` }];
    case "database_roles":
      return [{ reason: "members", sql: `${top} p.name FROM sys.database_role_members m JOIN sys.database_principals p ON p.principal_id = m.member_principal_id WHERE m.role_principal_id = ${principal}` }, ...databaseOwner];
    case "application_roles":
      return databaseOwner;
    case "schemas":
      return [
        {
          reason: "contents",
          sql: `${top} name FROM (SELECT name, schema_id FROM sys.objects WHERE parent_object_id = 0 UNION ALL SELECT name, schema_id FROM sys.types WHERE is_user_defined = 1 AND is_table_type = 0 UNION ALL SELECT name, schema_id FROM sys.xml_schema_collections) x WHERE schema_id = SCHEMA_ID(${literal})`,
        },
      ];
  }
}

/** Finds what stands in the way of a drop. A check that cannot run is skipped: the server has the last word. */
export async function loadSqlServerDropFindings(connectionId: string, database: string, kind: SqlServerSecurityKind, name: string): Promise<SqlServerDropFinding[]> {
  const findings = await Promise.all(
    checks(kind, name).map(async ({ reason, sql, blocks }): Promise<SqlServerDropFinding | null> => {
      try {
        const names = (await api.executeQuery(connectionId, database, sql)).rows.map((row) => String(row[0]));
        return names.length ? { reason, names: names.slice(0, MAX_NAMES), more: names.length > MAX_NAMES, blocks: blocks !== false } : null;
      } catch {
        return null;
      }
    }),
  );
  return findings.filter((finding) => finding !== null);
}
