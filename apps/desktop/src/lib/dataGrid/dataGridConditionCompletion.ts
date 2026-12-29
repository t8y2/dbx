import type { DataGridConditionColumnOption } from "@/composables/useDataGridConditionEditor";
import type { DataGridConditionHistoryKind } from "@/lib/dataGrid/dataGridConditionHistory";
import { codeMirrorSqlDialect } from "@/lib/database/jdbcDialect";
import { ORACLE_COMPAT_IDENTIFIER_DATABASES, quoteSqlIdentifier } from "@/lib/sql/sqlCompletion";
import { normalizeCompletionTriggerMode, shouldAllowSqlCompletionTrigger, type SqlCompletionTriggerMode, type SqlCompletionTriggerOrigin } from "@/lib/sql/sqlCompletionTriggerPolicy";
import { sqlSemanticDialectFor } from "@/lib/sql/semantic/dialect";
import type { ColumnInfo, DatabaseType } from "@/types/database";

export interface DataGridFilterColumn {
  name: string;
  columnInfo?: ColumnInfo;
}

export interface DataGridFilterColumnsOptions {
  databaseType?: DatabaseType;
  context?: "results" | "table-data";
  urlParams?: string;
  connectionString?: string;
  tableColumns: readonly ColumnInfo[];
  resultColumns: readonly string[];
  resultColumnTypes?: readonly (string | null | undefined)[];
}

export function dataGridFilterColumns(options: DataGridFilterColumnsOptions): DataGridFilterColumn[] {
  const physicalColumns = options.tableColumns.map((columnInfo) => {
    if (columnInfo.data_type.trim()) return { name: columnInfo.name, columnInfo };
    const resultIndex = options.resultColumns.indexOf(columnInfo.name);
    const resultType = resultIndex >= 0 ? options.resultColumnTypes?.[resultIndex]?.trim() : undefined;
    return {
      name: columnInfo.name,
      columnInfo: resultType ? { ...columnInfo, data_type: resultType } : columnInfo,
    };
  });
  if (!usesImplicitIoTDBTreeTime(options)) return physicalColumns;
  return [{ name: "Time" }, ...physicalColumns];
}

function usesImplicitIoTDBTreeTime(options: DataGridFilterColumnsOptions): boolean {
  return (
    options.databaseType === "iotdb" &&
    options.context === "table-data" &&
    iotdbSqlDialect(options.urlParams, options.connectionString) !== "table" &&
    options.resultColumns[0] === "Time" &&
    /^TIMESTAMP\((ms|us|ns)\)$/i.test(options.resultColumnTypes?.[0]?.trim() ?? "") &&
    !options.tableColumns.some((column) => column.name.toLowerCase() === "time")
  );
}

function iotdbSqlDialect(urlParams: string | undefined, connectionString: string | undefined): string | undefined {
  const merged = new Map<string, string>();
  addIoTDBConnectionParams(merged, connectionString?.split("?", 2)[1]?.split("#", 1)[0]);
  addIoTDBConnectionParams(merged, urlParams);
  return (merged.get("sql_dialect") || merged.get("dialect"))?.trim().toLowerCase();
}

function addIoTDBConnectionParams(target: Map<string, string>, raw: string | undefined) {
  const params = new URLSearchParams((raw ?? "").trim().replace(/^\?/, ""));
  for (const [key, value] of params) target.set(key.toLowerCase(), value);
}

export function dataGridConditionColumnOptions(columns: readonly DataGridConditionColumnOption[], databaseType?: DatabaseType): DataGridConditionColumnOption[] {
  // Oracle-family identifier quoting needs the completion apply dialect; the
  // CodeMirror syntax dialect has no Oracle entry and falls back to MySQL,
  // which never quotes, so case-sensitive columns would insert unresolvable.
  // ClickHouse needs its own quoting dialect for the same reason: the
  // CodeMirror fallback is MySQL, whose bare pattern permits non-ASCII
  // characters that ClickHouse rejects (#13687).
  const dialect = databaseType !== undefined && ORACLE_COMPAT_IDENTIFIER_DATABASES.has(databaseType) ? "oracle" : databaseType === "clickhouse" ? "clickhouse" : codeMirrorSqlDialect(databaseType);
  return columns.map((column) => {
    const name = typeof column === "string" ? column : column.name;
    const insertText = quoteSqlIdentifier(name, dialect);
    const comment = typeof column === "string" ? undefined : column.comment;
    const dataType = typeof column === "string" ? undefined : column.dataType;
    return { name, insertText, ...(comment !== undefined ? { comment } : {}), ...(dataType ? { dataType } : {}) };
  });
}

export function dataGridConditionIdentifierQuote(databaseType?: DatabaseType, runtimeQuote?: string): string | undefined {
  if (runtimeQuote !== undefined) return runtimeQuote || undefined;
  return sqlSemanticDialectFor({ databaseType }).identifierQuotes[0]?.open;
}

export interface DataGridConditionCompletionPolicy {
  autoSuggestEnabled: boolean;
  manualTriggerAllowed: boolean;
  triggerMode: SqlCompletionTriggerMode;
  debounceMs: number;
}

export interface DataGridConditionCompletionSettingsInput {
  sqlCompletionEnabled?: boolean;
  completionTriggerMode?: SqlCompletionTriggerMode;
  completionAutoActivationDelayMs?: number;
}

export interface DataGridConditionTriggerFacts {
  origin: SqlCompletionTriggerOrigin;
  value: string;
  token: string;
  kind: DataGridConditionHistoryKind;
  insideString?: boolean;
}

export function resolveDataGridConditionCompletionPolicy(settings?: DataGridConditionCompletionSettingsInput | null, explicitDebounceMs = 0): DataGridConditionCompletionPolicy {
  const baseDebounceMs = Number.isFinite(explicitDebounceMs) ? Math.max(0, Math.round(explicitDebounceMs)) : 0;
  const triggerMode = normalizeCompletionTriggerMode(settings?.completionTriggerMode);
  if (settings?.sqlCompletionEnabled === false) {
    return { autoSuggestEnabled: false, manualTriggerAllowed: false, triggerMode, debounceMs: baseDebounceMs };
  }
  const configuredDelay = typeof settings?.completionAutoActivationDelayMs === "number" && Number.isFinite(settings.completionAutoActivationDelayMs) ? Math.max(0, Math.round(settings.completionAutoActivationDelayMs)) : 0;
  const debounceMs = Math.max(baseDebounceMs, configuredDelay);
  if (triggerMode === "manual") {
    return { autoSuggestEnabled: false, manualTriggerAllowed: true, triggerMode, debounceMs };
  }
  return { autoSuggestEnabled: true, manualTriggerAllowed: true, triggerMode, debounceMs };
}

export function shouldTriggerDataGridConditionCompletion(policy: Pick<DataGridConditionCompletionPolicy, "autoSuggestEnabled" | "manualTriggerAllowed" | "triggerMode">, facts: DataGridConditionTriggerFacts): boolean {
  if (facts.insideString) return false;
  if (facts.origin === "explicit") return policy.manualTriggerAllowed;
  if (!policy.autoSuggestEnabled || !facts.value.trim()) return false;
  const hasIdentifierPrefix = facts.token.length > 0;
  const positionalEligible = hasIdentifierPrefix || facts.kind === "where";
  return shouldAllowSqlCompletionTrigger(policy.triggerMode, {
    origin: "typing",
    hasIdentifierPrefix,
    qualifierTriggered: false,
    useDatabasePrefix: null,
    positionalEligible,
  });
}
