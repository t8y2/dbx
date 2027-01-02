// Client-side SQL variable expansion.
//
// Lets users declare reusable values inside a SQL script with `@set name = value;`
// and reference them elsewhere as `${name}` or the legacy `@name` form. Expansion happens entirely on the client:
// declarations are stripped and every reference is replaced with the declared value
// verbatim (raw). Because the SQL sent to the server contains only plain literals,
// this works uniformly across PostgreSQL, MySQL, SQL Server and every other backend
// regardless of whether they have native variable support.
//
// This runs before the placeholder parameter system (`sqlParameters.ts`). A
// reference is only expanded when a matching `@set` declaration exists; any
// unresolved `${name}` or `@name` remains available to the parameter dialog.

import dayjs from "dayjs";
import type { DatabaseType } from "@/types/database";
import { collectSqlDatabaseLinkStarts } from "@/lib/sql/sqlDatabaseLinks";

const VARIABLE_NAME_START_RE = /[\p{L}_]/u;
const VARIABLE_NAME_CHAR_RE = /[\p{L}\p{N}_]/u;

export interface SqlVariableExpansion {
  sql: string;
  expanded: boolean;
}

export interface SqlVariableExpansionOptions {
  declarationSql?: string;
  databaseType?: DatabaseType;
  dollarReferencesEnabled?: boolean;
}

interface DeclarationSpan {
  name: string;
  value: string;
  start: number;
  end: number;
}

/**
 * Expand `@set name = value;` declarations within a SQL script.
 *
 * Returns the SQL with declarations removed and matching `${name}`/`@name`
 * references replaced by their declared values. `declarationSql` can provide
 * the document prefix for a separately executed statement.
 */
export function expandSqlVariables(sql: string, options: SqlVariableExpansionOptions = {}): SqlVariableExpansion {
  const declarationSql = options.declarationSql ?? sql;
  const declarations = collectDeclarations(declarationSql, options.databaseType);
  if (!declarations.length) return { sql, expanded: false };

  const now = Date.now();
  const values = new Map<string, string>();
  for (const declaration of declarations) {
    values.set(declaration.name.toLowerCase(), declarationValue(declaration.value, values, now));
  }

  // Only spans inside the execution target are removed. Declarations supplied
  // by the surrounding document are context and must not affect target offsets.
  const targetDeclarations = declarationSql === sql ? declarations : collectDeclarations(sql, options.databaseType);
  let result = sql;
  for (let i = targetDeclarations.length - 1; i >= 0; i -= 1) {
    const declaration = targetDeclarations[i];
    result = stripDeclaration(result, declaration.start, declaration.end);
  }

  const dollarReferencesEnabled = options.dollarReferencesEnabled ?? options.databaseType === "duckdb";
  result = replaceReferences(result, values, options.databaseType, dollarReferencesEnabled);
  return { sql: result, expanded: result !== sql };
}

export class InvalidInlineExpression extends Error {}

function integerOperand(token: string, values: Map<string, string>): bigint {
  const raw = values.get(token.toLowerCase()) ?? token;
  if (!/^[+-]?\d{1,65}$/.test(raw)) throw new InvalidInlineExpression();
  return BigInt(raw);
}

function declarationValue(value: string, values: Map<string, string>, now: number): string {
  if (value.startsWith("DateTime.Now.AddDays(")) {
    const date = /^DateTime\.Now\.AddDays\(\s*([+-]?\d{1,6})\s*\)\.ToString\('(yyyyMMdd|yyyy-MM-dd)'\)$/.exec(value);
    if (!date) throw new InvalidInlineExpression();
    const format = date[2] === "yyyyMMdd" ? "YYYYMMDD" : "YYYY-MM-DD";
    return `'${dayjs(now).add(Number(date[1]), "day").format(format)}'`;
  }

  // 只解释带比较和两个分支的整数条件式，普通 SQL 片段沿用原样替换。
  if (!value.startsWith("(") || !value.includes("?")) return value;
  const condition = /^\(\s*([+\-\p{L}\p{N}_]+)\s*(>=|<=|==|!=|>|<)\s*([+\-\p{L}\p{N}_]+)\s*\)\s*\?\s*([^:]+):(.+)$/u.exec(value);
  if (!condition) {
    // 仅将简单比较后的问号认作条件式，保留 JSON 运算符及类型转换。
    if (/^\(\s*[+\-\p{L}\p{N}_]*\s*(?:[<>!=]=?|<>)\s*[+\-\p{L}\p{N}_]*\s*\)\s*\?/u.test(value)) throw new InvalidInlineExpression();
    return value;
  }
  const [, left, operator, right, yes, no] = condition;
  const a = integerOperand(left, values);
  const b = integerOperand(right, values);
  const whenTrue = integerOperand(yes.trim(), values);
  const whenFalse = integerOperand(no.trim(), values);
  const matches = { ">": a > b, "<": a < b, ">=": a >= b, "<=": a <= b, "==": a === b, "!=": a !== b };
  return (matches[operator as keyof typeof matches] ? whenTrue : whenFalse).toString();
}

function collectDeclarations(sql: string, databaseType?: DatabaseType): DeclarationSpan[] {
  const declarations: DeclarationSpan[] = [];
  let i = 0;
  let dollarQuoteEnd = "";
  let statementStart = true;

  while (i < sql.length) {
    if (dollarQuoteEnd) {
      const end = sql.indexOf(dollarQuoteEnd, i);
      if (end === -1) break;
      i = end + dollarQuoteEnd.length;
      dollarQuoteEnd = "";
      continue;
    }

    const ch = sql[i];
    const next = sql[i + 1];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      statementStart = false;
      i = skipQuoted(sql, i, ch);
      continue;
    }
    if (ch === "[") {
      statementStart = false;
      i = skipBracketIdentifier(sql, i, databaseType);
      continue;
    }
    if (ch === "-" && next === "-") {
      i = skipLine(sql, i + 2);
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipBlockComment(sql, i + 2);
      continue;
    }
    if (ch === "$") {
      const marker = readDollarQuoteMarker(sql, i);
      if (marker) {
        statementStart = false;
        dollarQuoteEnd = marker;
        i += marker.length;
        continue;
      }
    }
    if (ch === "@" && statementStart && matchesWord(sql, i + 1, "set")) {
      const declaration = readDeclaration(sql, i, databaseType);
      if (declaration) {
        declarations.push(declaration);
        i = declaration.end;
        statementStart = true;
        continue;
      }
    }
    if (ch === ";") {
      statementStart = true;
      i += 1;
      continue;
    }
    statementStart = false;
    i += 1;
  }

  return declarations;
}

// Parse `@set name = value` starting at `start` (the `@`). Values that start on
// the line following `=` (i.e. `=` is immediately followed by a newline) are
// treated as multiline values and continue across lines until a terminating `;`,
// the next `@set` declaration, or EOF. Values starting on the same line as `=`
// terminate at newline or comments (honouring nested quotes, dollar quotes,
// comments and parentheses/brackets).
function readDeclaration(sql: string, start: number, databaseType?: DatabaseType): DeclarationSpan | null {
  let i = start + 1 + "set".length;
  i = skipInlineWhitespace(sql, i);

  const name = readVariableName(sql, i);
  if (!name) return null;
  i += name.length;

  i = skipInlineWhitespace(sql, i);
  if (sql[i] !== "=") return null;
  i += 1;
  i = skipInlineWhitespace(sql, i);

  const isMultiline = sql[i] === "\n" || (sql[i] === "\r" && sql[i + 1] === "\n") || sql[i] === "\r";
  if (sql[i] === "\r" && sql[i + 1] === "\n") {
    i += 2;
  } else if (sql[i] === "\n" || sql[i] === "\r") {
    i += 1;
  }

  const valueStart = i;
  const valueEnd = readValueEnd(sql, i, databaseType, isMultiline);
  const value = sql.slice(valueStart, valueEnd).trim();
  if (!value) return null;

  // Consume the terminating semicolon so the declaration disappears cleanly.
  let end = valueEnd;
  if (sql[end] === ";") end += 1;

  return { name, value, start, end };
}

function readValueEnd(sql: string, start: number, databaseType?: DatabaseType, isMultiline = false): number {
  let i = start;
  let depth = 0;
  let bracketDepth = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuoted(sql, i, ch);
      continue;
    }
    if (ch === "[") {
      if (databaseType === "postgres") {
        bracketDepth += 1;
        i += 1;
        continue;
      }
      i = skipBracketIdentifier(sql, i, databaseType);
      continue;
    }
    if (databaseType === "postgres" && ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    if (ch === "-" && next === "-") {
      if (!isMultiline && depth === 0 && bracketDepth === 0) {
        return i;
      }
      const lineEnd = skipLine(sql, i + 2);
      if (depth === 0 && bracketDepth === 0 && isNextDeclaration(sql, lineEnd)) {
        return i;
      }
      i = lineEnd;
      continue;
    }
    if (ch === "/" && next === "*") {
      if (!isMultiline && depth === 0 && bracketDepth === 0) {
        return i;
      }
      const blockEnd = skipBlockComment(sql, i + 2);
      if (depth === 0 && bracketDepth === 0 && isNextDeclaration(sql, blockEnd)) {
        return i;
      }
      i = blockEnd;
      continue;
    }
    if (ch === "$") {
      const marker = readDollarQuoteMarker(sql, i);
      if (marker) {
        const end = sql.indexOf(marker, i + marker.length);
        i = end === -1 ? sql.length : end + marker.length;
        continue;
      }
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === ";" && depth === 0 && bracketDepth === 0) return i;
    else if (ch === "\r" && next === "\n" && depth === 0 && bracketDepth === 0) {
      if (!isMultiline || isNextDeclaration(sql, i + 2)) {
        return i;
      }
      i += 2;
      continue;
    } else if ((ch === "\n" || ch === "\r") && depth === 0 && bracketDepth === 0) {
      if (!isMultiline || isNextDeclaration(sql, i + 1)) {
        return i;
      }
    }
    i += 1;
  }
  return sql.length;
}

function replaceReferences(sql: string, values: Map<string, string>, databaseType?: DatabaseType, dollarReferencesEnabled = false): string {
  // 声明移除后再计算位置，保护与 @set 同名的 DBLink，只展开真正的变量引用。
  const databaseLinkStarts = collectSqlDatabaseLinkStarts(sql, databaseType);
  let result = "";
  let i = 0;
  let dollarQuoteEnd = "";

  while (i < sql.length) {
    if (dollarQuoteEnd) {
      const end = sql.indexOf(dollarQuoteEnd, i);
      const stop = end === -1 ? sql.length : end + dollarQuoteEnd.length;
      result += sql.slice(i, stop);
      i = stop;
      dollarQuoteEnd = "";
      continue;
    }

    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "'" || ch === '"' || ch === "`") {
      const end = skipQuoted(sql, i, ch);
      result += sql.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "[") {
      const end = skipBracketIdentifier(sql, i, databaseType);
      result += sql.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "-" && next === "-") {
      const end = skipLine(sql, i + 2);
      result += sql.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = skipBlockComment(sql, i + 2);
      result += sql.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "$") {
      const marker = readDollarQuoteMarker(sql, i);
      if (marker) {
        result += marker;
        i += marker.length;
        dollarQuoteEnd = marker;
        continue;
      }
      if (next === "{") {
        const name = readVariableName(sql, i + 2);
        const end = i + 2 + name.length;
        if (name && sql[end] === "}") {
          const value = values.get(name.toLowerCase());
          if (value !== undefined) {
            result += value;
            i = end + 1;
            continue;
          }
        }
      }
      if (dollarReferencesEnabled) {
        const name = readVariableName(sql, i + 1);
        if (name) {
          const value = values.get(name.toLowerCase());
          if (value !== undefined) {
            result += value;
            i += 1 + name.length;
            continue;
          }
        }
      }
    }
    if (ch === "@" && next !== "@" && sql[i - 1] !== "@" && !databaseLinkStarts.has(i)) {
      const name = readVariableName(sql, i + 1);
      if (name) {
        const value = values.get(name.toLowerCase());
        if (value !== undefined) {
          result += value;
          i += 1 + name.length;
          continue;
        }
      }
    }
    result += ch;
    i += 1;
  }

  return result;
}

// Remove a declaration span, collapsing the leftover blank line it leaves behind
// so the expanded SQL stays tidy.
function stripDeclaration(sql: string, start: number, end: number): string {
  let lineStart = start;
  while (lineStart > 0 && sql[lineStart - 1] !== "\n") {
    if (sql[lineStart - 1] !== " " && sql[lineStart - 1] !== "\t" && sql[lineStart - 1] !== "\r") break;
    lineStart -= 1;
  }
  const trimmableStart = lineStart === 0 || sql[lineStart - 1] === "\n" ? lineStart : start;

  let lineEnd = end;
  while (lineEnd < sql.length && (sql[lineEnd] === " " || sql[lineEnd] === "\t" || sql[lineEnd] === "\r")) lineEnd += 1;
  if (trimmableStart === lineStart && sql[lineEnd] === "\n") lineEnd += 1;

  return sql.slice(0, trimmableStart) + sql.slice(lineEnd);
}

function matchesWord(sql: string, start: number, word: string): boolean {
  const value = sql.slice(start, start + word.length);
  if (value.toLowerCase() !== word) return false;
  return !VARIABLE_NAME_CHAR_RE.test(sql[start + word.length] ?? "");
}

function isNextDeclaration(sql: string, start: number): boolean {
  let j = start;
  while (j < sql.length) {
    const ch = sql[j];
    const next = sql[j + 1];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      j += 1;
      continue;
    }
    if (ch === "-" && next === "-") {
      j = skipLine(sql, j + 2);
      continue;
    }
    if (ch === "/" && next === "*") {
      j = skipBlockComment(sql, j + 2);
      continue;
    }
    break;
  }
  return sql[j] === "@" && matchesWord(sql, j + 1, "set");
}

function readVariableName(sql: string, start: number): string {
  if (!VARIABLE_NAME_START_RE.test(sql[start] ?? "")) return "";
  let i = start + 1;
  while (i < sql.length && VARIABLE_NAME_CHAR_RE.test(sql[i])) i += 1;
  return sql.slice(start, i);
}

function skipInlineWhitespace(sql: string, start: number): number {
  let i = start;
  while (i < sql.length && (sql[i] === " " || sql[i] === "\t")) i += 1;
  return i;
}

function skipQuoted(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === "\\" && quote === "'" && i + 1 < sql.length) {
      i += 2;
      continue;
    }
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

function skipBracketIdentifier(sql: string, start: number, databaseType?: DatabaseType): number {
  // PostgreSQL uses square brackets for ARRAY constructors and subscripts, not
  // for delimited identifiers. Leave the opening bracket in the lexical stream.
  if (databaseType === "postgres") return start + 1;

  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === "]") {
      if (sql[i + 1] === "]") {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

function skipLine(sql: string, start: number): number {
  const nextNewline = sql.indexOf("\n", start);
  return nextNewline === -1 ? sql.length : nextNewline + 1;
}

function skipBlockComment(sql: string, start: number): number {
  const end = sql.indexOf("*/", start);
  return end === -1 ? sql.length : end + 2;
}

function readDollarQuoteMarker(sql: string, start: number): string {
  const match = sql.slice(start).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
  return match?.[0] ?? "";
}
