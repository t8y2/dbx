import { buildDataGridColumnLookupItems, filterDataGridColumnLookupItems } from "./dataGridColumnLookup";

export interface ColumnVisibilityOption {
  column: string;
  comment?: string;
  index: number;
}

export interface ColumnVisibilityFilterOptions {
  sourceColumns?: readonly (string | undefined)[];
  commentByColumn?: ReadonlyMap<string, string>;
}

export function filterColumnVisibilityOptions(columns: readonly string[], query: string, options: ColumnVisibilityFilterOptions = {}): ColumnVisibilityOption[] {
  return filterDataGridColumnLookupItems(
    buildDataGridColumnLookupItems({
      columns,
      sourceColumns: options.sourceColumns,
      commentByColumn: options.commentByColumn,
    }),
    query,
  ).map((item) => ({
    column: item.name,
    ...(item.comment ? { comment: item.comment } : {}),
    index: item.index,
  }));
}

export function visibleColumnIndexesForFilter(availableIndexes: number[], hiddenIndexes: ReadonlySet<number>): number[] {
  const visibleIndexes = availableIndexes.filter((index) => !hiddenIndexes.has(index));
  return visibleIndexes.length > 0 ? visibleIndexes : availableIndexes;
}

export function hiddenColumnIndexesForKeys(hiddenKeys: readonly string[] | undefined, columnKeys: readonly string[], availableIndexes: readonly number[]): Set<number> {
  const available = new Set(availableIndexes);
  const hiddenKeySet = new Set((hiddenKeys ?? []).filter((key): key is string => typeof key === "string"));
  const hiddenIndexes = new Set<number>();

  for (let index = 0; index < columnKeys.length; index++) {
    if (available.has(index) && hiddenKeySet.has(columnKeys[index]!)) hiddenIndexes.add(index);
  }

  if (availableIndexes.length > 0 && hiddenIndexes.size === availableIndexes.length) {
    hiddenIndexes.delete(availableIndexes[0]!);
  }
  return hiddenIndexes;
}

export function hiddenColumnKeysForIndexes(hiddenIndexes: ReadonlySet<number>, autoHiddenIndexes: ReadonlySet<number>, columnKeys: readonly string[], availableIndexes: readonly number[]): string[] {
  return availableIndexes.flatMap((index) => {
    const key = columnKeys[index];
    return hiddenIndexes.has(index) && !autoHiddenIndexes.has(index) && key ? [key] : [];
  });
}

export function nextHiddenColumnIndexes(options: { columnIndex: number; hiddenIndexes: ReadonlySet<number>; totalColumns: number }): Set<number> {
  const next = new Set(options.hiddenIndexes);
  if (next.has(options.columnIndex)) {
    next.delete(options.columnIndex);
    return next;
  }

  if (options.totalColumns - next.size <= 1) return next;
  next.add(options.columnIndex);
  return next;
}

/**
 * Batch counterpart of {@link nextHiddenColumnIndexes}: hides a whole set of
 * columns in one deterministic step and keeps at least one column visible.
 * When the batch would hide every visible column, the first currently visible
 * column is kept instead (same rule as the single-column toggle, expressed once
 * for a set). Duplicate or already-hidden indexes are ignored, and an empty
 * batch is a no-op.
 */
export function hiddenColumnIndexesAfterHiding(options: { columnIndexes: Iterable<number>; hiddenIndexes: ReadonlySet<number>; availableIndexes: readonly number[] }): Set<number> {
  const next = new Set(options.hiddenIndexes);
  const available = new Set(options.availableIndexes);
  const visibleIndexes = options.availableIndexes.filter((index) => !next.has(index));
  const requestedIndexes = [...new Set(options.columnIndexes)].filter((index) => available.has(index) && !next.has(index));
  if (requestedIndexes.length === 0) return next;

  if (visibleIndexes.length - requestedIndexes.length >= 1) {
    for (const index of requestedIndexes) next.add(index);
    return next;
  }

  // 会隐藏全部可见列：保留最前面的一个可见列，其余全部隐藏。
  const keptIndex = visibleIndexes[0];
  for (const index of visibleIndexes) {
    if (index !== keptIndex) next.add(index);
  }
  return next;
}

/**
 * Batch counterpart of {@link nextHiddenColumnIndexes} for showing columns:
 * unhides every requested available column in one step. Duplicate or
 * already-visible indexes are ignored, and an empty batch is a no-op. The
 * input set is never mutated.
 */
export function hiddenColumnIndexesAfterShowing(options: { columnIndexes: Iterable<number>; hiddenIndexes: ReadonlySet<number>; availableIndexes: readonly number[] }): Set<number> {
  const next = new Set(options.hiddenIndexes);
  const available = new Set(options.availableIndexes);
  for (const index of new Set(options.columnIndexes)) {
    if (available.has(index)) next.delete(index);
  }
  return next;
}

/**
 * Batch counterpart of {@link invertedHiddenColumnIndexes} restricted to a
 * target set (e.g. the fields matching the column search): only the requested
 * available columns flip visibility, everything else keeps its state.
 * Keeps at least one column visible: when the flip would hide every column,
 * the first target that was visible before the flip stays visible.
 */
export function hiddenColumnIndexesAfterInverting(options: { columnIndexes: Iterable<number>; hiddenIndexes: ReadonlySet<number>; availableIndexes: readonly number[] }): Set<number> {
  const available = new Set(options.availableIndexes);
  const targets = new Set([...options.columnIndexes].filter((index) => available.has(index)));
  const next = new Set(options.hiddenIndexes);
  for (const index of targets) {
    if (next.has(index)) next.delete(index);
    else next.add(index);
  }

  // 只有 targets 会由可见变为隐藏，所以“全部隐藏”时可从原本可见的 targets 中保留一列。
  if (options.availableIndexes.length > 0 && options.availableIndexes.every((index) => next.has(index))) {
    const retainedIndex = options.availableIndexes.find((index) => targets.has(index) && !options.hiddenIndexes.has(index));
    if (retainedIndex !== undefined) next.delete(retainedIndex);
  }
  return next;
}

export function invertedHiddenColumnIndexes(availableIndexes: number[], hiddenIndexes: ReadonlySet<number>): Set<number> {
  const next = new Set(availableIndexes.filter((index) => !hiddenIndexes.has(index)));
  if (next.size === availableIndexes.length && availableIndexes.length > 0) {
    next.delete(availableIndexes[0]);
  }
  return next;
}

export function allNullColumnIndexes(rows: ReadonlyArray<ReadonlyArray<unknown>>, availableIndexes: number[], includeEmptyStrings = false): number[] {
  if (rows.length === 0) return [];
  // 单遍行扫描 + 候选原地压缩：列一旦见到非 null 即永久剔除，候选清空提前
  // 返回。最坏复杂度同为 O(列×行)（全 null 时无法避免），改进在于常数项：
  // 原实现逐列 rows.every 各自从头扫外层 rows 并逐格调用回调，这里每个
  // 单元格至多访问一次且无闭包调用
  const candidates = [...availableIndexes];
  let count = candidates.length;
  for (const row of rows) {
    let write = 0;
    for (let read = 0; read < count; read++) {
      const value = row[candidates[read]!];
      if (value === null || (includeEmptyStrings && value === "")) candidates[write++] = candidates[read]!;
    }
    count = write;
    if (count === 0) return [];
  }
  candidates.length = count;
  return candidates;
}

export function hiddenColumnIndexesWithAllNullColumns(options: { availableIndexes: number[]; hiddenIndexes: ReadonlySet<number>; allNullIndexes: ReadonlySet<number> }): { hiddenIndexes: Set<number>; autoHiddenIndexes: Set<number> } {
  const next = new Set(options.hiddenIndexes);
  const autoHidden = new Set<number>();
  const available = new Set(options.availableIndexes);

  for (const index of options.allNullIndexes) {
    if (!available.has(index) || next.has(index)) continue;
    next.add(index);
    autoHidden.add(index);
  }

  const hasVisibleColumn = options.availableIndexes.some((index) => !next.has(index));
  if (!hasVisibleColumn && options.availableIndexes.length > 0) {
    const restoredIndex = options.availableIndexes.find((index) => autoHidden.has(index)) ?? options.availableIndexes[0];
    next.delete(restoredIndex);
    autoHidden.delete(restoredIndex);
  }

  return { hiddenIndexes: next, autoHiddenIndexes: autoHidden };
}

export function removeAutoHiddenColumnIndexes(hiddenIndexes: ReadonlySet<number>, autoHiddenIndexes: ReadonlySet<number>): Set<number> {
  const next = new Set(hiddenIndexes);
  for (const index of autoHiddenIndexes) {
    next.delete(index);
  }
  return next;
}

export function areCellValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b)) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function identicalValueColumnIndexes(rows: ReadonlyArray<ReadonlyArray<unknown>>, candidateIndexes: readonly number[]): number[] {
  if (rows.length < 2) return [];
  const candidates = [...candidateIndexes];
  let count = candidates.length;
  if (count === 0) return [];

  const firstRow = rows[0];
  if (!firstRow) return [];

  for (let rowIndex = 1; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex];
    if (!row) continue;
    let write = 0;
    for (let read = 0; read < count; read++) {
      const col = candidates[read]!;
      if (areCellValuesEqual(row[col], firstRow[col])) {
        candidates[write++] = col;
      }
    }
    count = write;
    if (count === 0) return [];
  }
  candidates.length = count;
  return candidates;
}
