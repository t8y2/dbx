import { isSchemaAware, supportsTableImport } from "@/lib/database/databaseFeatureSupport";
import { connectionUsesConnectionRootSchemaMode, effectiveDatabaseTypeForConnection, metadataSchemaForConnection, objectListSchemaForConnection } from "@/lib/database/jdbcDialect";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { sqlSemanticDialectFor } from "@/lib/sql/semantic/dialect";
import type { SqlObjectNavigationTarget } from "@/lib/sql/sqlNavigation";
import { isTdengineStableTableType } from "@/lib/table/tableEditing";
import type { ConnectionConfig, DatabaseType, QueryTab, TableInfo } from "@/types/database";

export interface SqlImportTableOriginContext {
  tabId?: string;
  connectionId: string;
  database: string;
  schema?: string;
  catalog?: string;
}

export interface VerifiedTableImportTarget {
  connectionId: string;
  database: string;
  schema?: string;
  tableName: string;
}

export type EditorTableImportFailureReason = "source-tab-changed" | "connection-unavailable" | "unsupported-engine" | "read-only-connection" | "not-writable-table" | "target-not-found" | "verify-failed";

export type EditorTableImportVerificationResult = { ok: true; target: VerifiedTableImportTarget } | { ok: false; reason: EditorTableImportFailureReason; objectName?: string; message?: string };

const WRITABLE_IMPORT_TABLE_TYPES = new Set(["TABLE", "BASE_TABLE", "PARTITIONED_TABLE", "SYSTEM_VERSIONED", "CHILD_TABLE", "NORMAL_TABLE", "LOCAL_TEMPORARY", "TEMPORARY_TABLE", "TEMP_TABLE", "MANAGED_TABLE", "TRANSACTIONAL_TABLE"]);

const CASE_FOLDING_DIALECT_IDS = new Set(["postgres", "oracle", "snowflake"]);

export function isWritableImportTableType(tableType: string | null | undefined): boolean {
  const normalized = tableType
    ?.trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
  if (!normalized) return false;
  if (normalized.includes("VIEW") || normalized.includes("FOREIGN") || normalized.includes("EXTERNAL") || normalized.includes("VIRTUAL") || normalized.includes("SYSTEM_TABLE") || isTdengineStableTableType(tableType ?? undefined)) {
    return false;
  }
  return WRITABLE_IMPORT_TABLE_TYPES.has(normalized);
}

export function sourceTabMatchesImportOrigin(tab: Pick<QueryTab, "id" | "mode" | "connectionId" | "database" | "schema" | "catalog"> | undefined, origin: SqlImportTableOriginContext): boolean {
  if (!tab || tab.mode !== "query") return false;
  if (origin.tabId && tab.id !== origin.tabId) return false;
  return tab.connectionId === origin.connectionId && (tab.database || "") === (origin.database || "") && (tab.schema || "") === (origin.schema || "") && (tab.catalog || "") === (origin.catalog || "");
}

function matchMetadataTables(rows: readonly TableInfo[], options: { tableName: string; schema?: string; nameQuoted?: boolean; schemaQuoted?: boolean; databaseType?: DatabaseType }): TableInfo[] {
  const dialect = sqlSemanticDialectFor({ databaseType: options.databaseType });
  const caseFoldingDialect = CASE_FOLDING_DIALECT_IDS.has(dialect.id);
  const expectedName = dialect.normalizeIdentifier(options.tableName, options.nameQuoted);
  const expectedSchema = options.schema ? dialect.normalizeIdentifier(options.schema, options.schemaQuoted) : undefined;

  let scoped = rows;
  if (expectedSchema) {
    const schemaAwareRows = rows.filter((row) => !row.schema || row.schema === expectedSchema || (!caseFoldingDialect && !options.schemaQuoted && row.schema.toLowerCase() === expectedSchema.toLowerCase()));
    const exactSchemaRows = schemaAwareRows.filter((row) => row.schema === expectedSchema);
    scoped = exactSchemaRows.length > 0 ? exactSchemaRows : schemaAwareRows;
  }

  const exactMatches = scoped.filter((row) => row.name === expectedName);
  if (exactMatches.length > 0) return exactMatches;

  if (caseFoldingDialect) return [];
  const lowerExpected = expectedName.toLowerCase();
  return scoped.filter((row) => row.name.toLowerCase() === lowerExpected);
}

export interface VerifyEditorTableImportTargetOptions {
  target: SqlObjectNavigationTarget;
  origin: SqlImportTableOriginContext;
  validateOrigin?: () => boolean;
  getConnection: (connectionId: string) => ConnectionConfig | undefined;
  ensureConnected: (connectionId: string) => Promise<void>;
  listTables: (connectionId: string, database: string, schema: string, filter?: string, catalog?: string) => Promise<TableInfo[]>;
}

export async function verifyEditorTableImportTarget(options: VerifyEditorTableImportTargetOptions): Promise<EditorTableImportVerificationResult> {
  const { target, origin, validateOrigin, getConnection, ensureConnected, listTables } = options;
  if (validateOrigin && !validateOrigin()) {
    return { ok: false, reason: "source-tab-changed", objectName: target.name };
  }

  const connection = getConnection(origin.connectionId);
  if (!connection) {
    return { ok: false, reason: "connection-unavailable", objectName: target.name };
  }

  const databaseType = effectiveDatabaseTypeForConnection(connection) ?? connection.db_type;
  if (!supportsTableImport(databaseType)) {
    return { ok: false, reason: "unsupported-engine", objectName: target.name };
  }
  if (connectionIsEffectivelyReadOnly(connection)) {
    return { ok: false, reason: "read-only-connection", objectName: target.name };
  }

  if (target.type != null && target.type !== "table") {
    return { ok: false, reason: "not-writable-table", objectName: target.name };
  }

  const tableName = target.name || "";
  if (!tableName.trim()) {
    return { ok: false, reason: "target-not-found", objectName: target.name };
  }

  const usesConnectionRootSchema = connectionUsesConnectionRootSchemaMode(connection);
  const resolvedSchema = usesConnectionRootSchema
    ? target.schema || origin.schema || connection.default_schema?.trim() || objectListSchemaForConnection(connection) || connection.username?.trim() || target.database || origin.database || undefined
    : target.schema || origin.schema || (isSchemaAware(databaseType) ? connection.default_schema?.trim() || undefined : undefined);
  const targetDatabase = usesConnectionRootSchema ? resolvedSchema || target.database || origin.database : target.database || origin.database;

  if (!targetDatabase) {
    return { ok: false, reason: "target-not-found", objectName: tableName };
  }

  const querySchema = metadataSchemaForConnection(connection, targetDatabase, resolvedSchema);
  const catalog = origin.catalog;

  let rows: TableInfo[];
  try {
    await ensureConnected(origin.connectionId);
    if (validateOrigin && !validateOrigin()) {
      return { ok: false, reason: "source-tab-changed", objectName: tableName };
    }
    rows = await listTables(origin.connectionId, targetDatabase, querySchema, tableName, catalog);
  } catch (error) {
    if (validateOrigin && !validateOrigin()) {
      return { ok: false, reason: "source-tab-changed", objectName: tableName };
    }
    return {
      ok: false,
      reason: "verify-failed",
      objectName: tableName,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (validateOrigin && !validateOrigin()) {
    return { ok: false, reason: "source-tab-changed", objectName: tableName };
  }

  const latestConnection = getConnection(origin.connectionId);
  if (!latestConnection) {
    return { ok: false, reason: "connection-unavailable", objectName: tableName };
  }
  const latestDatabaseType = effectiveDatabaseTypeForConnection(latestConnection) ?? latestConnection.db_type;
  if (!supportsTableImport(latestDatabaseType)) {
    return { ok: false, reason: "unsupported-engine", objectName: tableName };
  }
  if (connectionIsEffectivelyReadOnly(latestConnection)) {
    return { ok: false, reason: "read-only-connection", objectName: tableName };
  }

  const matches = matchMetadataTables(rows, {
    tableName,
    schema: resolvedSchema,
    nameQuoted: target.nameQuoted,
    schemaQuoted: target.schemaQuoted,
    databaseType: latestDatabaseType,
  });

  if (matches.length === 0) {
    return { ok: false, reason: "target-not-found", objectName: tableName };
  }

  if (matches.length > 1) {
    const allNonWritable = matches.every((entry) => !isWritableImportTableType(entry.table_type));
    return {
      ok: false,
      reason: allNonWritable ? "not-writable-table" : "target-not-found",
      objectName: tableName,
    };
  }

  const matched = matches[0]!;
  if (!isWritableImportTableType(matched.table_type)) {
    return { ok: false, reason: "not-writable-table", objectName: matched.name };
  }

  const verifiedSchema = matched.schema?.trim() ? matched.schema : isSchemaAware(latestDatabaseType) ? resolvedSchema || querySchema || undefined : resolvedSchema;

  return {
    ok: true,
    target: {
      connectionId: origin.connectionId,
      database: targetDatabase,
      schema: verifiedSchema,
      tableName: matched.name,
    },
  };
}

export function editorTableImportFailureMessage(result: Extract<EditorTableImportVerificationResult, { ok: false }>, t: (key: string, params?: Record<string, unknown>) => string, fallbackName?: string): string {
  const name = result.objectName || fallbackName || "";
  switch (result.reason) {
    case "source-tab-changed":
      return t("tableImport.editorTargetContextChanged");
    case "read-only-connection":
      return t("tableImport.editorTargetReadOnly");
    case "unsupported-engine":
      return t("tableImport.editorTargetUnsupported");
    case "not-writable-table":
      return t("tableImport.editorTargetNotWritableTable", { name });
    case "verify-failed":
      return t("tableImport.editorTargetVerifyFailed", { message: result.message || "" });
    case "connection-unavailable":
    case "target-not-found":
      return t("tableImport.editorTargetNotFound", { name });
  }
}

export interface RunQueryTabTableImportOptions {
  table: SqlObjectNavigationTarget;
  tabId?: string;
  origin?: SqlImportTableOriginContext;
  findTab: (tabId: string) => Pick<QueryTab, "id" | "mode" | "connectionId" | "database" | "schema" | "catalog"> | undefined;
  getConnection: (connectionId: string) => ConnectionConfig | undefined;
  ensureConnected: (connectionId: string) => Promise<void>;
  listTables: (connectionId: string, database: string, schema: string, filter?: string, catalog?: string) => Promise<TableInfo[]>;
  isCurrentRequest?: () => boolean;
  onVerified: (target: VerifiedTableImportTarget) => void;
  onRejected: (result: Extract<EditorTableImportVerificationResult, { ok: false }>) => void;
}

export async function runQueryTabTableImport(options: RunQueryTabTableImportOptions): Promise<EditorTableImportVerificationResult> {
  const sourceTabId = options.origin?.tabId || options.tabId;
  // Write actions must never fall back to the active tab when the originating tab is gone.
  const sourceTab = sourceTabId ? options.findTab(sourceTabId) : undefined;
  if (!sourceTabId || !sourceTab) {
    const result: EditorTableImportVerificationResult = { ok: false, reason: "source-tab-changed", objectName: options.table.name };
    if (options.isCurrentRequest?.() !== false) options.onRejected(result);
    return result;
  }

  const expectedOrigin: SqlImportTableOriginContext = options.origin ?? {
    tabId: sourceTab.id,
    connectionId: sourceTab.connectionId,
    database: sourceTab.database,
    schema: sourceTab.schema,
    catalog: sourceTab.catalog,
  };

  const result = await verifyEditorTableImportTarget({
    target: options.table,
    origin: expectedOrigin,
    validateOrigin: () => sourceTabMatchesImportOrigin(options.findTab(sourceTabId), expectedOrigin),
    getConnection: options.getConnection,
    ensureConnected: options.ensureConnected,
    listTables: options.listTables,
  });

  if (options.isCurrentRequest?.() === false) return result;
  if (result.ok) {
    options.onVerified(result.target);
  } else {
    options.onRejected(result);
  }
  return result;
}
