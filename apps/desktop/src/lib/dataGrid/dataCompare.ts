import type { ColumnInfo, DatabaseType, QueryResult } from "@/types/database";

export type DataCompareCellValue = QueryResult["rows"][number][number];

export type SamplingStrategy = "Random" | "ExtremeValues" | "Hybrid";

export interface DegradationThreshold {
  fullCompareMaxRows: number;
  sampleMaxRows: number;
  sampleSize: number;
  extremeSampleCount: number;
}

export interface DataCompareChangedCell {
  column: string;
  source: DataCompareCellValue;
  target: DataCompareCellValue;
}

export interface DataCompareRow {
  key: string;
  keyValues: Record<string, DataCompareCellValue>;
  values: Record<string, DataCompareCellValue>;
}

export interface DataCompareModifiedRow {
  key: string;
  keyValues: Record<string, DataCompareCellValue>;
  sourceValues: Record<string, DataCompareCellValue>;
  targetValues: Record<string, DataCompareCellValue>;
  changes: DataCompareChangedCell[];
}

export interface DataCompareResult {
  added: DataCompareRow[];
  removed: DataCompareRow[];
  modified: DataCompareModifiedRow[];
  /** Rows matching on key columns whose differences all fall in ignored columns; identical for diff and sync purposes. */
  ignoredOnlyCount?: number;
}

export interface DataComparePreparationOptions {
  tableName: string;
  schema?: string;
  columns: string[];
  keyColumns: string[];
  /** Columns whose value differences are tolerated: still read, never compared. */
  ignoredColumns?: string[];
  columnInfo?: ColumnInfo[];
  sourceRows: DataCompareCellValue[][];
  targetRows: DataCompareCellValue[][];
  databaseType?: DatabaseType;
}

export interface DataComparePreparation {
  result: DataCompareResult;
  syncStatements: string[];
  syncSql: string;
}

export interface DataCompareFromTablesOptions {
  sourceConnectionId: string;
  sourceDatabase: string;
  sourceSchema: string;
  sourceTable: string;
  targetConnectionId: string;
  targetDatabase: string;
  targetSchema: string;
  targetTable: string;
  columns: string[];
  keyColumns: string[];
  /** Columns whose value differences are tolerated: still read, never compared. */
  ignoredColumns?: string[];
  /** Source-side column names aligned positionally with `columns`; needed when the two databases store identifier case differently (e.g. SQL Server vs Oracle). */
  sourceColumns?: string[];
  fetchBatchSize?: number;
  degradationThreshold?: DegradationThreshold;
  samplingStrategy?: SamplingStrategy;
  enableChecksum?: boolean;
}

export interface DataCompareMissingTargetOptions {
  sourceConnectionId: string;
  sourceDatabase: string;
  sourceSchema: string;
  sourceTable: string;
  targetConnectionId: string;
  targetDatabase: string;
  targetSchema: string;
  targetTable: string;
  keyColumns: string[];
  fetchBatchSize?: number;
  degradationThreshold?: DegradationThreshold;
  samplingStrategy?: SamplingStrategy;
  enableChecksum?: boolean;
}

export interface DataCompareFromTablesPreparation extends DataComparePreparation {
  preSyncStatements: string[];
  sourceRowCount: number;
  targetRowCount: number;
  sourceTruncated: boolean;
  targetTruncated: boolean;
  /** Rows per side this compare was allowed to inspect; fewer than the full table when truncated or sampled. */
  rowBudget: number;
  syncEligible: boolean;
}

export interface DataCompareSyncPlanTableOptions {
  tableName: string;
  schema?: string;
  columns: string[];
  keyColumns: string[];
  columnInfo?: ColumnInfo[];
  diff: DataCompareResult;
  databaseType?: DatabaseType;
  preSyncStatements?: string[];
  syncEligible: boolean;
}

export interface DataCompareSyncPlanOptions {
  tables: DataCompareSyncPlanTableOptions[];
}

export interface DataCompareSyncPlan {
  insertCount: number;
  updateCount: number;
  deleteCount: number;
  statementCount: number;
  syncStatements: string[];
  syncSql: string;
}

/** Minimal column shape a match-column picker needs, so it can be fed straight from `getColumns`. */
export type CompareKeyColumnOption = Pick<ColumnInfo, "name" | "is_primary_key">;

/**
 * Safely infers the columns to use as comparison keys for a table.
 *
 * Only primary-key columns are trusted: a primary key is unique by
 * definition, so comparing on it can never produce duplicate-key failures.
 * Composite primary keys are returned as-is.
 *
 * When no primary key exists an empty array is returned so the caller can ask
 * the user to pick matching columns explicitly. Falling back to the first
 * column would silently select an arbitrary, possibly non-unique field
 * (category, status, date, ...) and make the whole table comparison fail with
 * an unhelpful duplicate-key error.
 */
export function inferCompareKeyColumns(columns: CompareKeyColumnOption[]): string[] {
  const primaryKeys: string[] = [];
  for (const column of columns) {
    if (column.is_primary_key) primaryKeys.push(column.name);
  }
  return primaryKeys;
}

/**
 * Normalizes a match-column selection: trims entries, drops blanks and removes
 * case-insensitive duplicates while keeping the caller's order.
 *
 * Order is preserved because the backend builds each row key from `keyColumns`
 * in order; a stable order keeps diff keys identical between runs, and it lets a
 * composite primary key keep the column order the table declares.
 */
export function normalizeKeyColumns(columns: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const column of columns) {
    const name = column.trim();
    if (!name) continue;
    const lowerName = name.toLowerCase();
    if (seen.has(lowerName)) continue;
    seen.add(lowerName);
    normalized.push(name);
  }
  return normalized;
}

/**
 * Compares two match-column selections ignoring order and identifier case.
 * Used to decide whether a manual selection still equals the inferred primary
 * key, in which case it carries no override.
 */
export function sameKeyColumns(a: readonly string[], b: readonly string[]): boolean {
  const normalizedA = normalizeKeyColumns(a);
  const normalizedB = normalizeKeyColumns(b);
  if (normalizedA.length !== normalizedB.length) return false;
  const lowerB = new Set(normalizedB.map((column) => column.toLowerCase()));
  return normalizedA.every((column) => lowerB.has(column.toLowerCase()));
}

export interface CompareColumnIntersection {
  /** Target-side column names, kept in source order. */
  columns: string[];
  /** Source-side names aligned positionally with `columns`. */
  sourceColumns: string[];
}

/**
 * Intersects source and target columns case-insensitively.
 *
 * Databases store identifier case differently (SQL Server keeps the created
 * case, Oracle and Dameng store upper case, PostgreSQL lower case), so a
 * migrated table's columns only match across engines when compared without
 * case. Target names are canonical because sync SQL runs against the target.
 */
export function intersectCompareColumns(sourceColumns: Pick<ColumnInfo, "name">[], targetColumns: Pick<ColumnInfo, "name">[], overrides: ReadonlyArray<readonly [string, string]> = []): CompareColumnIntersection {
  const mapping = new Map(overrides);
  if (overrides.length) {
    const distinct = (items: Pick<ColumnInfo, "name">[]) => items.every(({ name }) => name.trim() !== "" && name.trim() === name) && new Set(items.map((item) => item.name.toLowerCase())).size === items.length;
    if (!distinct(sourceColumns) || !distinct(targetColumns) || mapping.size !== overrides.length || overrides.some(([from, to]) => !sourceColumns.some((c) => c.name === from) || !targetColumns.some((c) => c.name === to))) throw new Error("Invalid or ambiguous column mapping");
  }
  const targetNamesByLowerName = new Map<string, string>();
  for (const column of targetColumns) {
    const lowerName = column.name.toLowerCase();
    if (!targetNamesByLowerName.has(lowerName)) targetNamesByLowerName.set(lowerName, column.name);
  }

  const columns: string[] = [];
  const sourceNames: string[] = [];
  // Reserve explicit destinations before case-insensitive matching, regardless
  // of whether the same-named source column appears before or after the override.
  const reserved = new Set(overrides.map(([, target]) => target.toLowerCase()));
  const matched = new Set<string>();
  for (const column of sourceColumns) {
    const lowerName = column.name.toLowerCase();
    if (!mapping.has(column.name) && reserved.has(lowerName)) continue;
    const targetName = mapping.get(column.name) ?? targetNamesByLowerName.get(lowerName);
    if (targetName === undefined) continue;
    const targetKey = targetName.toLowerCase();
    if (matched.has(targetKey)) {
      if (mapping.size) throw new Error("Duplicate target column: " + targetName);
      continue;
    }
    matched.add(targetKey);
    columns.push(targetName);
    sourceNames.push(column.name);
  }
  return { columns, sourceColumns: sourceNames };
}

// The dialog selects source-side names. A stale ignored name must never
// fall through and hide an unrelated column that now has that target name.
export function mappedCompareIgnoredColumns(matched: CompareColumnIntersection, global: readonly string[], local: readonly string[] | undefined, canonicalKeys: readonly string[]): string[] {
  const requested = new Set([...global, ...(local ?? [])].map((name) => name.trim().toLowerCase()));
  const keys = new Set(canonicalKeys.map((key) => key.toLowerCase()));
  return matched.columns.filter((name, i) => requested.has(matched.sourceColumns[i].toLowerCase()) && !keys.has(name.toLowerCase()));
}
export function compareProjectionSignature(matched: CompareColumnIntersection): string {
  return JSON.stringify([matched.sourceColumns, matched.columns]);
}
export function compareTargetName(source: string, matched: CompareColumnIntersection): string | undefined {
  const index = matched.sourceColumns.findIndex((name) => name.toLowerCase() === source.toLowerCase());
  return index < 0 ? undefined : matched.columns[index];
}

/**
 * Resolves a column name to the matching entry of `columns`, ignoring case.
 * Returns undefined when no column matches.
 */
export function matchColumnNameIgnoreCase(name: string, columns: string[]): string | undefined {
  const lowerName = name.toLowerCase();
  return columns.find((column) => column.toLowerCase() === lowerName);
}

/**
 * Effective ignored columns of one compare task: the global list plus the
 * table's own additions, resolved case-insensitively against the columns being
 * compared (a cross-database compare may store identifier case differently).
 *
 * Duplicates are removed, the result keeps the compared-column order, and match
 * (key) columns always win over ignoring: a name that is also a key column
 * keeps its key role, because locating rows must not break.
 */
export function resolveEffectiveIgnoredColumns(input: { globalIgnoredColumns: readonly string[]; tableIgnoredColumns?: readonly string[]; columns: readonly string[]; keyColumns: readonly string[] }): string[] {
  const requested = new Set<string>();
  for (const name of [...input.globalIgnoredColumns, ...(input.tableIgnoredColumns ?? [])]) {
    const trimmed = name.trim();
    if (trimmed) requested.add(trimmed.toLowerCase());
  }
  if (requested.size === 0) return [];
  const keyColumns = new Set(input.keyColumns.map((column) => column.toLowerCase()));
  return input.columns.filter((column) => requested.has(column.toLowerCase()) && !keyColumns.has(column.toLowerCase()));
}

/**
 * Picks audit-style columns (names containing "create" or "update",
 * case-insensitive — created_at, updated_by, gmt_create, ...) from the given
 * columns for the "ignore audit fields" shortcut. The result only ever fills
 * the editable ignore list; nothing is ignored automatically.
 */
export function auditColumnCandidates(columns: readonly string[]): string[] {
  return columns.filter((column) => /create|update/i.test(column));
}

/**
 * Ignored column names that match none of the given column lists — across all
 * compared tables, almost certainly a typo, since a name missing from a single
 * table is expected in a multi-table compare.
 */
export function ignoredColumnsWithoutMatch(names: readonly string[], columnLists: readonly (readonly string[])[]): string[] {
  return names.filter((name) => !columnLists.some((columns) => matchColumnNameIgnoreCase(name, [...columns]) !== undefined));
}
