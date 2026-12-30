import { isNumericColumnType } from "@/lib/dataGrid/dataGridColumnType";
import { uuid } from "@/lib/common/utils";
import { filterModeIsSupportedForDatabase, filterModeNeedsValue, formatFilterRawValue, isBooleanType, isNumericType, unwrapOuterParentheses } from "@/lib/dataGrid/dataGridColumnFilter";
import type { DataGridStructuredFilterRule } from "@/composables/useDataGridFilterBuilder";
import type { DataGridContextFilterMode } from "@/lib/dataGrid/dataGridSql";
import type { DatabaseType } from "@/types/database";

export interface ParseDataGridWhereConditionOptions {
  createId?: () => string;
  /** Dialect of the grid being filtered, used for type and pattern decisions. */
  databaseType?: DatabaseType;
  /** Declared types for `columns`, same order (drivers report them as
   * `ResultSet.column_types`). LIKE templates require a text-family column,
   * a known MySQL integer column, or a PostgreSQL grid-generated text cast. */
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

const COMPARISON_PREDICATE = /^(=|!=|<>|>=|<=|>|<)\s*(.+)$/is;
const COMPARISON_MODES: Record<string, DataGridContextFilterMode> = {
  "=": "equals",
  "!=": "not-equals",
  "<>": "not-equals",
  ">": "greater-than",
  ">=": "greater-than-or-equal",
  "<": "less-than",
  "<=": "less-than-or-equal",
};

function splitTopLevelConjunctions(where: string, allowBetween = false, allowMixed = false): Array<{ joiner: "AND" | "OR"; text: string }> {
  const fragments: Array<{ joiner: "AND" | "OR"; text: string }> = [];
  let current = "";
  let joiner: "AND" | "OR" | null = null;
  let quote: string | null = null;
  let depth = 0;
  let waitingForRangeAnd = false;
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
    const keyword = depth === 0 && !afterIdentifier && /^(BETWEEN|AND|OR)(?![\p{L}\p{N}_$])/iu.exec(where.slice(index))?.[1]?.toUpperCase();
    if (allowBetween && (keyword === "BETWEEN" || (waitingForRangeAnd && keyword === "AND"))) {
      waitingForRangeAnd = keyword === "BETWEEN";
      current += where.slice(index, index + keyword.length);
      index += keyword.length - 1;
      continue;
    }
    const conjunction = keyword === "AND" || keyword === "OR";
    if (conjunction) {
      const nextJoiner = keyword;
      if (waitingForRangeAnd || !current.trim() || (!allowMixed && joiner && joiner !== nextJoiner)) return [];
      fragments.push({ joiner: joiner ?? "AND", text: current.trim() });
      current = "";
      joiner = nextJoiner;
      index += nextJoiner.length - 1;
      continue;
    }
    current += ch;
  }
  if (quote || depth !== 0 || waitingForRangeAnd) return [];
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

// 本地表达式与 SQLite 普通字符串都只用成对单引号表示引号，反斜杠保留原值。
const PLAIN_STRING_LITERAL = /^'(?:[^'\r\n]|'')*'$/;

/** The structured filter adds its own edge wildcards and escapes the body. */
function parseLikeLiteral(value: string, tildeEscape: boolean, dialect: "postgres" | "sqlite" | undefined): { mode: DataGridContextFilterMode; pattern: string } | null {
  // PostgreSQL's grid builder uses E strings for backslashes and SUB. Decode
  // only those spellings and doubled quotes, keeping other escapes manual.
  const escapeString = dialect === "postgres" && /^E'(?:[^'\\\r\n]|''|\\(?:\\|x1a))*'$/i.test(value);
  const standardString = dialect === "sqlite" ? PLAIN_STRING_LITERAL.test(value) : isSingleQuotedLiteral(value);
  if (!escapeString && !standardString) return null;
  let literal = value.slice(escapeString ? 2 : 1, -1);
  if (escapeString) literal = literal.replace(/\\(\\|x1a)/gi, (_, escape: string) => (escape === "\\" ? "\\" : "\x1a"));
  // With the explicit grid escape, %% is the contains template for empty text.
  if (dialect && literal === "%%") return { mode: "like", pattern: "''" };
  const match = tildeEscape ? /^(%?)((?:[^%'_~]|''|~[%_~])+)(%?)$/.exec(literal) : /^(%?)((?:[^%'_]|'')+)(%?)$/.exec(literal);
  if (!match) return null;
  const [, leadingWildcard, body, trailingWildcard] = match;
  if (!leadingWildcard && !trailingWildcard) return null;

  const pattern = (tildeEscape ? body!.replace(/~([%_~])/g, "$1") : body!).replaceAll("''", "'");
  // Rule values are trimmed and unquoted before the backend restores the wildcards.
  if (!dialect && (pattern.trim() !== pattern || (pattern.startsWith('"') && pattern.endsWith('"')))) return null;

  const mode = leadingWildcard && trailingWildcard ? "like" : leadingWildcard ? "ends-with" : "begins-with";
  return { mode, pattern: formatFilterRawValue(pattern) };
}

// Mirrors the text-column check in the SQL builder's column_like_filter_ref.
// A cast on an already-textual column would be dropped on the next edit.
function postgresGridUsesTextCast(columnType: string | undefined): boolean {
  const type = columnType?.trim().toLowerCase() ?? "";
  const base = type.split(/[(: ]/, 1)[0] ?? "";
  return !POSTGRES_GRID_TEXT_TYPES.has(base) && !type.startsWith("national character varying");
}

const POSTGRES_GRID_TEXT_TYPES = new Set(["char", "character", "varchar", "varchar2", "nvarchar", "nvarchar2", "nchar", "string", "text", "tinytext", "mediumtext", "longtext", "ntext", "clob", "nclob", "enum", "set"]);

function isMysqlIntegerType(columnType: string | undefined): boolean {
  return /^(?:tinyint|smallint|mediumint|int(?:eger)?|bigint)\b/i.test(columnType?.trim() ?? "");
}

/** MySQL accepts integer operands in LIKE and compares their string forms. */
function parseMysqlLikePattern(value: string, columnType: string | undefined): string | null {
  const quoted = isSingleQuotedLiteral(value);
  if (quoted) {
    const pattern = value.slice(1, -1).replaceAll("''", "'");
    return pattern.trim() && (isTextLikeColumnType(columnType) || isMysqlIntegerType(columnType)) ? pattern : null;
  }
  if (isMysqlIntegerType(columnType) && /^(?:0|-?[1-9]\d{0,18})$/.test(value) && Number.isSafeInteger(Number(value))) return value;
  return null;
}

/** The structured modes whose SQL template negates the matching LIKE shape. */
const NEGATED_LIKE_MODES: Record<string, DataGridContextFilterMode> = {
  like: "not-like",
  "begins-with": "not-begins-with",
  "ends-with": "not-ends-with",
};

const NUMERIC_COMPARISON_LITERAL = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Only standalone string and numeric literals can become comparison values. */
function isLosslessComparisonValue(value: string): boolean {
  return isSingleQuotedLiteral(value) || NUMERIC_COMPARISON_LITERAL.test(value);
}

function unwrapClickhouseScalarType(dataType: string): string {
  let current = dataType.trim();
  while (current.endsWith(")")) {
    const open = current.indexOf("(");
    if (open <= 0) break;
    const wrapper = current.slice(0, open).trim().toLowerCase();
    const inner = current.slice(open + 1, -1).trim();
    if (wrapper === "nullable" || wrapper === "lowcardinality") {
      current = inner;
    } else if (wrapper === "simpleaggregatefunction") {
      const comma = inner.indexOf(",");
      if (comma < 0) break;
      current = inner.slice(comma + 1).trim();
    } else {
      break;
    }
  }
  return current.toLowerCase();
}

function clickhouseFloatCastFunction(databaseType: DatabaseType | undefined, columnType: string | undefined): "tofloat32" | "tobfloat16" | null {
  if (databaseType !== "clickhouse" || !columnType) return null;
  const scalar = unwrapClickhouseScalarType(columnType);
  if (scalar === "float32") return "tofloat32";
  if (scalar === "bfloat16") return "tobfloat16";
  return null;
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

/** Accepts ClickHouse's builder-generated `toFloat32(n)` / `toBFloat16(n)` wrappers on matching columns. */
function normalizeRebuildableLiteral(value: string, column: string, columns: readonly string[], options: ParseDataGridWhereConditionOptions): string | null {
  const castFn = clickhouseFloatCastFunction(options.databaseType, options.columnTypes?.[columns.indexOf(column)]);
  if (castFn) {
    const castMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*\(\s*([^()]+?)\s*\)$/.exec(value);
    if (castMatch && castMatch[1]!.toLowerCase() === castFn && NUMERIC_COMPARISON_LITERAL.test(castMatch[2]!)) {
      return castMatch[2]!;
    }
  }
  return canRebuildLiteral(value, column, columns, options) ? value : null;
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
  const postgresFamily = filterModeIsSupportedForDatabase("ilike", options.databaseType);
  const columnType = options.columnTypes?.[columns.indexOf(column)];
  const textCast = postgresFamily && /^::text\s+/i.test(predicate);
  const likePredicate = textCast ? predicate.replace(/^::text\s+/i, "") : predicate;

  const likeMatch = /^(NOT\s+)?(I?LIKE)\s+(.+)$/is.exec(likePredicate);
  if (likeMatch) {
    const caseInsensitive = likeMatch[2]!.toUpperCase() === "ILIKE";
    if (caseInsensitive && !postgresFamily) return null;
    const operand = likeMatch[3]!.trim();
    const mysql = options.databaseType === "mysql";
    const sqlite = options.databaseType === "sqlite";
    const escape = mysql || postgresFamily || sqlite ? /^(.+)\s+ESCAPE\s+'~'$/is.exec(operand) : null;
    const literal = escape ? escape[1]!.trimEnd() : operand;
    const negative = Boolean(likeMatch[1]);
    const escapedDialect = escape ? (postgresFamily ? "postgres" : sqlite ? "sqlite" : undefined) : undefined;
    let supportsTemplate = columnUsesTextFamily(column, columns, options.columnTypes) || (mysql && isMysqlIntegerType(columnType));
    if (textCast) {
      supportsTemplate = postgresGridUsesTextCast(columnType);
    } else if (escapedDialect === "postgres" && columnType && postgresGridUsesTextCast(columnType)) {
      supportsTemplate = false;
    }
    const like = supportsTemplate && (mysql || escape || !literal.slice(1, -1).includes("'")) ? parseLikeLiteral(literal, Boolean(escape), escapedDialect) : null;
    if (like) {
      // Negation keeps the pattern's shape, e.g. NOT LIKE 'abc%' only excludes prefixes.
      if (caseInsensitive && like.mode !== "like") return null;
      const mode = caseInsensitive ? (negative ? "not-ilike" : "ilike") : negative ? NEGATED_LIKE_MODES[like.mode] : like.mode;
      return mode ? { column, mode, value: like.pattern, conjunction: "AND" } : null;
    }
    // Exact-pattern rules emit no ESCAPE clause. The canonical clause can
    // be omitted when the quoted pattern contains no tilde to interpret.
    if (caseInsensitive || !mysql || (escape && (!isSingleQuotedLiteral(literal) || literal.includes("~")))) return null;
    const pattern = parseMysqlLikePattern(literal, columnType);
    return pattern === null ? null : { column, mode: negative ? "not-like-pattern" : "like-pattern", value: pattern, conjunction: "AND" };
  }

  const nullMatch = /^IS(\s+NOT)?\s+NULL$/i.exec(predicate);
  if (nullMatch) return { column, mode: nullMatch[1] ? "is-not-null" : "is-null", value: "", conjunction: "AND" };

  const inMatch = /^(NOT\s+)?IN\s*\((.*)\)$/is.exec(predicate);
  if (inMatch) {
    const rawValue = inMatch[2]!.trim();
    const items = splitInListItems(rawValue);
    if (!items?.length) return null;
    const normalizedItems = items.map((item) => normalizeRebuildableLiteral(item, column, columns, options));
    if (normalizedItems.some((item) => item === null)) return null;
    // The compact editor uses a single-line input. Normalize separators only.
    return { column, mode: inMatch[1] ? "not-in" : "in", value: normalizedItems.join(", "), conjunction: "AND" };
  }

  if (options.databaseType === "mysql") {
    // The first bound is a literal, so AND inside a quoted value is not a delimiter.
    const range = /^(NOT\s+)?BETWEEN\s+('(?:[^'\\\r\n]|'')*'|\S+)\s+AND\s+(.+)$/is.exec(predicate);
    if (range) {
      const [, not, value, endValue] = range;
      if (!canRebuildLiteral(value!, column, columns, options) || !canRebuildLiteral(endValue!, column, columns, options)) return null;
      return { column, mode: not ? "not-between" : "between", value: value!, endValue: endValue!, conjunction: "AND" };
    }
  }

  // Only literals survive rebuilding. Keep expressions and column comparisons in WHERE.
  const comparison = COMPARISON_PREDICATE.exec(predicate);
  if (!comparison) return null;
  const mode = COMPARISON_MODES[comparison[1]!];
  const value = comparison[2]!.trim();
  const normalizedValue = mode ? normalizeRebuildableLiteral(value, column, columns, options) : null;
  if (!mode || normalizedValue === null) return null;
  return { column, mode, value: normalizedValue, conjunction: "AND" };
}

type FilterFragment = ReturnType<typeof splitTopLevelConjunctions>[number];

/** Recognize MySQL's compound SQL for a single blank or membership rule. */
function parseMysqlCompoundRule(fragments: FilterFragment[], columns: readonly string[], options: ParseDataGridWhereConditionOptions): ParsedFragment | null {
  if (options.databaseType !== "mysql" || fragments.length !== 2) return null;
  const first = parseFragment(unwrapFilterExpression(fragments[0]!.text), columns, options);
  const second = parseFragment(unwrapFilterExpression(fragments[1]!.text), columns, options);
  if (!first || !second || first.column !== second.column) return null;
  const joiner = fragments[1]!.joiner;
  const blank = joiner === "OR" && first.mode === "is-null";
  const nonblank = joiner === "AND" && first.mode === "is-not-null";
  if (blank && second.mode === "in") return { ...second, value: `NULL, ${second.value}` };
  if (nonblank && second.mode === "not-in") return second;
  if (second.value === "''" && isTextLikeColumnType(options.columnTypes?.[columns.indexOf(first.column)])) {
    if (blank && second.mode === "equals") return { ...first, mode: "is-blank" };
    if (nonblank && second.mode === "not-equals") return { ...first, mode: "is-not-blank" };
  }
  return null;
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

  const mysql = options.databaseType === "mysql";
  const fragments = splitTopLevelConjunctions(unwrapFilterExpression(trimmed), mysql);
  if (!fragments.length) return null;

  const compound = parseMysqlCompoundRule(fragments, columns, options);
  if (compound) return [{ id: createId(), columnName: compound.column, mode: compound.mode, rawValue: compound.value, rawEndValue: "", conjunction: "AND" }];

  const rules: DataGridStructuredFilterRule[] = [];
  for (let index = 0; index < fragments.length; index += 1) {
    const { joiner, text: fragment } = fragments[index]!;
    const unwrapped = unwrapFilterExpression(fragment);
    const parsed = parseFragment(unwrapped, columns, options) ?? (mysql && unwrapped !== fragment ? parseMysqlCompoundRule(splitTopLevelConjunctions(unwrapped, true), columns, options) : null);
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
  return rules.every((rule) => rule.columnName && (!filterModeNeedsValue(rule.mode) || rule.rawValue.trim())) ? rules : null;
}

export type ResultExpression = { groups: ResultExpression[][] } | { columnIndex: number; mode: DataGridContextFilterMode; literal: string };

// 本地表达式用 OR 分组，组内 AND 优先。表数据的 WHERE 导入仍只接受同一种连接词。
export function parseResultExpression(input: string, columns: readonly string[], types: readonly (string | undefined)[]): ResultExpression | null {
  const text = input
    .trim()
    .replace(/^WHERE(?=\s|\()/i, "")
    .trim();
  if (!text || text.length > 4096) return null;

  function parse(source: string, depth: number): ResultExpression | null {
    if (depth > 32) return null;
    const inner = unwrapOuterParentheses(source);
    if (inner !== source) return parse(inner, depth + 1);
    const parts = splitTopLevelConjunctions(source, false, true);
    if (!parts.length) return null;
    if (parts.length > 1) {
      const groups: ResultExpression[][] = [[]];
      for (const part of parts) {
        const child = parse(part.text, depth + 1);
        if (!child) return null;
        if (part.joiner === "OR") groups.push([]);
        groups[groups.length - 1]!.push(child);
      }
      return { groups };
    }

    const match = COLUMN_PREDICATE.exec(source);
    if (!match) return null;
    const column = sameColumn(match[1]!, columns);
    if (!column || columns.indexOf(column) !== columns.lastIndexOf(column)) return null;
    const columnIndex = columns.indexOf(column);
    const predicate = match[2]!.trim();
    const like = /^(NOT\s+)?LIKE\s+(.+)$/is.exec(predicate);
    if (like && PLAIN_STRING_LITERAL.test(like[2]!)) return { columnIndex, mode: like[1] ? "not-like" : "like", literal: like[2]! };
    const comparison = COMPARISON_PREDICATE.exec(predicate);
    if (comparison && PLAIN_STRING_LITERAL.test(comparison[2]!)) {
      const literal = comparison[2]!;
      if (isNumericColumnType(types[columnIndex]) && !NUMERIC_COMPARISON_LITERAL.test(literal.slice(1, -1))) return null;
      return { columnIndex, mode: COMPARISON_MODES[comparison[1]!]!, literal };
    }
    const bool = /^(=|!=|<>)\s*(true|false)$/i.exec(predicate);
    if (bool && !isNumericColumnType(types[columnIndex])) return { columnIndex, mode: COMPARISON_MODES[bool[1]!]!, literal: bool[2]!.toLowerCase() };
    const parsed = parseFragment(source, columns, {});
    if (!parsed || !["equals", "not-equals", "greater-than", "less-than", "greater-than-or-equal", "less-than-or-equal", "is-null", "is-not-null"].includes(parsed.mode)) return null;
    return { columnIndex, mode: parsed.mode, literal: parsed.value };
  }

  return parse(text, 0);
}
