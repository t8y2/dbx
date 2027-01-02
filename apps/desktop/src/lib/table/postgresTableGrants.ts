import { quotePostgresIdentifier } from "@/lib/database/databaseUserAdmin";

export const postgresTablePrivileges = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"] as const;
export interface PostgresTableGrant {
  role: string;
  action: "GRANT" | "REVOKE";
  privileges: (typeof postgresTablePrivileges)[number][];
}

/** Apply only the requested deltas. "*" is a legal table name, never a wildcard here. */
export function postgresTableGrantStatements(schema: string | undefined, table: string, changes: readonly PostgresTableGrant[]): string[] {
  if (!changes.length) return [];
  const quote = (identifier: string) => {
    if (!identifier || identifier.includes("\0")) throw new Error("Invalid PostgreSQL identifier");
    return quotePostgresIdentifier(identifier);
  };
  const target = (schema ? quote(schema) + "." : "") + quote(table);
  const seen = new Set<string>();
  return changes.map(({ role, action, privileges }) => {
    if ((action !== "GRANT" && action !== "REVOKE") || !privileges.length) throw new Error("Invalid PostgreSQL grant");
    for (const privilege of privileges) {
      const key = JSON.stringify([role, privilege]);
      if (!postgresTablePrivileges.includes(privilege) || seen.has(key)) throw new Error("Invalid or duplicate PostgreSQL privilege: " + privilege);
      seen.add(key);
    }
    return `${action} ${privileges.join(", ")} ON TABLE ${target} ${action === "GRANT" ? "TO" : "FROM"} ${quote(role)};`;
  });
}
