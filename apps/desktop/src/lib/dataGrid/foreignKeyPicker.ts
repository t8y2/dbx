import { uuid } from "@/lib/common/utils";
import { isQueryExecutionErrorResult } from "@/lib/query/queryResultError";
import * as api from "@/lib/backend/api";
import type { ColumnInfo, DatabaseType, ForeignKeyInfo, QueryResult } from "@/types/database";
import type { ForeignKeyDisplayFilterConfig } from "./columnFormatter";
import { buildColumnForeignKeyMap } from "./dataGridForeignKeyNavigation";
import { singleColumnForeignKey } from "./dataGridForeignKeyDisplay";
import { isNumericColumnType, isUuidColumnType, resolveDataGridTypeVisualKind } from "./dataGridColumnType";
import { filterModeIsSupportedForDatabase, combineWhereInputs, filterModeNeedsValue, filterModeUsesList, filterModeUsesRange, parseFilterValue, parseFilterValues } from "./dataGridColumnFilter";
import { buildDataGridContextFilterCondition } from "./dataGridSql";
import { buildTableSelectSql, quoteTableDataIdentifier } from "@/lib/table/tableSelectSql";

export interface ForeignKeyLookup {
  connectionId: string;
  database: string;
  databaseType?: DatabaseType;
  driverProfile?: string;
  serverVersion?: string;
  compatibilityMode?: string;
  identifierQuote?: string;
  schema?: string;
  catalog?: string;
  tableName: string;
  columnName: string;
  displayColumn?: string;
  filter?: ForeignKeyDisplayFilterConfig;
  editing: { rowId: number; col: number };
}

export function pickerReference(keys: ForeignKeyInfo[], column: string) {
  const key = column.toLowerCase();
  if (keys.filter((k) => k.column?.toLowerCase() === key).length !== 1) return;
  return singleColumnForeignKey(buildColumnForeignKeyMap(keys).get(key));
}

const pageSize = 25;
export interface PickerChoice {
  key: string | number;
  label: string;
}
export function foreignKeyPickerChoices(result: QueryResult, keyColumn: string, displayColumn: string): PickerChoice[] {
  const keyIndex = result.columns.indexOf(keyColumn);
  const labelIndex = result.columns.indexOf(displayColumn);
  if (keyIndex < 0 || labelIndex < 0 || result.columns.lastIndexOf(keyColumn) !== keyIndex || result.columns.lastIndexOf(displayColumn) !== labelIndex) return [];
  const incomplete = new Set(result.large_value_cells?.filter((c) => c.column_index === keyIndex).map((c) => c.row_index));
  for (const cell of result.raw_blob_cells ?? []) if (cell.column_index === keyIndex) incomplete.add(cell.row_index);
  const original = new Map(result.raw_key_cells?.filter((c) => c.column_index === keyIndex).map((c) => [c.row_index, c.value]));
  return result.rows.slice(0, pageSize).flatMap((row, i) => {
    if (incomplete.has(i)) return [];
    const key = original.has(i) ? original.get(i) : row[keyIndex];
    if (typeof key !== "string" && !(typeof key === "number" && Number.isSafeInteger(key))) return [];
    return [{ key, label: labelIndex === keyIndex ? "" : String(row[labelIndex] ?? "") }];
  });
}

export function labelColumns(columns: ColumnInfo[], source: ForeignKeyLookup) {
  return columns.filter((c) => c.name !== source.columnName && resolveDataGridTypeVisualKind(c.data_type, source.databaseType) === "string" && !/lob|longtext/i.test(c.data_type));
}

// Search is independent of editValue. Never turn label text into a raw foreign
// key on blur or interpolate it into SQL. Keep the saved display restriction.
export async function loadForeignKeyChoices(source: ForeignKeyLookup, columns: ColumnInfo[], display: string, query: string, page: number, signal: AbortSignal) {
  const { connectionId, databaseType, database, catalog, schema, tableName, columnName, identifierQuote, compatibilityMode, filter } = source;
  const key = columns.find((c) => c.name === columnName);
  const label = columns.find((c) => c.name === display);
  const empty = { items: [], hasMore: false };
  if (!key || !label || signal.aborted) return empty;
  const dialect = { databaseType, identifierQuote, compatibilityMode };
  let whereInput: string | undefined;
  if (query) {
    const terms: string[] = [];
    for (const columnInfo of new Set([key, label])) {
      const type = columnInfo.data_type;
      const text = resolveDataGridTypeVisualKind(type, databaseType) === "string";
      if (!text && !(isNumericColumnType(type) && /^[+-]?\d+$/.test(query)) && !(isUuidColumnType(type) && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(query))) continue;
      const clause = await buildDataGridContextFilterCondition({ ...dialect, columnName: columnInfo.name, columnInfo, mode: text ? (filterModeIsSupportedForDatabase("ilike", databaseType) ? "ilike" : "like") : "equals", value: query });
      if (signal.aborted) return empty;
      if (clause) terms.push(clause);
    }
    if (!terms.length) return empty;
    whereInput = terms.join(" OR ");
  }
  if (filter) {
    const columnInfo = columns.find((c) => c.name === filter.column);
    if (!columnInfo) return empty;
    const mode = filter.mode;
    const clause = await buildDataGridContextFilterCondition({
      ...dialect,
      columnInfo,
      columnName: filter.column,
      mode,
      value: !filterModeNeedsValue(mode) || filterModeUsesList(mode) ? null : parseFilterValue(filter.value ?? "", columnInfo, databaseType),
      values: filterModeUsesList(mode) ? parseFilterValues(filter.value ?? "", columnInfo, databaseType) : undefined,
      endValue: filterModeUsesRange(mode) ? parseFilterValue(filter.endValue ?? "", columnInfo, databaseType) : undefined,
    });
    if (signal.aborted || !clause) return empty;
    whereInput = combineWhereInputs(whereInput, clause);
  }
  const sql = await buildTableSelectSql({
    databaseType,
    identifierQuote,
    database,
    catalog,
    schema,
    tableName,
    driverProfile: source.driverProfile,
    serverVersion: source.serverVersion,
    columns: [...new Set([columnName, display])],
    projectColumns: true,
    includeDatabaseName: true,
    whereInput,
    orderBy: quoteTableDataIdentifier(databaseType, columnName, identifierQuote),
    limit: pageSize + 1,
    offset: page * pageSize,
  });
  if (signal.aborted) return empty;
  const executionId = "foreign-key-picker-" + uuid();
  const cancel = () => void api.cancelQuery(executionId).catch(() => false);
  signal.addEventListener("abort", cancel, { once: true });
  let result: QueryResult;
  try {
    result = await api.executeQuery(connectionId, database, sql, schema, executionId, { catalog, maxRows: pageSize + 1, fetchSize: pageSize + 1, pageSize: pageSize + 1 });
  } finally {
    signal.removeEventListener("abort", cancel);
  }

  const refs = new Set([...(result.large_value_refs ?? []), ...(result.large_value_cells ?? []).flatMap((cell) => (cell.value_ref ? [cell.value_ref] : []))]);
  for (const valueRef of refs) void api.releaseLargeValue({ connectionId, database, catalog, valueRef }).catch(() => {});
  if (!signal.aborted && isQueryExecutionErrorResult(result)) throw new Error(String(result.rows[0]?.[0] ?? tableName));
  return !signal.aborted ? { items: foreignKeyPickerChoices(result, columnName, display), hasMore: result.rows.length > pageSize } : empty;
}
