import type { DatabaseType } from "@/types/database";

/** Other PostgreSQL-protocol engines can have different catalogs and DDL. */
export function isNativePostgresProfile(dbType: DatabaseType | undefined, profile?: string): boolean {
  return dbType === "postgres" && (!profile || profile === "postgres" || profile === "polardb-postgres");
}
