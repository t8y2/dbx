import type { SqlServerLoginMapping, SqlServerSecurables, SqlServerSecurityDetail, SqlServerSecurityKind } from "@/types/sqlServerSecurity";
import type { SqlServerSecurityObject } from "./sqlServerSecurityCreate";

export type SqlServerSecurityPropertiesPage = "general" | "ownedSchemas" | "members" | "memberOf" | "securables" | "mappings" | "status";

const PAGES: Record<SqlServerSecurityKind, SqlServerSecurityPropertiesPage[]> = {
  logins: ["general", "memberOf", "mappings", "status"],
  server_roles: ["general", "members", "memberOf"],
  credentials: ["general"],
  users: ["general", "ownedSchemas", "memberOf", "securables"],
  database_roles: ["general", "ownedSchemas", "members", "memberOf", "securables"],
  application_roles: ["general", "ownedSchemas", "securables"],
  schemas: ["general"],
};

const OBJECTS: Record<SqlServerSecurityKind, SqlServerSecurityObject> = {
  logins: "login",
  server_roles: "server_role",
  credentials: "credential",
  users: "user",
  database_roles: "database_role",
  application_roles: "application_role",
  schemas: "schema",
};

/** Shown on the status page of a login instead of the general page. */
const STATUS_PROPERTIES = new Set(["disabled", "connect_denied"]);

export function sqlServerSecurityPropertiesPages(kind: SqlServerSecurityKind): SqlServerSecurityPropertiesPage[] {
  return PAGES[kind];
}

export function sqlServerSecurityObjectOfKind(kind: SqlServerSecurityKind): SqlServerSecurityObject {
  return OBJECTS[kind];
}

export function sqlServerSecurityGeneralProperties(detail: SqlServerSecurityDetail): SqlServerSecurityDetail["properties"] {
  return detail.properties.filter((property) => !STATUS_PROPERTIES.has(property.key));
}

/** Missing permissions are stated in the script, so it never passes for a complete one. */
export function sqlServerSecurityPropertiesScript(detail: SqlServerSecurityDetail, permissions: SqlServerSecurables | null): string {
  if (!PAGES[detail.kind].includes("securables")) return `${detail.ddl}\n`;
  const grants = permissions && !permissions.unavailable ? permissions.ddl : "-- The permissions could not be read.";
  return [detail.ddl, grants].filter(Boolean).join("\n\n") + "\n";
}

const MAPPING_ORDER: Record<SqlServerLoginMapping["status"], number> = { mapped: 0, failed: 1, timed_out: 1, no_access: 1, offline: 1, hidden: 1, not_checked: 1, unmapped: 2 };

/** Mapped databases first, then the ones without an answer. The server order is kept inside each group. */
export function sortSqlServerLoginMappings(items: SqlServerLoginMapping[]): SqlServerLoginMapping[] {
  return [...items].sort((left, right) => MAPPING_ORDER[left.status] - MAPPING_ORDER[right.status]);
}
