import type { DatabaseType } from "@/types/database";
import { isNumericColumnType } from "@/lib/dataGrid/dataGridColumnType";

export type DataGridSortDirection = "asc" | "desc";
export type DataGridSortMode = "database" | "local";

/**
 * Cassandra rejects ORDER BY unless the partition key is restricted by an
 * equality filter, so a browse query can never be sorted database-side there
 * and the sort would keep failing on every refresh or page jump while applied.
 */
export function databaseSortSupportedForDatabase(databaseType?: DatabaseType): boolean {
  return databaseType !== "cassandra";
}

/**
 * Result-column positions of the table's complete primary key, appended to a
 * database sort so tied rows keep one order across pages and exports. Empty
 * unless every key column maps to exactly one result column.
 */
export function primaryKeyTieBreakerIndexes(sourceColumns: readonly (string | undefined)[] | undefined, primaryKeys: readonly string[] | undefined): number[] {
  if (!sourceColumns?.length || !primaryKeys?.length) return [];
  const indexes: number[] = [];
  for (const primaryKey of primaryKeys) {
    const matches = sourceColumns.flatMap((column, index) => (column === primaryKey ? [index] : []));
    if (matches.length !== 1) return [];
    indexes.push(matches[0]!);
  }
  return indexes;
}

export interface DataGridSortState {
  column: string | null;
  columnIndex: number | null;
  direction: DataGridSortDirection;
}

interface SimpleDataGridOrderBy {
  column: string;
  direction: DataGridSortDirection;
  quoted: boolean;
}

// Only recognize complete lists of generated keys. Complex manual expressions
// must survive schema refreshes untouched, even if the first key looks simple.
function parseSimpleDataGridOrderBy(orderBy: string | undefined): SimpleDataGridOrderBy[] | undefined {
  const input = orderBy?.trim();
  if (!input) return undefined;
  const term = /\s*((?:n\.)?(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[(?:[^\]]|\]\])+\]|[A-Za-z_][A-Za-z0-9_$]*))\s+(ASC|DESC)\s*(,|$)/iy;
  const keys: SimpleDataGridOrderBy[] = [];
  while (term.lastIndex < input.length) {
    const match = term.exec(input);
    if (!match) return undefined;
    keys.push(simpleDataGridOrderByKey(match[1]!.replace(/^n\./i, ""), match[2]!.toLowerCase() as DataGridSortDirection));
    if (!match[3]) return keys;
  }
  return undefined;
}

function simpleDataGridOrderByKey(identifier: string, direction: DataGridSortDirection): SimpleDataGridOrderBy {
  if (identifier.startsWith('"')) return { column: identifier.slice(1, -1).replace(/""/g, '"'), direction, quoted: true };
  if (identifier.startsWith("`")) return { column: identifier.slice(1, -1).replace(/``/g, "`"), direction, quoted: true };
  if (identifier.startsWith("[")) return { column: identifier.slice(1, -1).replace(/\]\]/g, "]"), direction, quoted: true };
  return { column: identifier, direction, quoted: false };
}

function simpleDataGridColumnMatches(orderBy: SimpleDataGridOrderBy, column: string): boolean {
  return orderBy.quoted ? column === orderBy.column : column.toLocaleLowerCase() === orderBy.column.toLocaleLowerCase();
}

export function simpleDataGridOrderByColumn(orderBy: string | undefined): string | undefined {
  const keys = parseSimpleDataGridOrderBy(orderBy);
  return keys?.length === 1 ? keys[0]!.column : undefined;
}

export function simpleDataGridOrderByReferencesMissingColumn(orderBy: string | undefined, columns: readonly string[]): boolean {
  const parsed = parseSimpleDataGridOrderBy(orderBy);
  return parsed?.some((key) => !columns.some((column) => simpleDataGridColumnMatches(key, column))) ?? false;
}

export function simpleDataGridOrderByMatchesSort(orderBy: string | undefined, column: string | null | undefined, direction: DataGridSortDirection | null | undefined): boolean {
  if (!column || !direction) return false;
  const parsed = parseSimpleDataGridOrderBy(orderBy)?.[0];
  return !!parsed && parsed.direction === direction && simpleDataGridColumnMatches(parsed, column);
}

export function nextDataGridSortState(current: DataGridSortState, column: string, columnIndex: number): DataGridSortState {
  if (current.column === column && current.columnIndex === columnIndex) {
    if (current.direction === "asc") {
      return { column, columnIndex, direction: "desc" };
    }
    return { column: null, columnIndex: null, direction: "asc" };
  }
  return { column, columnIndex, direction: "asc" };
}

type DataGridCellValue = string | number | bigint | boolean | null | undefined;
type DataGridRow = DataGridCellValue[];

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function sortDataGridRows<T extends DataGridRow>(rows: readonly T[], columnIndex: number, direction: DataGridSortDirection, columnType?: string): T[] {
  return sortDataGridRowIndexes(rows, columnIndex, direction, columnType).map((index) => rows[index]!);
}

export function sortDataGridRowIndexes(rows: readonly DataGridRow[], columnIndex: number, direction: DataGridSortDirection, columnType?: string, sourceOrder?: readonly number[]): number[] {
  return sortGridColumn({ values: rows.map((row) => row[columnIndex]), direction, columnType, sourceOrder });
}

export interface GridSortInput {
  values: DataGridCellValue[];
  direction: DataGridSortDirection;
  columnType?: string;
  sourceOrder?: readonly number[];
}

export function sortGridColumn({ values, direction, columnType, sourceOrder }: GridSortInput): number[] {
  const directionMultiplier = direction === "asc" ? 1 : -1;
  // The native comparison is exact for homogeneous numbers and bigints.
  // Avoid allocating decimal strings and BigInt keys for these common grids.
  const native = values.every((value) => value == null || typeof value === "number") || values.every((value) => value == null || typeof value === "bigint");
  const numeric = !native && (!columnType || isNumericColumnType(columnType));
  const numbers = numeric ? values.map(parseNumericSortValue) : undefined;
  const dates = native ? undefined : values.map((value, index) => (typeof value === "string" && !numbers?.[index] ? dateSortValue(value) : null));
  const tie = (a: number, b: number) => (sourceOrder ? sourceOrder[a] - sourceOrder[b] : a - b);
  return values
    .map((_, index) => index)
    .sort((a, b) => {
      const left = values[a];
      const right = values[b];
      const empty = compareEmptyValues(left, right);
      if (empty !== null) return empty || tie(a, b);
      const l = numbers?.[a];
      const r = numbers?.[b];
      const compared = l && r ? compareParsedNumbers(l, r) : compareFallbackValues(left, right, dates?.[a] ?? null, dates?.[b] ?? null);
      return compared === 0 ? tie(a, b) : compared * directionMultiplier;
    });
}

export function compareDataGridValues(left: DataGridCellValue, right: DataGridCellValue, columnType?: string): number {
  const leftEmpty = left == null;
  const rightEmpty = right == null;
  if (leftEmpty || rightEmpty) {
    if (leftEmpty && rightEmpty) return 0;
    return leftEmpty ? 1 : -1;
  }

  if (typeof left === "number" && typeof right === "number") return compareNumbers(left, right);
  if (typeof left === "bigint" && typeof right === "bigint") return compareBigInts(left, right);
  if (!columnType || isNumericColumnType(columnType)) {
    const l = parseNumericSortValue(left);
    const r = parseNumericSortValue(right);
    if (l && r) return compareParsedNumbers(l, r);
  }
  return compareFallbackValues(left, right, typeof left === "string" ? dateSortValue(left) : null, typeof right === "string" ? dateSortValue(right) : null);
}

function compareFallbackValues(left: DataGridCellValue, right: DataGridCellValue, leftDate: DateSortValue | null, rightDate: DateSortValue | null): number {
  if (typeof left === "number" && typeof right === "number") return compareNumbers(left, right);
  if (typeof left === "bigint" && typeof right === "bigint") return compareBigInts(left, right);
  if (typeof left === "boolean" && typeof right === "boolean") return Number(left) - Number(right);
  // Comparing two dates by instant but a date and a label by their displayed
  // text creates cycles when the UTC offsets differ. Keep dates together.
  if (leftDate !== null) return rightDate === null ? -1 : compareDateSortValues(leftDate, rightDate);
  if (rightDate !== null) return 1;
  if (typeof left === "string" && typeof right === "string") {
    return collator.compare(left, right);
  }

  return collator.compare(String(left), String(right));
}

interface NumericSortValue {
  sign: -1 | 0 | 1;
  magnitude: bigint;
  digits: string;
}

function compareParsedNumbers(leftNumber: NumericSortValue, rightNumber: NumericSortValue): number {
  if (leftNumber.sign !== rightNumber.sign) return leftNumber.sign - rightNumber.sign;
  if (leftNumber.sign === 0) return 0;

  let compared = compareBigInts(leftNumber.magnitude, rightNumber.magnitude);
  if (compared === 0) {
    // Only ASCII digits remain. Compare with implicit trailing zeroes without
    // allocating padded strings in the sort comparator.
    const a = leftNumber.digits;
    const b = rightNumber.digits;
    const width = Math.max(a.length, b.length);
    for (let i = 0; i < width && compared === 0; i++) {
      compared = (i < a.length ? a.charCodeAt(i) : 48) - (i < b.length ? b.charCodeAt(i) : 48);
    }
  }
  return leftNumber.sign === 1 ? compared : -compared;
}

function parseNumericSortValue(value: DataGridCellValue): NumericSortValue | null {
  if (typeof value === "bigint") {
    if (value === 0n) return { sign: 0, magnitude: 0n, digits: "0" };
    const sign = value < 0n ? -1 : 1;
    const unsigned = (sign === -1 ? -value : value).toString();
    return { sign, magnitude: BigInt(unsigned.length), digits: unsigned };
  }
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  const negative = text.startsWith("-");
  const unsigned = negative || text.startsWith("+") ? text.slice(1) : text;
  const match = unsigned.match(/^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/);
  if (!match) return null;

  const integerDigits = match[1] ?? "";
  const fractionDigits = match[2] ?? "";
  const allDigits = `${integerDigits}${fractionDigits}`;
  if (!allDigits) return null;
  let leadingZeroCount = 0;
  while (allDigits.charCodeAt(leadingZeroCount) === 48) leadingZeroCount++;
  const digits = allDigits.slice(leadingZeroCount);
  if (!digits) return { sign: 0, magnitude: 0n, digits: "0" };

  let magnitude = BigInt(integerDigits.length - leadingZeroCount);
  if (match[3]) magnitude += BigInt(match[3]);
  return { sign: negative ? -1 : 1, magnitude, digits };
}

function compareBigInts(left: bigint, right: bigint): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareEmptyValues(left: DataGridCellValue, right: DataGridCellValue): number | null {
  const leftEmpty = left == null;
  const rightEmpty = right == null;
  if (!leftEmpty && !rightEmpty) return null;
  if (leftEmpty && rightEmpty) return 0;
  return leftEmpty ? 1 : -1;
}

function compareNumbers(left: number, right: number): number {
  if (Number.isNaN(left) || Number.isNaN(right)) {
    if (Number.isNaN(left) && Number.isNaN(right)) return 0;
    return Number.isNaN(left) ? 1 : -1;
  }
  return left - right;
}

/** An instant in milliseconds, with the digits below a second kept as text: nanoseconds do not fit in a double. */
interface DateSortValue {
  milliseconds: number;
  fraction: string;
}

function compareDateSortValues(left: DateSortValue, right: DateSortValue): number {
  if (left.milliseconds !== right.milliseconds) return left.milliseconds < right.milliseconds ? -1 : 1;
  if (left.fraction === right.fraction) return 0;
  return left.fraction < right.fraction ? -1 : 1;
}

// The whole text must be a date: `2024-12-25-0002` or `2024-12-25 backup` is
// ordinary text, and reading only its start would make all of a day's values equal.
const DATE_SORT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?: ?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?))?)?( BC)?$/;

function dateSortValue(value: string): DateSortValue | null {
  const trimmed = value.trim();
  // PostgreSQL and KingbaseES render timestamps as `YYYY-MM-DD HH:MM:SS.ffffff`
  // (space separator, microsecond precision, optional numeric UTC offset) plus
  // the special values infinity/-infinity. Date.parse rejects several of those
  // shapes depending on the engine, silently degrading time columns to
  // lexicographic order (issue #7281), so parse them deterministically.
  if (trimmed === "infinity") return { milliseconds: Infinity, fraction: "" };
  if (trimmed === "-infinity") return { milliseconds: -Infinity, fraction: "" };
  const match = DATE_SORT_PATTERN.exec(trimmed);
  if (!match) return null;
  const [, year, month, day, hour = "0", minute = "0", second = "0", fraction = "", zone, bc] = match;
  // Date.UTC reads the years 0 to 99 as 1900 to 1999, so the year is set on its own.
  const date = new Date(0);
  date.setUTCFullYear(bc ? 1 - Number(year) : Number(year), Number(month) - 1, Number(day));
  let milliseconds = date.setUTCHours(Number(hour), Number(minute), Number(second));
  if (zone && zone !== "Z") {
    const [, sign, hours, minutes = "0", seconds = "0"] = /^([+-])(\d{2}):?(\d{2})?:?(\d{2})?$/.exec(zone)!;
    const offsetSeconds = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
    milliseconds -= (sign === "-" ? -1 : 1) * offsetSeconds * 1000;
  }
  return Number.isFinite(milliseconds) ? { milliseconds, fraction: fraction.replace(/0+$/, "") } : null;
}
