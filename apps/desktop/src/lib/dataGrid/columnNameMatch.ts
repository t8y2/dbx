import type { ColumnInfo } from "@/types/database";

/**
 * Resolves a grid column name to its table metadata.
 *
 * Quoted identifiers are case-sensitive (Firebird `"ID"` and `"id"` are distinct
 * columns), so an exact name always wins; a case-insensitive match is accepted
 * only when it is unique. Mirrors the Rust `column_info_for` used for save SQL
 * generation (#15950 review).
 */
export function findColumnMetadata(columns: readonly ColumnInfo[] | undefined, name: string): ColumnInfo | undefined {
  return findUniqueMatch(columns ?? [], name, (column) => column.name);
}

/** Same exact-first rule as {@link findColumnMetadata}, over grid column names. */
export function findColumnIndexByName(columnNames: readonly (string | undefined)[], name: string): number | undefined {
  const exactIndex = columnNames.findIndex((candidate) => candidate === name);
  if (exactIndex >= 0) return exactIndex;
  const normalized = name.toLowerCase();
  let match: number | undefined;
  for (let index = 0; index < columnNames.length; index++) {
    const candidate = columnNames[index];
    if (candidate === undefined || candidate.toLowerCase() !== normalized) continue;
    // Ambiguous case-insensitive matches cannot pick a column safely.
    if (match !== undefined) return undefined;
    match = index;
  }
  return match;
}

function findUniqueMatch<T>(items: readonly T[], name: string, nameOf: (item: T) => string): T | undefined {
  const exact = items.find((item) => nameOf(item) === name);
  if (exact !== undefined) return exact;
  const normalized = name.toLowerCase();
  let match: T | undefined;
  for (const item of items) {
    if (nameOf(item).toLowerCase() !== normalized) continue;
    // Ambiguous case-insensitive matches cannot pick a column safely.
    if (match !== undefined) return undefined;
    match = item;
  }
  return match;
}
