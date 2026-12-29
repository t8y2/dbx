import type { DatabaseType } from "@/types/database";

/** Native Oracle and OceanBase Oracle share multi-schema completion semantics. */
export function isOracleCompletionDatabase(databaseType?: DatabaseType): boolean {
  return databaseType === "oracle" || databaseType === "oceanbase-oracle";
}

/** Engines whose sequences are addressed like Oracle's (SEQ.NEXTVAL / SEQ.CURRVAL). */
export function isSequenceCompletionDatabase(databaseType?: DatabaseType): boolean {
  return isOracleCompletionDatabase(databaseType) || databaseType === "dameng";
}

export function usesOracleCurrentSchemaCompletion(databaseType?: DatabaseType, schema?: string | null): boolean {
  return isOracleCompletionDatabase(databaseType) && !schema;
}

export function oracleCompletionPreferredSchema(schema?: string, username?: string): string | undefined {
  return schema?.trim() || username?.trim() || undefined;
}

export function usesOracleSessionCompletionColumns(options: { databaseType?: DatabaseType; selectedSchema?: string; referenceSchema?: string | null; clientSessionId?: string }): boolean {
  const schema = options.databaseType === "oceanbase-oracle" ? options.referenceSchema : options.referenceSchema || options.selectedSchema;
  return usesOracleCurrentSchemaCompletion(options.databaseType, schema) && !!options.clientSessionId;
}

const ORACLE_SYSTEM_COMPLETION_SCHEMAS = new Set(["SYS", "SYSTEM", "SYSMAN", "DBSNMP", "OUTLN", "XDB", "MDSYS", "CTXSYS", "WMSYS"]);

export function completionCandidateSchemaBoost(schema: string | null | undefined, preferredSchema?: string): number {
  if (schema && preferredSchema && schema.toLowerCase() === preferredSchema.toLowerCase()) return 2400;
  if (schema?.toUpperCase() === "PUBLIC") return 1200;
  if (schema && ORACLE_SYSTEM_COMPLETION_SCHEMAS.has(schema.toUpperCase())) return -1200;
  return 0;
}
