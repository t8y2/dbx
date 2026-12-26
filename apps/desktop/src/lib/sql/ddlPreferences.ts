import { compactDdlSql } from "@/lib/sql/ddlCompact";
import { applyDdlStoragePreference } from "@/lib/sql/ddlStorage";
import type { DatabaseType } from "@/types/database";

// Oracle's portable transform removes segment attributes before the client can apply its preferences.
export function shouldExportPortableDdl(databaseType: DatabaseType | undefined, isTable: boolean, includeDdlStorage: boolean): boolean {
  return !(databaseType === "oracle" && isTable && includeDdlStorage);
}

export function applyDdlTextPreferences(sql: string, databaseType: DatabaseType | undefined, options: { includeDdlStorage: boolean; compactDdlSql: boolean }): string {
  const filtered = applyDdlStoragePreference(sql, databaseType, !options.includeDdlStorage);
  return options.compactDdlSql ? compactDdlSql(filtered, databaseType) : filtered;
}
