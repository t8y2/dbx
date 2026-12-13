import { displayCellValue, type CellValue } from "@/lib/dataGrid/cellValue";
import type { ColumnFormatterConfig, ForeignKeyDisplayFilterConfig } from "@/lib/dataGrid/columnFormatter";
import { isNumericColumnType } from "@/lib/dataGrid/dataGridColumnType";
import { foreignKeyColumnLookupKey, type ForeignKeyAssociation, type ForeignKeyIdentifierMatchOptions } from "@/lib/dataGrid/dataGridForeignKeyNavigation";
import type { ColumnInfo, QueryResult, ReferenceKeyInfo } from "@/types/database";

export type ForeignKeyDisplayConfig = Extract<ColumnFormatterConfig, { kind: "foreign-key-display" }>;

export const FOREIGN_KEY_DISPLAY_BATCH_SIZE = 500;
export const FOREIGN_KEY_DISPLAY_COMPOSITE_BATCH_SIZE = 200;
export const FOREIGN_KEY_DISPLAY_COMPOSITE_MAX_GROUPS = 50;
export const FOREIGN_KEY_DISPLAY_MAX_VALUES = 2000;
export const FOREIGN_KEY_DISPLAY_REQUEST_CONCURRENCY = 2;
export const FOREIGN_KEY_DISPLAY_REQUEST_CACHE_TTL_MS = 30_000;
export const FOREIGN_KEY_DISPLAY_REQUEST_CACHE_MAX_ENTRIES = 128;

export interface ForeignKeyDisplayQueryGroup {
  prefixValues: CellValue[];
  lastValues: CellValue[];
}

export interface ForeignKeyDisplayRequestCoordinatorOptions {
  concurrency?: number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
}

interface ForeignKeyDisplayRequestEntry {
  generation: number;
  state: "queued" | "running" | "resolved" | "cancelled";
  expiresAt: number;
  promise: Promise<unknown | undefined>;
  resolve: (value: unknown | undefined) => void;
  reject: (reason: unknown) => void;
  task: () => Promise<unknown>;
}

export interface ForeignKeyDisplayRequestCoordinator {
  beginGeneration(): number;
  isCurrent(generation: number): boolean;
  request<T>(generation: number, key: string, task: () => Promise<T>): Promise<T | undefined>;
  dispose(): void;
}

export function createForeignKeyDisplayRequestCoordinator(options: ForeignKeyDisplayRequestCoordinatorOptions = {}): ForeignKeyDisplayRequestCoordinator {
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? FOREIGN_KEY_DISPLAY_REQUEST_CONCURRENCY));
  const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? FOREIGN_KEY_DISPLAY_REQUEST_CACHE_TTL_MS);
  const maxCacheEntries = Math.max(1, Math.floor(options.maxCacheEntries ?? FOREIGN_KEY_DISPLAY_REQUEST_CACHE_MAX_ENTRIES));
  const now = options.now ?? Date.now;
  const cache = new Map<string, ForeignKeyDisplayRequestEntry>();
  const queue: Array<{ key: string; entry: ForeignKeyDisplayRequestEntry }> = [];
  let generation = 0;
  let active = 0;
  let disposed = false;
  const isCurrent = (requestGeneration: number) => !disposed && requestGeneration === generation;

  const removeEntry = (key: string, entry: ForeignKeyDisplayRequestEntry) => {
    if (cache.get(key) === entry) cache.delete(key);
  };
  const cancelQueuedEntry = (key: string, entry: ForeignKeyDisplayRequestEntry) => {
    if (entry.state !== "queued") return;
    entry.state = "cancelled";
    removeEntry(key, entry);
    entry.resolve(undefined);
  };
  const pruneCache = () => {
    const timestamp = now();
    for (const [key, entry] of cache) {
      if (entry.state === "resolved" && entry.expiresAt <= timestamp) cache.delete(key);
    }
    if (cache.size <= maxCacheEntries) return;
    for (const [key, entry] of cache) {
      if (cache.size <= maxCacheEntries) break;
      if (entry.state === "resolved") cache.delete(key);
    }
  };
  const drain = () => {
    while (!disposed && active < concurrency && queue.length) {
      const queued = queue.shift()!;
      const { key, entry } = queued;
      if (entry.state !== "queued") continue;
      if (entry.generation !== generation) {
        cancelQueuedEntry(key, entry);
        continue;
      }
      entry.state = "running";
      active += 1;
      void entry
        .task()
        .then((value) => {
          entry.state = "resolved";
          entry.expiresAt = now() + cacheTtlMs;
          entry.resolve(value);
          pruneCache();
        })
        .catch((error) => {
          removeEntry(key, entry);
          entry.reject(error);
        })
        .finally(() => {
          active -= 1;
          drain();
        });
    }
  };

  return {
    beginGeneration() {
      generation += 1;
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        const { key, entry } = queue[index];
        if (entry.generation === generation) continue;
        queue.splice(index, 1);
        cancelQueuedEntry(key, entry);
      }
      drain();
      return generation;
    },
    isCurrent,
    request<T>(requestGeneration: number, key: string, task: () => Promise<T>): Promise<T | undefined> {
      if (disposed || requestGeneration !== generation) return Promise.resolve(undefined);
      pruneCache();
      const cached = cache.get(key);
      if (cached) {
        cache.delete(key);
        cache.set(key, cached);
        return cached.promise.then((value) => (isCurrent(requestGeneration) ? (value as T | undefined) : undefined));
      }
      let resolve!: (value: unknown | undefined) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<unknown | undefined>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      const entry: ForeignKeyDisplayRequestEntry = {
        generation: requestGeneration,
        state: "queued",
        expiresAt: Number.POSITIVE_INFINITY,
        promise,
        resolve,
        reject,
        task,
      };
      cache.set(key, entry);
      queue.push({ key, entry });
      drain();
      return promise.then((value) => (isCurrent(requestGeneration) ? (value as T | undefined) : undefined));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      for (const { key, entry } of queue) cancelQueuedEntry(key, entry);
      queue.length = 0;
      cache.clear();
    },
  };
}

export function foreignKeyDisplayAssociationMatches(config: ForeignKeyDisplayConfig, association: ForeignKeyAssociation, currentSchema?: string, identifierOptions?: ForeignKeyIdentifierMatchOptions): boolean {
  const fk = association.foreignKey;
  const expectedSchema = config.refSchema || currentSchema || "";
  const actualSchema = fk.ref_schema || currentSchema || "";
  if (foreignKeyColumnLookupKey(expectedSchema, identifierOptions) !== foreignKeyColumnLookupKey(actualSchema, identifierOptions)) return false;
  if (foreignKeyColumnLookupKey(config.refTable, identifierOptions) !== foreignKeyColumnLookupKey(fk.ref_table, identifierOptions)) return false;
  if (association.columnPairs.length !== config.keyPairs.length) return false;
  if (config.keyPairs.length === 1 && !config.keyPairs[0]!.sourceColumn.trim()) {
    return foreignKeyColumnLookupKey(config.keyPairs[0]!.refColumn, identifierOptions) === foreignKeyColumnLookupKey(association.columnPairs[0]!.ref_column, identifierOptions);
  }
  const expectedPairs = config.keyPairs.map((pair) => `${foreignKeyColumnLookupKey(pair.sourceColumn, identifierOptions)}\u0000${foreignKeyColumnLookupKey(pair.refColumn, identifierOptions)}`).sort();
  const actualPairs = association.columnPairs.map((pair) => `${foreignKeyColumnLookupKey(pair.column, identifierOptions)}\u0000${foreignKeyColumnLookupKey(pair.ref_column, identifierOptions)}`).sort();
  return expectedPairs.every((pair, index) => pair === actualPairs[index]);
}

export function findMatchingForeignKeyDisplayAssociation(config: ForeignKeyDisplayConfig, associations: readonly ForeignKeyAssociation[], currentSchema?: string, identifierOptions?: ForeignKeyIdentifierMatchOptions): ForeignKeyAssociation | undefined {
  return associations.find((association) => foreignKeyDisplayAssociationMatches(config, association, currentSchema, identifierOptions));
}

export function foreignKeyDisplayConfigIsUsable(config: ForeignKeyDisplayConfig, associations: readonly ForeignKeyAssociation[], currentSchema?: string, identifierOptions?: ForeignKeyIdentifierMatchOptions): boolean {
  if (config.referenceMode === "manual") return true;
  return associations.some((association) => foreignKeyDisplayAssociationMatches(config, association, currentSchema, identifierOptions));
}

export function foreignKeyDisplayRequiresUniquenessCheck(config: ForeignKeyDisplayConfig, matchedAssociation: ForeignKeyAssociation | undefined): boolean {
  return config.referenceMode === "manual" || !matchedAssociation || matchedAssociation.virtual === true;
}

export type ManualReferenceMetadataStatus = "loading" | "available" | "unavailable";
export type ManualReferenceColumnValidation = "pending" | "valid" | "invalid" | "unavailable";

export function foreignKeyDisplayTargetColumnsAreUnique(columns: readonly ColumnInfo[], referenceKeys: readonly ReferenceKeyInfo[], refColumns: readonly string[], filter?: ForeignKeyDisplayFilterConfig): boolean {
  if (refColumns.length === 0) return false;
  const trimmed = refColumns.map((column) => column.trim());
  if (trimmed.some((column) => !column)) return false;
  const refColumnSet = new Set(trimmed);
  if (refColumnSet.size !== trimmed.length) return false;
  const columnNames = new Set(columns.map((column) => column.name));
  if (trimmed.some((column) => !columnNames.has(column))) return false;
  const bound = new Set(trimmed);
  if (filter?.mode === "equals" && filter.value?.trim() && filter.column.trim()) {
    bound.add(filter.column.trim());
  }
  return referenceKeys.some((key) => key.columns.length > 0 && key.columns.some((column) => refColumnSet.has(column)) && key.columns.every((column) => bound.has(column)));
}

export function foreignKeyDisplayTargetValidation(columns: readonly ColumnInfo[], referenceKeys: readonly ReferenceKeyInfo[], refColumns: readonly string[], metadataStatus: ManualReferenceMetadataStatus, filter?: ForeignKeyDisplayFilterConfig): ManualReferenceColumnValidation {
  if (metadataStatus === "loading") return "pending";
  if (metadataStatus === "unavailable") return "unavailable";
  return foreignKeyDisplayTargetColumnsAreUnique(columns, referenceKeys, refColumns, filter) ? "valid" : "invalid";
}

export function manualReferenceKeySupportsColumns(referenceKeys: readonly ReferenceKeyInfo[], refColumns: readonly string[], filter?: ForeignKeyDisplayFilterConfig): boolean {
  if (refColumns.length === 0) return false;
  const trimmed = refColumns.map((column) => column.trim());
  if (trimmed.some((column) => !column)) return false;
  const bound = new Set(trimmed);
  if (bound.size !== trimmed.length) return false;
  if (filter?.mode === "equals" && filter.value?.trim() && filter.column.trim()) {
    bound.add(filter.column.trim());
  }
  const primaryColumn = trimmed[0]!;
  return referenceKeys.some((key) => key.columns.length > 0 && key.columns.includes(primaryColumn) && key.columns.every((column) => bound.has(column)));
}

export function manualReferenceKeyColumns(columns: readonly ColumnInfo[], referenceKeys: readonly ReferenceKeyInfo[], filter?: ForeignKeyDisplayFilterConfig, extraRefColumns?: readonly string[]): ColumnInfo[] {
  const extras = (extraRefColumns ?? []).map((column) => column.trim()).filter(Boolean);
  return columns.filter((column) => manualReferenceKeySupportsColumns(referenceKeys, [column.name, ...extras], filter));
}

export function manualReferenceKeyColumnIsUnique(columns: readonly ColumnInfo[], referenceKeys: readonly ReferenceKeyInfo[], columnName: string, filter?: ForeignKeyDisplayFilterConfig, extraRefColumns?: readonly string[]): boolean {
  const extras = (extraRefColumns ?? []).map((column) => column.trim());
  if (!columnName.trim() || extras.some((column) => !column)) return false;
  const allRefColumns = [columnName, ...extras];
  const columnNames = new Set(columns.map((column) => column.name));
  if (allRefColumns.some((column) => !columnNames.has(column))) return false;
  return manualReferenceKeySupportsColumns(referenceKeys, allRefColumns, filter);
}

export function manualReferenceColumnValidation(
  columns: readonly ColumnInfo[],
  referenceKeys: readonly ReferenceKeyInfo[],
  columnName: string,
  metadataStatus: ManualReferenceMetadataStatus,
  filter?: ForeignKeyDisplayFilterConfig,
  extraRefColumns?: readonly string[],
): ManualReferenceColumnValidation {
  if (metadataStatus === "loading") return "pending";
  if (metadataStatus === "unavailable") return "unavailable";
  return manualReferenceKeyColumnIsUnique(columns, referenceKeys, columnName, filter, extraRefColumns) ? "valid" : "invalid";
}

export function reconcileManualReferenceColumn(currentColumn: string, referenceColumns: readonly ColumnInfo[], metadataStatus: ManualReferenceMetadataStatus): string {
  if (currentColumn || metadataStatus !== "available") return currentColumn;
  return referenceColumns[0]?.name ?? "";
}

function canonicalNumericReferenceValue(value: string | number): string | undefined {
  const text = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "") : value.trim();
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) return undefined;
  const integerDigits = match[2] ?? "";
  const fractionalDigits = match[3] ?? match[4] ?? "";
  const explicitExponent = Number(match[5] ?? 0);
  if (!Number.isSafeInteger(explicitExponent)) return undefined;
  let digits = `${integerDigits}${fractionalDigits}`;
  const firstNonZero = digits.search(/[1-9]/);
  if (firstNonZero < 0) return "0";
  let decimalPosition = integerDigits.length + explicitExponent - firstNonZero;
  digits = digits.slice(firstNonZero).replace(/0+$/, "");
  decimalPosition -= digits.length;
  return `${match[1] === "-" ? "-" : ""}${digits}e${decimalPosition}`;
}

export function foreignKeyDisplayValueKey(value: CellValue | undefined, keyDataType?: string): string | undefined {
  if (value === null || value === undefined || typeof value === "object") return undefined;
  if (isNumericColumnType(keyDataType) && (typeof value === "number" || typeof value === "string")) {
    const numericValue = canonicalNumericReferenceValue(value);
    if (numericValue !== undefined) return `numeric\u0000${numericValue}`;
  }
  return `${typeof value}\u0000${String(value)}`;
}

export function foreignKeyDisplayTupleKey(values: readonly (CellValue | undefined)[], keyDataTypes?: readonly (string | undefined)[]): string | undefined {
  if (values.length === 0) return undefined;
  if (values.length === 1) return foreignKeyDisplayValueKey(values[0], keyDataTypes?.[0]);
  const parts: string[] = [];
  for (let index = 0; index < values.length; index += 1) {
    const part = foreignKeyDisplayValueKey(values[index], keyDataTypes?.[index]);
    if (!part) return undefined;
    parts.push(part);
  }
  return JSON.stringify(parts);
}

export function foreignKeyDisplayLookupRequestKey(options: {
  connectionId: string;
  database?: string;
  catalog?: string;
  schema?: string;
  table: string;
  refColumns: readonly string[];
  displayColumn: string;
  keyDataTypes?: readonly (string | undefined)[];
  filter?: ForeignKeyDisplayFilterConfig;
  tuples: readonly (readonly CellValue[])[];
}): string {
  const tupleKeys = options.tuples.map((tuple) => foreignKeyDisplayTupleKey(tuple, options.keyDataTypes) ?? "").sort();
  return JSON.stringify(["lookup", options.connectionId, options.database ?? "", options.catalog ?? "", options.schema ?? "", options.table, options.refColumns, options.displayColumn, options.keyDataTypes ?? [], options.filter ?? null, tupleKeys]);
}

export function collectForeignKeyDisplayTuples(rows: QueryResult["rows"], columnIndexes: readonly number[], keyDataTypes?: readonly (string | undefined)[], maxValues = FOREIGN_KEY_DISPLAY_MAX_VALUES): CellValue[][] {
  if (columnIndexes.length === 0 || columnIndexes.some((index) => index < 0)) return [];
  const tuples: CellValue[][] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const tuple = columnIndexes.map((columnIndex) => row[columnIndex] as CellValue | undefined);
    const key = foreignKeyDisplayTupleKey(tuple, keyDataTypes);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    tuples.push(tuple as CellValue[]);
    if (tuples.length >= maxValues) break;
  }
  return tuples;
}

export function splitForeignKeyDisplayBatches(tuples: readonly (readonly CellValue[])[], keyDataTypes?: readonly (string | undefined)[], maxTuplesPerBatch?: number, maxGroupsPerBatch = FOREIGN_KEY_DISPLAY_COMPOSITE_MAX_GROUPS): ForeignKeyDisplayQueryGroup[][] {
  if (tuples.length === 0) return [];
  const arity = tuples[0]?.length ?? 0;
  if (arity === 0) return [];
  const effectiveMaxTuples = maxTuplesPerBatch ?? (arity === 1 ? FOREIGN_KEY_DISPLAY_BATCH_SIZE : FOREIGN_KEY_DISPLAY_COMPOSITE_BATCH_SIZE);
  if (effectiveMaxTuples <= 0 || maxGroupsPerBatch <= 0) return [];

  if (arity === 1) {
    const values = tuples.map((tuple) => tuple[0]!);
    const batches: ForeignKeyDisplayQueryGroup[][] = [];
    for (let index = 0; index < values.length; index += effectiveMaxTuples) {
      batches.push([{ prefixValues: [], lastValues: values.slice(index, index + effectiveMaxTuples) }]);
    }
    return batches;
  }

  const prefixTypes = keyDataTypes?.slice(0, -1);
  const grouped = new Map<string, ForeignKeyDisplayQueryGroup>();
  for (const tuple of tuples) {
    if (tuple.length !== arity) continue;
    const prefixValues = tuple.slice(0, -1) as CellValue[];
    const lastValue = tuple[tuple.length - 1]!;
    const prefixKey = foreignKeyDisplayTupleKey(prefixValues, prefixTypes);
    if (!prefixKey) continue;
    let group = grouped.get(prefixKey);
    if (!group) {
      group = { prefixValues, lastValues: [] };
      grouped.set(prefixKey, group);
    }
    group.lastValues.push(lastValue);
  }

  const chunkedGroups: ForeignKeyDisplayQueryGroup[] = [];
  for (const group of grouped.values()) {
    for (let index = 0; index < group.lastValues.length; index += effectiveMaxTuples) {
      chunkedGroups.push({
        prefixValues: group.prefixValues,
        lastValues: group.lastValues.slice(index, index + effectiveMaxTuples),
      });
    }
  }

  const batches: ForeignKeyDisplayQueryGroup[][] = [];
  let currentBatch: ForeignKeyDisplayQueryGroup[] = [];
  let currentTupleCount = 0;
  for (const group of chunkedGroups) {
    if (currentBatch.length > 0 && (currentBatch.length >= maxGroupsPerBatch || currentTupleCount + group.lastValues.length > effectiveMaxTuples)) {
      batches.push(currentBatch);
      currentBatch = [];
      currentTupleCount = 0;
    }
    currentBatch.push(group);
    currentTupleCount += group.lastValues.length;
  }
  if (currentBatch.length > 0) batches.push(currentBatch);
  return batches;
}

export function foreignKeyDisplayMapFromResult(result: QueryResult, keyColumns: readonly string[], displayColumn: string, keyDataTypes?: readonly (string | undefined)[]): Map<string, string> {
  const map = new Map<string, string>();
  const keyIndexes = keyColumns.map((keyColumn) => result.columns.findIndex((column) => column === keyColumn));
  const displayIndex = result.columns.findIndex((column) => column === displayColumn);
  if (keyIndexes.length === 0 || keyIndexes.some((index) => index < 0) || displayIndex < 0) return map;
  for (const row of result.rows) {
    const tuple = keyIndexes.map((index) => row[index] as CellValue | undefined);
    const key = foreignKeyDisplayTupleKey(tuple, keyDataTypes);
    const labelValue = row[displayIndex] as CellValue | undefined;
    if (!key || labelValue === null || labelValue === undefined || map.has(key)) continue;
    map.set(key, displayCellValue(labelValue));
  }
  return map;
}

export function formatForeignKeyDisplayValue(value: CellValue, tupleValues: readonly (CellValue | undefined)[] | undefined, labels: ReadonlyMap<string, string> | undefined, keyDataTypes?: readonly (string | undefined)[]): string {
  const raw = displayCellValue(value);
  const key = tupleValues ? foreignKeyDisplayTupleKey(tupleValues, keyDataTypes) : undefined;
  const label = key ? labels?.get(key) : undefined;
  if (label === undefined || label === raw || !label.trim()) return raw;
  return `${raw} (${label})`;
}
