import { uuid } from "@/lib/common/utils";
import { isBooleanType, isNumericType, unwrapOuterParentheses } from "@/lib/dataGrid/dataGridColumnFilter";
import type { DataGridStructuredFilterRule } from "@/composables/useDataGridFilterBuilder";
import type { DataGridContextFilterMode } from "@/lib/dataGrid/dataGridSql";
import type { DatabaseType } from "@/types/database";

export interface ParseDataGridWhereConditionOptions {
  createId?: () => string;
  /** Dialect of the grid being filtered, used for type and pattern decisions. */
  databaseType?: DatabaseType;
  /** Declared types for `columns`, same order (drivers report them as
   * `ResultSet.column_types`). LIKE needs a text-family column: on other or
   * unknown types the handwritten LIKE relies on dialect implicit casts and
   * the rebuilt wildcard template may not round-trip (#15448 review). */
  columnTypes?: readonly (string | undefined)[];
}

/** Text-family declared types whose LIKE behaves as plain string matching. */
function isTextLikeColumnType(type: string | undefined): boolean {
  if (!type) return false;
  const normalized = type.toLowerCase().trim();
  return /^(?:var)?char(?:2)?\b/.test(normalized) || /^n(?:var)?char(?:2)?\b/.test(normalized) || /\b(?:text|clob|string|citext|bpchar)\b/.test(normalized) || /^character\b/.test(normalized) || /^enum\b/.test(normalized);
}

function columnUsesTextFamily(column: string, columns: readonly string[], columnTypes?: ParseDataGridWhereConditionOptions["columnTypes"]): boolean {
  if (!columnTypes) return true;
  const index = columns.indexOf(column);
  return index !== -1 && isTextLikeColumnType(columnTypes[index]);
}

/**
 * Conservative WHERE → structured-rules importer for the filter builder
 * popover (#15320). Accepts only `column op value` chains joined by a single
 * kind of AND/OR with optional wrapping parentheses; arithmetic, function calls, mixed
 * conjunctions, and unknown columns return null so the builder keeps its
 * previous behavior instead of silently misreading hand-written SQL.
 */

type ParsedFragment = {
  column: string;
  mode: DataGridContextFilterMode;
  value: string;
  endValue?: string;
  conjunction: "AND" | "OR";
};

const COMPARISON_MODES: Record<string, DataGridContextFilterMode> = {
  "=": "equals",
  "!=": "not-equals",
  "<>": "not-equals",
  ">": "greater-than",
  ">=": "greater-than-or-equal",
  "<": "less-than",
  "<=": "less-than-or-equal",
};

function splitTopLevelConjunctions(where: string): Array<{ joiner: "AND" | "OR"; text: string }> {
  const fragments: Array<{ joiner: "AND" | "OR"; text: string }> = [];
  let current = "";
  let joiner: "AND" | "OR" | null = null;
  let quote: string | null = null;
  let depth = 0;
  for (let index = 0; index < where.length; index += 1) {
    const ch = where[index]!;
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (where[index + 1] === quote) {
          current += quote;
          index += 1;
        } else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      quote = ch === "[" ? "]" : ch;
      current += ch;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")" && --depth < 0) return [];
    const afterIdentifier = index > 0 && /[\p{L}\p{N}_$]/u.test(where[index - 1]!);
    const conjunction = depth === 0 && !afterIdentifier && /^(AND|OR)(?![\p{L}\p{N}_$])/iu.exec(where.slice(index));
    if (conjunction) {
      const nextJoiner = conjunction[1]!.toUpperCase() as "AND" | "OR";
      if (!current.trim() || (joiner && joiner !== nextJoiner)) return [];
      fragments.push({ joiner: joiner ?? "AND", text: current.trim() });
      current = "";
      joiner = nextJoiner;
      index += nextJoiner.length - 1;
      continue;
    }
    current += ch;
  }
  if (quote || depth !== 0) return [];
  fragments.push({ joiner: joiner ?? "AND", text: current.trim() });
  return fragments;
}

function unwrapFilterExpression(text: string): string {
  let expression = text;
  for (;;) {
    const inner = unwrapOuterParentheses(expression);
    if (inner === expression) return expression;
    expression = inner;
  }
}

function sameColumn(candidate: string, columns: readonly string[]): string | null {
  const trimmed = candidate.trim();
  // Quoted identifiers are case-sensitive in every dialect we quote for
  // (PG `"Name"`, MySQL `` `Name` ``, SQL Server `[Name]`): require an exact
  // column match and never fold to a differently-cased sibling (#15448 review).
  if (trimmed.length > 1 && ((trimmed.startsWith("`") && trimmed.endsWith("`")) || (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("[") && trimmed.endsWith("]")))) {
    const closingQuote = trimmed[trimmed.length - 1]!;
    const exact = trimmed.slice(1, -1).replaceAll(closingQuote.repeat(2), closingQuote);
    return columns.some((column) => column === exact) ? exact : null;
  }
  const normalized = trimmed.toLowerCase();
  const matches = columns.filter((column) => column.toLowerCase() === normalized);
  // An unquoted identifier folded case-insensitively is ambiguous when the
  // table carries both `Name` and `name` — importing could switch columns.
  return matches.length === 1 ? matches[0]! : null;
}

// Backslash escapes depend on the dialect and session settings. Accept only
// one standard SQL string token, with doubled single quotes as its sole escape.
function isSingleQuotedLiteral(value: string): boolean {
  return /^'(?:[^'\\\r\n]|'')*'$/.test(value);
}

/** The structured filter only reproduces patterns with edge `%` wildcards. */
function parseLikeLiteral(value: string): { mode: DataGridContextFilterMode; pattern: string } | null {
  if (!isSingleQuotedLiteral(value)) return null;
  const literal = value.slice(1, -1);
  const startsWithWildcard = literal.startsWith("%");
  const endsWithWildcard = literal.endsWith("%");
  if (!startsWithWildcard && !endsWithWildcard) return null;

  const pattern = literal.slice(startsWithWildcard ? 1 : 0, endsWithWildcard ? -1 : undefined);
  // Rule values are trimmed and unquoted before the backend restores the wildcards.
  if (!pattern || pattern.trim() !== pattern || /['_%]/.test(pattern) || (pattern.startsWith('"') && pattern.endsWith('"'))) return null;

  const mode = startsWithWildcard && endsWithWildcard ? "like" : startsWithWildcard ? "ends-with" : "begins-with";
  return { mode, pattern };
}

/** MySQL accepts integer operands in LIKE and compares their string forms. */
function parseMysqlLikePattern(value: string, columnType: string | undefined): string | null {
  const quoted = isSingleQuotedLiteral(value);
  const pattern = quoted ? value.slice(1, -1) : value;
  if (!pattern || pattern.trim() !== pattern || /['_%]/.test(pattern)) return null;
  if (quoted && isTextLikeColumnType(columnType)) return pattern;
  const integerColumn = /^(?:tinyint|smallint|mediumint|int(?:eger)?|bigint)\b/i.test(columnType?.trim() ?? "");
  if (integerColumn && /^(?:0|-?[1-9]\d{0,18})$/.test(pattern) && (quoted || Number.isSafeInteger(Number(pattern)))) return pattern;
  return null;
}

/** The structured modes whose SQL template negates the matching LIKE shape. */
const NEGATED_LIKE_MODES: Record<string, DataGridContextFilterMode> = {
  like: "not-like",
  "begins-with": "not-begins-with",
  "ends-with": "not-ends-with",
};

/** Only standalone string and numeric literals can become comparison values. */
function isLosslessComparisonValue(value: string): boolean {
  return isSingleQuotedLiteral(value) || /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value);
}

/** Splits an IN list on top-level commas (commas inside quotes stay put). */
function splitInListItems(raw: string): string[] | null {
  const items: string[] = [];
  let current = "";
  let inQuote = false;
  for (const ch of raw) {
    if (inQuote) {
      current += ch;
      if (ch === "'") inQuote = false;
      continue;
    }
    if (ch === "'") {
      inQuote = true;
      current += ch;
      continue;
    }
    if (ch === ",") {
      items.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (inQuote) return null;
  items.push(current.trim());
  return items.every(Boolean) ? items : null;
}

function canRebuildLiteral(value: string, column: string, columns: readonly string[], options: ParseDataGridWhereConditionOptions): boolean {
  if (!isLosslessComparisonValue(value)) return false;
  const type = options.columnTypes?.[columns.indexOf(column)]?.toLowerCase();
  if (!options.columnTypes) return true;
  if (!type) return false;
  if (!isSingleQuotedLiteral(value)) return isNumericType(type);
  // The builder emits numeric and boolean literals for typed columns, even
  // when the input was quoted. Preserve those explicit SQL casts as text.
  return !isNumericType(type) && !isBooleanType(type, options.databaseType);
}

// Separate the identifier before reading the operator. A quoted name can contain
// spaces, operator keywords, or the same quote escaped by doubling it.
const COLUMN_PREDICATE = /^(`(?:[^`]|``)+`|"(?:[^"]|"")+"|\[(?:[^\]]|\]\])+\]|[\p{L}_$][\p{L}\p{N}_$]*)([\s\S]+)$/u;

function parseFragment(fragment: string, columns: readonly string[], options: ParseDataGridWhereConditionOptions): ParsedFragment | null {
  const match = COLUMN_PREDICATE.exec(fragment);
  if (!match) return null;
  const identifier = match[1]!;
  // Without the session SQL mode, a MySQL double-quoted token may be a string.
  if (options.databaseType === "mysql" && (identifier.startsWith('"') || identifier.startsWith("["))) return null;
  const column = sameColumn(identifier, columns);
  if (!column) return null;
  const predicate = match[2]!.trimStart();

  const likeMatch = /^(NOT\s+)?LIKE\s+(.+)$/is.exec(predicate);
  if (likeMatch) {
    const literal = likeMatch[2]!.trim();
    const negative = Boolean(likeMatch[1]);
    const like = columnUsesTextFamily(column, columns, options.columnTypes) ? parseLikeLiteral(literal) : null;
    if (like) {
      // Negation keeps the pattern's shape, e.g. NOT LIKE 'abc%' only excludes prefixes.
      const mode = negative ? NEGATED_LIKE_MODES[like.mode] : like.mode;
      return mode ? { column, mode, value: like.pattern, conjunction: "AND" } : null;
    }
    if (options.databaseType !== "mysql") return null;
    const pattern = parseMysqlLikePattern(literal, options.columnTypes?.[columns.indexOf(column)]);
    return pattern === null ? null : { column, mode: negative ? "not-like-pattern" : "like-pattern", value: pattern, conjunction: "AND" };
  }

  const nullMatch = /^IS(\s+NOT)?\s+NULL$/i.exec(predicate);
  if (nullMatch) return { column, mode: nullMatch[1] ? "is-not-null" : "is-null", value: "", conjunction: "AND" };

  const inMatch = /^(NOT\s+)?IN\s*\((.*)\)$/is.exec(predicate);
  if (inMatch) {
    const rawValue = inMatch[2]!.trim();
    const items = splitInListItems(rawValue);
    if (!items?.length || !items.every((item) => canRebuildLiteral(item, column, columns, options))) return null;
    // The compact editor uses a single-line input. Normalize separators only.
    return { column, mode: inMatch[1] ? "not-in" : "in", value: items.join(", "), conjunction: "AND" };
  }

  // Only literals survive rebuilding. Keep expressions and column comparisons in WHERE.
  const comparison = /^(=|!=|<>|>=|<=|>|<)\s*(.+)$/is.exec(predicate);
  if (!comparison) return null;
  const mode = COMPARISON_MODES[comparison[1]!];
  const value = comparison[2]!.trim();
  if (!mode || !canRebuildLiteral(value, column, columns, options)) return null;
  return { column, mode, value, conjunction: "AND" };
}

/** 把「选中列名」映射到驱动上报的逐列声明类型（按结果列索引对齐），
 *  供 LIKE 文本族门控使用（#15448 复审）。 */
export function structuredImportColumnTypesFor(selectedColumns: readonly string[], resultColumns: readonly string[], resultColumnTypes: readonly (string | undefined)[] | undefined): Array<string | undefined> {
  return selectedColumns.map((name) => {
    const index = resultColumns.indexOf(name);
    return index === -1 ? undefined : resultColumnTypes?.[index];
  });
}

export function parseDataGridWhereCondition(where: string, columns: readonly string[], createIdOrOptions?: (() => string) | ParseDataGridWhereConditionOptions): DataGridStructuredFilterRule[] | null {
  const options: ParseDataGridWhereConditionOptions = typeof createIdOrOptions === "function" ? { createId: createIdOrOptions } : (createIdOrOptions ?? {});
  const createId = options.createId ?? uuid;
  const trimmed = where
    .trim()
    .replace(/^WHERE(?=\s|\()/i, "")
    .replace(/;+$/, "")
    .trim();
  if (!trimmed || !columns.length) return null;

  const fragments = splitTopLevelConjunctions(unwrapFilterExpression(trimmed));
  if (!fragments.length) return null;

  const rules: DataGridStructuredFilterRule[] = [];
  for (let index = 0; index < fragments.length; index += 1) {
    const { joiner, text: fragment } = fragments[index]!;
    const parsed = parseFragment(unwrapFilterExpression(fragment), columns, options);
    if (!parsed) return null;
    rules.push({
      id: createId(),
      columnName: parsed.column,
      mode: parsed.mode,
      rawValue: parsed.value,
      rawEndValue: parsed.endValue ?? "",
      conjunction: index === 0 ? "AND" : joiner,
    });
  }
  return rules.every((rule) => rule.columnName && (rule.mode === "is-null" || rule.mode === "is-not-null" || rule.rawValue.trim())) ? rules : null;
}
