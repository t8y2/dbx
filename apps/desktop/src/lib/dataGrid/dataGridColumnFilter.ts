import type { ColumnInfo, DatabaseType } from "@/types/database";
import type { DataGridColumnInfo, DataGridContextFilterMode, GridCellValue } from "@/lib/dataGrid/dataGridSql";
import { buildDataGridColumnValueFilterCondition, buildDataGridColumnValuesFilterCondition } from "@/lib/dataGrid/dataGridSql";
import { normalizeWhereInput } from "@/lib/table/tableSelectSql";

interface ColumnFilterOptions {
  databaseType?: DatabaseType;
  identifierQuote?: string;
  compatibilityMode?: string;
  columnName: string;
  columnInfo?: Pick<ColumnInfo, "data_type">;
}

export function buildColumnValueFilterCondition(options: ColumnFilterOptions & { rawValue: string }): Promise<string | undefined> {
  return buildDataGridColumnValueFilterCondition({
    databaseType: options.databaseType,
    identifierQuote: options.identifierQuote,
    compatibilityMode: options.compatibilityMode,
    columnName: options.columnName,
    columnInfo: options.columnInfo
      ? {
          name: options.columnName,
          data_type: options.columnInfo.data_type,
          is_nullable: true,
        }
      : undefined,
    rawValue: options.rawValue,
  });
}

export function buildColumnValuesFilterCondition(options: ColumnFilterOptions & { values: GridCellValue[] }): Promise<string | undefined> {
  return buildDataGridColumnValuesFilterCondition({
    databaseType: options.databaseType,
    identifierQuote: options.identifierQuote,
    compatibilityMode: options.compatibilityMode,
    columnName: options.columnName,
    columnInfo: options.columnInfo
      ? {
          name: options.columnName,
          data_type: options.columnInfo.data_type,
          is_nullable: true,
        }
      : undefined,
    values: options.values,
  });
}

export function appendColumnValueFilterCondition(whereInput: string | undefined, condition: string | undefined): string {
  if (!condition) return normalizeWhereInput(whereInput);
  const existing = normalizeWhereInput(whereInput);
  return existing ? `(${existing}) AND (${condition})` : condition;
}

export function removeColumnValueFilterCondition(whereInput: string | undefined, condition: string | undefined): string {
  const existing = normalizeWhereInput(whereInput);
  const target = normalizeWhereInput(condition);
  if (!existing || !target) return existing;
  // appendColumnValueFilterCondition creates a left-deep chain of
  // (existing) AND (condition). Peel off only these wrappers, from the
  // right. Removing all matches also removes an identical manual rule.
  const suffix: string[] = [];
  let rest = existing;
  while (rest !== target) {
    const end = groupEnd(rest, true);
    if (end < 0 || rest.slice(end, end + 5).toUpperCase() !== " AND ") return existing;
    const right = rest.slice(end + 5);
    if (groupEnd(right, true) !== right.length) return existing;
    const condition = right.slice(1, -1).trim();
    rest = rest.slice(1, end - 1).trim();
    if (!rest || !condition) return existing;
    if (condition === target) return suffix.reverse().reduce(appendColumnValueFilterCondition, rest);
    suffix.push(condition);
  }
  return suffix.reverse().reduce(appendColumnValueFilterCondition, "");
}

export function replaceColumnValueFilterCondition(whereInput: string | undefined, previousCondition: string | undefined, nextCondition: string | undefined): string {
  return appendColumnValueFilterCondition(removeColumnValueFilterCondition(whereInput, previousCondition), nextCondition);
}

export function unwrapOuterParentheses(expression: string): string {
  return expression.endsWith(")") && groupEnd(expression, false) === expression.length ? expression.slice(1, -1).trim() : expression;
}

// Return the exclusive end of the first complete parenthesized group.
// For removal, leave unfamiliar SQL syntax to the manual editor.
function groupEnd(expression: string, strict: boolean): number {
  if (!expression.startsWith("(")) return -1;
  let depth = 0;
  let quote: "'" | '"' | "`" | null = null;
  let bracketQuoted = false;
  for (let index = 0; index < expression.length; index += 1) {
    const char = expression[index];
    if (bracketQuoted) {
      if (char === "]") {
        if (expression[index + 1] === "]") index += 1;
        else bracketQuoted = false;
      }
      continue;
    }
    if (quote) {
      if (char === quote) {
        if (expression[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === "[") {
      bracketQuoted = true;
      continue;
    }
    if (strict && ((char === "-" && expression[index + 1] === "-") || (char === "/" && expression[index + 1] === "*") || (char === "$" && /^\$(?:[a-z_]\w*)?\$/i.test(expression.slice(index))))) return -1;
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    if (depth === 0) return index + 1;
  }
  return -1;
}

export function combineWhereInputs(manualWhereInput?: string, structuredWhereInput?: string): string | undefined {
  const manual = normalizeWhereInput(manualWhereInput);
  const structured = normalizeWhereInput(structuredWhereInput);
  if (manual && structured) return `(${manual}) AND (${structured})`;
  return manual || structured || undefined;
}

export function filterModeNeedsValue(mode: DataGridContextFilterMode): boolean {
  return mode !== "is-null" && mode !== "is-not-null" && mode !== "is-blank" && mode !== "is-not-blank";
}

export function filterModeUsesList(mode: DataGridContextFilterMode): boolean {
  return mode === "in" || mode === "not-in";
}

export function filterModeUsesRange(mode: DataGridContextFilterMode): boolean {
  return mode === "between" || mode === "not-between";
}

export function filterModeUsesLikePattern(mode: DataGridContextFilterMode): boolean {
  return mode === "like-pattern" || mode === "not-like-pattern";
}

// Mirrors `is_postgres_like_pattern_database` in the Rust SQL builder.
const ILIKE_DATABASE_TYPES: ReadonlySet<DatabaseType> = new Set<DatabaseType>(["postgres", "redshift", "gaussdb", "kwdb", "kingbase", "highgo", "uxdb", "vastbase", "gbase8c", "opengauss"]);

export function filterModeIsSupportedForDatabase(mode: DataGridContextFilterMode, databaseType?: DatabaseType): boolean {
  if (databaseType === "victoriametrics") return false;
  if (filterModeUsesLikePattern(mode)) return databaseType === "mysql";
  if (mode === "ilike" || mode === "not-ilike") return !!databaseType && ILIKE_DATABASE_TYPES.has(databaseType);
  if (!filterModeUsesList(mode) && !filterModeUsesRange(mode)) return true;
  // These targets do not support all four new SQL predicates reliably.
  return databaseType !== "cassandra" && databaseType !== "influxdb" && databaseType !== "jdbc";
}

export function filterModeHasCompleteValue(mode: DataGridContextFilterMode, rawValue: string, rawEndValue = ""): boolean {
  if (!filterModeNeedsValue(mode)) return true;
  if (filterModeUsesList(mode)) return parseFilterValues(rawValue).length > 0;
  if (filterModeUsesRange(mode)) return rawValue.trim().length > 0 && rawEndValue.trim().length > 0;
  return rawValue.trim().length > 0;
}

export function parseFilterValue(rawValue: string, columnInfo?: Pick<DataGridColumnInfo, "data_type">, databaseType?: DatabaseType): GridCellValue {
  const unquoted = unwrapMatchingQuotes(rawValue.trim());
  const dataType = (columnInfo?.data_type ?? "").toLowerCase();

  if (isBooleanType(dataType, databaseType) && unquoted.toLowerCase() === "true") return true;
  if (isBooleanType(dataType, databaseType) && unquoted.toLowerCase() === "false") return false;

  if (isNumericType(dataType) && isNumericLiteral(unquoted)) {
    // Preserve the original decimal/integer spelling so the backend can emit it exactly.
    return unquoted;
  }

  if (!dataType && isNumericLiteral(unquoted)) {
    // Leading zeros are part of the user's text value, not numeric noise:
    // Number("0000000") is 0, which turned a text-column filter into an
    // integer comparison when the column type was not available (#13059).
    if (/^[+-]?0\d/.test(unquoted)) {
      return unquoted;
    }
    const numeric = Number(unquoted);
    if (Number.isFinite(numeric)) {
      // Keep large integers as strings to avoid JS precision loss (> Number.MAX_SAFE_INTEGER).
      if (Number.isInteger(numeric) && Math.abs(numeric) > Number.MAX_SAFE_INTEGER) {
        return unquoted;
      }
      return numeric;
    }
  }

  return unquoted;
}

export function parseFilterValues(rawValue: string, columnInfo?: Pick<DataGridColumnInfo, "data_type">, databaseType?: DatabaseType): GridCellValue[] {
  return splitFilterValues(rawValue).map(({ value, quoted }) => {
    if (!quoted && value.toLowerCase() === "null") return null;
    return parseFilterValue(quoted ? formatFilterRawValue(value, true) : value, columnInfo, databaseType);
  });
}

export function formatFilterRawValue(value: GridCellValue, quoteStrings = false): string {
  if (typeof value === "string") {
    const wrappedInMatchingQuotes = value.length >= 2 && ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"')));
    if (!quoteStrings && value.trim() === value && !wrappedInMatchingQuotes) return value;
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (value === null) return "null";
  if (typeof value === "object") return `'${JSON.stringify(value).replaceAll("'", "''")}'`;
  return String(value);
}

export function formatFilterRawValues(values: readonly GridCellValue[]): string {
  return values.map((value) => formatFilterRawValue(value, true)).join(", ");
}

type ParsedFilterValue = {
  value: string;
  quoted: boolean;
};

function splitFilterValues(source: string): ParsedFilterValue[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];

    if (quote) {
      current += char;
      if (char === quote) {
        if (next === quote) {
          current += next;
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if ((char === "'" || char === '"') && current.trim().length === 0) {
      quote = char;
      current += char;
      continue;
    }

    if (char === "," || char === "\n" || char === "\r") {
      tokens.push(current);
      current = "";
      continue;
    }

    current += char;
  }
  tokens.push(current);

  return tokens.map(normalizeFilterValue).filter((value): value is ParsedFilterValue => !!value);
}

function normalizeFilterValue(token: string): ParsedFilterValue | null {
  const text = token.trim();
  if (!text) return null;

  const first = text[0];
  const last = text[text.length - 1];
  const quoted = text.length >= 2 && ((first === "'" && last === "'") || (first === '"' && last === '"'));
  if (!quoted) return { value: text, quoted: false };

  const quote = first as "'" | '"';
  const value = text.slice(1, -1).replaceAll(`${quote}${quote}`, quote);
  return { value, quoted: true };
}

function unwrapMatchingQuotes(text: string): string {
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      const quote = first as "'" | '"';
      return text.slice(1, -1).replaceAll(`${quote}${quote}`, quote);
    }
  }
  return text;
}

export function isNumericType(dataType: string): boolean {
  const tokens = dataType.toLowerCase().split(/[^a-z0-9]+/);
  return tokens.some((token) => /^(?:u?int|b?float)\d+$/.test(token) || ["int", "integer", "bigint", "smallint", "tinyint", "mediumint", "serial", "number", "numeric", "decimal", "float", "double", "real", "money"].includes(token));
}

export function isBooleanType(dataType: string, databaseType?: DatabaseType): boolean {
  return dataType.split(/[^a-z0-9]+/).some((part) => part === "bool" || part === "boolean" || (part === "bit" && databaseType !== "postgres"));
}

export function isNumericLiteral(text: string): boolean {
  if (!text || text.trim() !== text) return false;
  return Number.isFinite(Number(text)) && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text);
}
