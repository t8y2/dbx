import * as api from "@/lib/backend/api";

function literal(name: string) {
  return "E'" + name.replaceAll("\\", "\\\\").replaceAll("'", "''") + "'";
}

// Native GaussDB exposes PostgreSQL-style catalogs, but not every version
// supports the ACL helpers used for editing PostgreSQL ownership. This read
// requests only the owners and the mode of the database being inspected.
export async function readGaussTableInfo(connectionId: string, database: string, schema: string, table: string) {
  const sql = `SELECT pg_catalog.pg_get_userbyid(c.relowner), pg_catalog.pg_get_userbyid(n.nspowner), d.datcompatibility
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
CROSS JOIN pg_catalog.pg_database d
WHERE n.nspname = ${literal(schema)} AND c.relname = ${literal(table)} AND d.datname = current_database()`;
  try {
    const result = await api.executeQuery(connectionId, database, sql, undefined, undefined, { maxRows: 2 });
    if (!result.execution_error && result.rows.length === 1 && result.rows[0]?.length === 3) {
      const [owner, schemaOwner, rawMode] = result.rows[0];
      const mode = String(rawMode ?? "")
        .trim()
        .toUpperCase();
      const compatibility = ["A", "ORA"].includes(mode) ? "Oracle (" + mode + ")" : mode === "PG" ? "PostgreSQL (PG)" : mode;
      return { owner: owner == null ? null : String(owner), schemaOwner: String(schemaOwner ?? ""), compatibility };
    }
  } catch {
    // Some gateways omit datcompatibility. Still try the ordinary owner read.
  }
  return { owner: await api.getTableOwner(connectionId, database, schema, table), schemaOwner: "", compatibility: "" };
}
