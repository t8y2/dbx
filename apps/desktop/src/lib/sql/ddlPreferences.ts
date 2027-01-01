import { compactDdlSql } from "@/lib/sql/ddlCompact";
import { applyDdlSchemaQualifier, supportsDdlSchemaPreference } from "@/lib/sql/ddlSchema";
import { applyDdlStoragePreference } from "@/lib/sql/ddlStorage";
import { DEFAULT_DDL_TEXT_PREFERENCES } from "@/lib/sql/ddlTextPreferences";
import type { SqlFormatDialect } from "@/lib/sql/sqlFormatter";
import type { DatabaseType } from "@/types/database";

// Oracle's portable transform removes segment attributes before the client can apply its preferences.
export function shouldExportPortableDdl(databaseType: DatabaseType | undefined, isTable: boolean, includeDdlStorage: boolean): boolean {
  return !(databaseType === "oracle" && isTable && includeDdlStorage);
}

export interface DdlSchemaQualifierContext {
  dialect: SqlFormatDialect;
  schema?: string;
  quoteIdentifiers?: boolean;
  identifierQuote?: string;
}

export function applyDdlTextPreferences(sql: string, databaseType: DatabaseType | undefined, options: { includeDdlStorage: boolean; compactDdlSql: boolean; includeDdlSchema?: boolean }, schemaContext?: DdlSchemaQualifierContext): string {
  const qualified =
    schemaContext && supportsDdlSchemaPreference(databaseType)
      ? applyDdlSchemaQualifier(sql, {
          ...schemaContext,
          databaseType,
          includeSchema: options.includeDdlSchema ?? DEFAULT_DDL_TEXT_PREFERENCES.includeDdlSchema,
        })
      : sql;
  const filtered = applyDdlStoragePreference(qualified, databaseType, !options.includeDdlStorage);
  return options.compactDdlSql ? compactDdlSql(filtered, databaseType) : filtered;
}
