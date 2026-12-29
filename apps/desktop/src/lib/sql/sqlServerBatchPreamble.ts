import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import { sqlServerResultStatementRanges } from "@/lib/sql/sqlStatementRanges";
import type { QueryResult } from "@/types/database";

export interface SqlServerBatchStatementRange {
  hitFrom: number;
  from: number;
  to: number;
  sql: string;
  batchIndex: number;
}

export interface SqlServerPreambleSplit {
  /** Semicolon-terminated T-SQL variable declarations/assignments (`DECLARE`/`SET`/`SELECT @... = ...`). */
  preamble: string;
  /** Trailing single selectable query (`SELECT` / `WITH ... SELECT`). */
  query: string;
  queryFrom: number;
  queryTo: number;
}

export interface SqlServerAlignedResultSource {
  statement: SqlServerBatchStatementRange;
  preamble?: string;
}

export interface SqlServerBatchAlignment {
  /** Per-result alignment; entries may be undefined if results outnumber emitting statements. */
  aligned: Array<SqlServerAlignedResultSource | undefined>;
  /** All statements parsed across all GO batches, in source order. */
  statements: SqlServerBatchStatementRange[];
}

interface SqlServerGoBatchSlice {
  from: number;
  to: number;
  sql: string;
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isWordStart(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z_]/.test(ch);
}

function isWordPart(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9_$#]/.test(ch);
}

function isLocalVarNameStart(ch: string | undefined): boolean {
  if (!ch || ch === "@") return false;
  return /[\p{L}_#]/u.test(ch);
}

function isLocalVarNamePart(ch: string | undefined): boolean {
  if (!ch) return false;
  return /[\p{L}\p{N}_@$#]/u.test(ch);
}

function skipTrivia(sql: string, from: number, to = sql.length): number {
  let index = from;
  while (index < to) {
    while (index < to && isWhitespace(sql[index])) index += 1;
    if (index >= to) return to;
    if (sql[index] === "-" && sql[index + 1] === "-") {
      index += 2;
      while (index < to && sql[index] !== "\n") index += 1;
      continue;
    }
    if (sql[index] === "/" && sql[index + 1] === "*") {
      index += 2;
      let depth = 1;
      while (index < to && depth > 0) {
        if (sql[index] === "/" && sql[index + 1] === "*") {
          depth += 1;
          index += 2;
          continue;
        }
        if (sql[index] === "*" && sql[index + 1] === "/") {
          depth -= 1;
          index += 2;
          continue;
        }
        index += 1;
      }
      continue;
    }
    return index;
  }
  return to;
}

function skipLeadingSemicolonsAndTrivia(sql: string, from: number, to = sql.length): number {
  let index = from;
  for (;;) {
    index = skipTrivia(sql, index, to);
    if (index < to && sql[index] === ";") {
      index += 1;
      continue;
    }
    return index;
  }
}

function skipSingleQuoted(sql: string, pos: number, to = sql.length): number {
  let index = pos + 1;
  while (index < to) {
    if (sql[index] === "'") {
      if (sql[index + 1] === "'") {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  return to;
}

function skipDoubleQuoted(sql: string, pos: number, to = sql.length): number {
  let index = pos + 1;
  while (index < to) {
    if (sql[index] === '"') {
      if (sql[index + 1] === '"') {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  return to;
}

function skipBracketIdentifier(sql: string, pos: number, to = sql.length): number {
  let index = pos + 1;
  while (index < to) {
    if (sql[index] === "]") {
      if (sql[index + 1] === "]") {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  return to;
}

function skipParenthesized(sql: string, pos: number, to = sql.length): number {
  let index = pos + 1;
  let depth = 1;
  while (index < to && depth > 0) {
    const ch = sql[index];
    if (ch === "-" && sql[index + 1] === "-") {
      index += 2;
      while (index < to && sql[index] !== "\n") index += 1;
      continue;
    }
    if (ch === "/" && sql[index + 1] === "*") {
      index = skipTrivia(sql, index, to);
      continue;
    }
    if (ch === "'") {
      index = skipSingleQuoted(sql, index, to);
      continue;
    }
    if (ch === '"') {
      index = skipDoubleQuoted(sql, index, to);
      continue;
    }
    if (ch === "[") {
      index = skipBracketIdentifier(sql, index, to);
      continue;
    }
    if (ch === "(") {
      depth += 1;
      index += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      index += 1;
      continue;
    }
    index += 1;
  }
  return index;
}

function readWordAt(sql: string, pos: number, to = sql.length): { word: string; end: number } | undefined {
  if (pos >= to || !isWordStart(sql[pos])) return undefined;
  let end = pos + 1;
  while (end < to && isWordPart(sql[end])) end += 1;
  return { word: sql.slice(pos, end).toUpperCase(), end };
}

function readLocalVariableAt(sql: string, pos: number, to = sql.length): { name: string; end: number } | undefined {
  if (pos >= to || sql[pos] !== "@") return undefined;
  if (!isLocalVarNameStart(sql[pos + 1])) return undefined;
  let end = pos + 2;
  while (end < to && isLocalVarNamePart(sql[end])) end += 1;
  return { name: sql.slice(pos, end), end };
}

function readAssignmentOperatorAt(sql: string, pos: number, to = sql.length): number | undefined {
  if (pos >= to) return undefined;
  const ch = sql[pos];
  const next = sql[pos + 1];
  if (ch === "=") {
    return next === "=" ? undefined : pos + 1;
  }
  if ((ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" || ch === "&" || ch === "^" || ch === "|") && next === "=") {
    return pos + 2;
  }
  return undefined;
}

function skipOptionalTopClause(sql: string, pos: number, to = sql.length): number {
  const first = readWordAt(sql, pos, to);
  if (first?.word !== "TOP") return pos;
  let cursor = skipTrivia(sql, first.end, to);
  if (sql[cursor] === "(") {
    cursor = skipParenthesized(sql, cursor, to);
  } else {
    while (cursor < to && !isWhitespace(sql[cursor]) && sql[cursor] !== "," && sql[cursor] !== ";") {
      cursor += 1;
    }
  }
  cursor = skipTrivia(sql, cursor, to);
  const percent = readWordAt(sql, cursor, to);
  if (percent?.word === "PERCENT") {
    cursor = skipTrivia(sql, percent.end, to);
  }
  const withKw = readWordAt(sql, cursor, to);
  if (withKw?.word === "WITH") {
    const afterWith = skipTrivia(sql, withKw.end, to);
    const tiesKw = readWordAt(sql, afterWith, to);
    if (tiesKw?.word === "TIES") {
      cursor = skipTrivia(sql, tiesKw.end, to);
    }
  }
  return cursor;
}

const SELECT_LIST_TERMINATORS = new Set(["FROM", "WHERE", "GROUP", "HAVING", "ORDER", "OPTION", "FOR", "UNION", "INTERSECT", "EXCEPT", "INTO"]);

function topLevelKeywords(sql: string): string[] {
  const keywords: string[] = [];
  let index = 0;
  let depth = 0;
  while (index < sql.length) {
    const ch = sql[index];
    if (ch === "-" && sql[index + 1] === "-") {
      index += 2;
      while (index < sql.length && sql[index] !== "\n") index += 1;
      continue;
    }
    if (ch === "/" && sql[index + 1] === "*") {
      index = skipTrivia(sql, index);
      continue;
    }
    if (ch === "'") {
      index = skipSingleQuoted(sql, index);
      continue;
    }
    if (ch === '"') {
      index = skipDoubleQuoted(sql, index);
      continue;
    }
    if (ch === "[") {
      index = skipBracketIdentifier(sql, index);
      continue;
    }
    if (ch === "(") {
      depth += 1;
      index += 1;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      index += 1;
      continue;
    }
    if (depth === 0 && isWordStart(ch)) {
      const token = readWordAt(sql, index);
      if (token) {
        keywords.push(token.word);
        index = token.end;
        continue;
      }
    }
    index += 1;
  }
  return keywords;
}

function hasTopLevelSelectInto(sql: string): boolean {
  let sawSelect = false;
  for (const keyword of topLevelKeywords(sql)) {
    if (!sawSelect) {
      sawSelect = keyword === "SELECT";
      continue;
    }
    if (keyword === "INTO") return true;
  }
  return false;
}

function cteMainStatementIsSelect(sql: string): boolean {
  const keywords = topLevelKeywords(sql);
  let index = keywords.indexOf("WITH");
  if (index < 0) return false;
  index += 1;
  if (keywords[index] === "RECURSIVE") index += 1;
  for (; index < keywords.length; index += 1) {
    const keyword = keywords[index];
    if (keyword === "SELECT") return true;
    if (keyword === "INSERT" || keyword === "UPDATE" || keyword === "DELETE" || keyword === "MERGE") return false;
  }
  return false;
}

function isVariableAssignmentSelect(sql: string, afterSelectPos: number): boolean {
  if (hasTopLevelSelectInto(sql)) return false;
  let cursor = skipTrivia(sql, afterSelectPos);
  cursor = skipOptionalTopClause(sql, cursor);

  let itemCount = 0;
  for (;;) {
    cursor = skipTrivia(sql, cursor);
    if (cursor >= sql.length || sql[cursor] === ";") break;
    const variable = readLocalVariableAt(sql, cursor);
    // 后续内容可能是含逗号的另一条命令，不能把已经开始的赋值当普通查询重放。
    if (!variable) return itemCount > 0;
    const afterVar = skipTrivia(sql, variable.end);
    const afterOp = readAssignmentOperatorAt(sql, afterVar);
    if (afterOp === undefined) return itemCount > 0;
    itemCount += 1;

    // Advance to the next top-level comma or SELECT-list terminator.
    let index = afterOp;
    let depth = 0;
    let foundComma = false;
    while (index < sql.length) {
      const ch = sql[index];
      if (ch === "-" && sql[index + 1] === "-") {
        index += 2;
        while (index < sql.length && sql[index] !== "\n") index += 1;
        continue;
      }
      if (ch === "/" && sql[index + 1] === "*") {
        index = skipTrivia(sql, index);
        continue;
      }
      if (ch === "'") {
        index = skipSingleQuoted(sql, index);
        continue;
      }
      if (ch === '"') {
        index = skipDoubleQuoted(sql, index);
        continue;
      }
      if (ch === "[") {
        index = skipBracketIdentifier(sql, index);
        continue;
      }
      if (ch === "(") {
        depth += 1;
        index += 1;
        continue;
      }
      if (ch === ")") {
        depth = Math.max(0, depth - 1);
        index += 1;
        continue;
      }
      if (depth === 0 && ch === ";") {
        cursor = index;
        break;
      }
      if (depth === 0 && ch === ",") {
        cursor = index + 1;
        foundComma = true;
        break;
      }
      if (depth === 0 && isWordStart(ch)) {
        const token = readWordAt(sql, index);
        if (token && SELECT_LIST_TERMINATORS.has(token.word)) {
          return itemCount > 0;
        }
        if (token) {
          index = token.end;
          continue;
        }
      }
      index += 1;
    }
    if (!foundComma) return itemCount > 0;
  }

  return itemCount > 0;
}

// 序列取值可以嵌在表达式内。只忽略注释和空白，保留引号与标点形成的边界。
export function hasSqlServerSequenceValue(sql: string): boolean {
  if (!/next/i.test(sql)) return false;
  const tokens = tokenizeSqlSemantic(sql, "sqlserver").filter((token) => token.kind !== "comment");
  return tokens.some((token, index) => token.normalized === "next" && tokens[index + 1]?.normalized === "value" && tokens[index + 2]?.normalized === "for");
}

/**
 * True when `statement` is a side-effect-free T-SQL scalar variable declaration
 * or assignment (`DECLARE @x ...`, `SET @x = ...`, `SELECT @x = ...`) that can
 * be safely prepended before re-executing a dependent `SELECT` statement.
 */
export function isSqlServerVariablePreambleStatement(statement: string): boolean {
  return isSqlServerVariableStatement(statement) && !hasSqlServerSequenceValue(statement) && hasCompleteVariableStatement(statement);
}

// 整批刷新和手动事务结束后的部分结果不能依赖单个结果的来源标记。
export function hasUnsafeSqlServerBatchReplay(sql: string, parameterOptions?: SqlParameterOptions): boolean {
  if (hasSqlServerSequenceValue(sql)) return true;
  if (!sql.includes("@")) return false;
  return splitSqlServerGoBatches(sql).some((batch) => {
    const ranges = sqlServerResultStatementRanges(batch.sql, parameterOptions);
    return ranges.some(({ sql }) => isSqlServerVariableStatement(sql) && !hasCompleteVariableStatement(sql));
  });
}

// T-SQL 可以省略分号。仅接受能完整读到末尾的声明或赋值，不能把未识别的下一条命令当作表达式的一部分。
function hasCompleteVariableStatement(statement: string): boolean {
  const tokens = tokenizeSqlSemantic(statement, "sqlserver", { dollarQuoteTagAt: () => undefined, fullwidthParenthesesAsDelimiters: false }).filter((token) => token.kind !== "comment");
  if (tokens.some((token) => token.closed === false || token.quote === "`" || (token.depth > 0 && token.text === ";"))) return false;
  let index = 0;
  const peek = () => tokens[index]?.normalized;
  function take(...values: string[]): boolean {
    if (!values.includes(peek())) return false;
    index += 1;
    return true;
  }

  function name(): boolean {
    if (tokens[index]?.kind !== "word" && tokens[index]?.kind !== "quoted_identifier") return false;
    index += 1;
    return true;
  }

  function qualifiedName(): boolean {
    if (!name()) return false;
    while (take(".")) {
      if (!name()) return false;
    }
    return true;
  }

  function group(): boolean {
    if (!take("(")) return false;
    while (tokens[index]?.depth > 0) index += 1;
    return take(")");
  }

  function scalar(): boolean {
    do {
      take("+", "-", "~");
      if (peek() === "n" && tokens[index + 1]?.kind === "string") index += 1;
      if (tokens[index]?.kind === "number" || tokens[index]?.kind === "string") {
        index += 1;
      } else if (peek() === "(") {
        if (tokens[index + 1]?.text === ")" || !group()) return false;
      } else if (!qualifiedName() || (peek() === "(" && !group())) {
        return false;
      }
    } while (take("+", "-", "*", "/", "%", "&", "|", "^"));
    return true;
  }

  while (peek() === ";") index += 1;
  const kind = tokens[index++]?.normalized;
  if (kind === "select" && take("top")) {
    if (tokens[index]?.kind === "number") index += 1;
    else if (!group()) return false;
    take("percent");
    if (take("with") && !take("ties")) return false;
  }
  do {
    const variable = tokens[index++];
    if (!variable || readLocalVariableAt(statement, variable.span.start)?.end !== variable.span.end) return false;
    if (kind === "declare") {
      take("as");
      if (peek() === "table" || peek() === "cursor" || !qualifiedName()) return false;
      if (take("(")) {
        if (!take("max") && tokens[index++]?.kind !== "number") return false;
        if (take(",") && tokens[index++]?.kind !== "number") return false;
        if (!take(")")) return false;
      }
      if (!take("=")) continue;
    } else {
      const operator = tokens[index];
      if (!operator) return false;
      const end = readAssignmentOperatorAt(statement, operator.span.start);
      if (end === undefined) return false;
      index += end - operator.span.start;
    }
    if (!scalar()) return false;
  } while (kind !== "set" && take(","));

  if (kind === "select") {
    if (take("from") && (!qualifiedName() || (take("as") && !name()))) return false;
    if (take("where") && (!scalar() || !take("=") || !scalar())) return false;
    if (take("order")) {
      if (!take("by")) return false;
      do {
        if (!scalar()) return false;
        take("asc", "desc");
      } while (take(","));
    }
  }
  while (peek() === ";") index += 1;
  return index === tokens.length;
}

// 赋值即使不能重放也不产生数据结果，仍须跳过它才能对齐后续 SELECT。
function isSqlServerVariableStatement(statement: string): boolean {
  const start = skipLeadingSemicolonsAndTrivia(statement, 0);
  const first = readWordAt(statement, start);
  if (!first) return false;

  if (first.word === "DECLARE") {
    const afterDeclare = skipTrivia(statement, first.end);
    const variable = readLocalVariableAt(statement, afterDeclare);
    if (!variable) return false;
    let typeStart = skipTrivia(statement, variable.end);
    const maybeAs = readWordAt(statement, typeStart);
    if (maybeAs?.word === "AS") {
      typeStart = skipTrivia(statement, maybeAs.end);
    }
    const typeWord = readWordAt(statement, typeStart);
    if (typeWord?.word === "TABLE") return false;
    return true;
  }

  if (first.word === "SET") {
    const afterSet = skipTrivia(statement, first.end);
    const variable = readLocalVariableAt(statement, afterSet);
    if (!variable) return false;
    const afterVar = skipTrivia(statement, variable.end);
    return readAssignmentOperatorAt(statement, afterVar) !== undefined;
  }

  if (first.word === "SELECT") {
    return isVariableAssignmentSelect(statement, first.end);
  }

  return false;
}

function isSqlServerSelectableQuery(statement: string): boolean {
  const start = skipLeadingSemicolonsAndTrivia(statement, 0);
  const first = readWordAt(statement, start);
  if (!first) return false;
  if (first.word === "SELECT") {
    return !isVariableAssignmentSelect(statement, first.end) && !hasTopLevelSelectInto(statement);
  }
  if (first.word === "WITH") {
    return cteMainStatementIsSelect(statement) && !hasTopLevelSelectInto(statement);
  }
  return false;
}

function sqlServerSetNocountToggle(statement: string): boolean | undefined {
  const start = skipLeadingSemicolonsAndTrivia(statement, 0);
  const first = readWordAt(statement, start);
  if (first?.word !== "SET") return undefined;
  const second = readWordAt(statement, skipTrivia(statement, first.end));
  if (second?.word !== "NOCOUNT") return undefined;
  const third = readWordAt(statement, skipTrivia(statement, second.end));
  if (third?.word === "ON") return true;
  if (third?.word === "OFF") return false;
  return undefined;
}

function isPlainSqlServerDmlWithoutOutput(statement: string): boolean {
  const start = skipLeadingSemicolonsAndTrivia(statement, 0);
  const first = readWordAt(statement, start);
  if (!first) return false;
  const isDml = first.word === "INSERT" || first.word === "UPDATE" || first.word === "DELETE" || first.word === "MERGE";
  if (!isDml) return false;
  return !topLevelKeywords(statement).includes("OUTPUT");
}

/**
 * True when `statement` emits neither a TDS result set nor a `DONE_COUNT`
 * row-count event inside a multi-statement T-SQL batch.
 */
export function isSqlServerSilentBatchStatement(statement: string, nocountOn = false): boolean {
  if (isSqlServerVariableStatement(statement)) return true;
  const start = skipLeadingSemicolonsAndTrivia(statement, 0);
  const first = readWordAt(statement, start);
  if (!first) return true;
  if (first.word === "DECLARE" || first.word === "SET" || first.word === "USE") return true;
  if (nocountOn && isPlainSqlServerDmlWithoutOutput(statement)) return true;
  return false;
}

/**
 * Splits a T-SQL script into `GO`-delimited batch slices while ignoring `GO`
 * inside comments, string literals, and quoted identifiers.
 */
export function splitSqlServerGoBatches(sql: string): SqlServerGoBatchSlice[] {
  const batches: SqlServerGoBatchSlice[] = [];
  let batchStart = 0;
  let state: "none" | "single" | "double" | "bracket" | "blockComment" = "none";
  let blockCommentDepth = 0;
  let offset = 0;

  const pushBatch = (from: number, to: number) => {
    const slice = sql.slice(from, to);
    if (slice.trim()) {
      batches.push({ from, to, sql: slice });
    }
  };

  while (offset <= sql.length) {
    let lineEnd = sql.indexOf("\n", offset);
    if (lineEnd === -1) lineEnd = sql.length;
    const lineText = sql.slice(offset, lineEnd);
    const trimmed = lineText.trim();

    if (state === "none" && /^go(?:\s+\d+)?$/i.test(trimmed)) {
      pushBatch(batchStart, offset);
      batchStart = lineEnd < sql.length ? lineEnd + 1 : sql.length;
    } else {
      let index = offset;
      while (index < lineEnd) {
        const ch = sql[index];
        const next = index + 1 < lineEnd ? sql[index + 1] : "";
        if (state === "single") {
          if (ch === "'") {
            if (next === "'") {
              index += 2;
              continue;
            }
            state = "none";
          }
          index += 1;
          continue;
        }
        if (state === "double") {
          if (ch === '"') {
            if (next === '"') {
              index += 2;
              continue;
            }
            state = "none";
          }
          index += 1;
          continue;
        }
        if (state === "bracket") {
          if (ch === "]") {
            if (next === "]") {
              index += 2;
              continue;
            }
            state = "none";
          }
          index += 1;
          continue;
        }
        if (state === "blockComment") {
          if (ch === "/" && next === "*") {
            blockCommentDepth += 1;
            index += 2;
            continue;
          }
          if (ch === "*" && next === "/") {
            blockCommentDepth -= 1;
            index += 2;
            if (blockCommentDepth <= 0) {
              blockCommentDepth = 0;
              state = "none";
            }
            continue;
          }
          index += 1;
          continue;
        }
        if (ch === "-" && next === "-") {
          break;
        }
        if (ch === "/" && next === "*") {
          state = "blockComment";
          blockCommentDepth = 1;
          index += 2;
          continue;
        }
        if (ch === "'") {
          state = "single";
          index += 1;
          continue;
        }
        if (ch === '"') {
          state = "double";
          index += 1;
          continue;
        }
        if (ch === "[") {
          state = "bracket";
          index += 1;
          continue;
        }
        index += 1;
      }
    }

    if (lineEnd === sql.length) break;
    offset = lineEnd + 1;
  }

  pushBatch(batchStart, sql.length);
  return batches;
}

function formatPreambleStatements(statements: readonly string[]): string | undefined {
  const formatted = statements
    .map((statement) =>
      statement
        .trim()
        .replace(/;+\s*$/u, "")
        .trimEnd(),
    )
    .filter(Boolean)
    .map((statement) => `${statement};`);
  return formatted.length > 0 ? formatted.join("\n") : undefined;
}

/**
 * Safely prepends a T-SQL variable preamble outside `sql`, guaranteeing each
 * preamble statement ends with `;` so a trailing `SELECT` or `WITH` CTE parses
 * cleanly as valid T-SQL.
 */
export function prependSqlServerBatchPreamble(preamble: string | undefined, sql: string): string {
  const trimmedPreamble = preamble?.trim();
  const trimmedSql = sql.trim();
  if (!trimmedPreamble) return sql;
  if (!trimmedSql) return trimmedPreamble;
  const normalizedPreamble = trimmedPreamble.endsWith(";") ? trimmedPreamble : `${trimmedPreamble};`;
  if (trimmedSql === normalizedPreamble || trimmedSql.startsWith(`${normalizedPreamble}\n`) || trimmedSql.startsWith(`${normalizedPreamble} `) || trimmedSql.startsWith(`${normalizedPreamble}\r\n`)) {
    return sql;
  }
  return `${normalizedPreamble}\n${sql}`;
}

/**
 * Splits a single `GO`-free SQL Server script into its leading variable
 * preamble (`DECLARE`/`SET`/`SELECT @... = ...`) and trailing single query
 * (`SELECT` / `WITH ... SELECT`). Returns `undefined` if there is no variable
 * preamble, if `GO` separates batches, or if non-preamble statements intervene.
 */
export function splitSqlServerBatchPreamble(sql: string, parameterOptions?: SqlParameterOptions): SqlServerPreambleSplit | undefined {
  if (!sql.includes("@")) return undefined;
  const batches = splitSqlServerGoBatches(sql);
  if (batches.length !== 1) return undefined;
  const [batch] = batches;
  const ranges = sqlServerResultStatementRanges(batch.sql, parameterOptions);
  if (ranges.length < 2) return undefined;

  const preambleStatements = ranges.slice(0, -1);
  const queryRange = ranges[ranges.length - 1]!;
  if (!preambleStatements.every((statement) => isSqlServerVariablePreambleStatement(statement.sql))) {
    return undefined;
  }
  if (!isSqlServerSelectableQuery(queryRange.sql) || hasSqlServerSequenceValue(queryRange.sql)) {
    return undefined;
  }

  const preamble = formatPreambleStatements(preambleStatements.map((statement) => statement.sql));
  if (!preamble) return undefined;

  return {
    preamble,
    query: queryRange.sql,
    queryFrom: batch.from + queryRange.from,
    queryTo: batch.from + queryRange.to,
  };
}

function collectSqlServerBatchSources(sql: string, parameterOptions?: SqlParameterOptions) {
  const batches = splitSqlServerGoBatches(sql);
  const statements: SqlServerBatchStatementRange[] = [];
  const emittingEntries: SqlServerAlignedResultSource[] = [];

  const allStatementsWithPreamble: SqlServerAlignedResultSource[] = [];
  const sources: Array<SqlServerBatchStatementRange & { keyword: "SELECT" | "USE"; preamble?: string; replayBlocked?: boolean }> = [];
  let needsVariableMapping = false;
  let canMap = true;
  for (const [batchIndex, batch] of batches.entries()) {
    const ranges = sqlServerResultStatementRanges(batch.sql, parameterOptions);
    if (ranges.length === 0) continue;

    let previousEnd = batch.from;
    const batchStatements: SqlServerBatchStatementRange[] = ranges.map((range) => {
      const from = batch.from + range.from;
      const to = batch.from + range.to;
      const entry: SqlServerBatchStatementRange = {
        hitFrom: previousEnd,
        from,
        to,
        sql: range.sql,
        batchIndex,
      };
      previousEnd = to;
      return entry;
    });
    statements.push(...batchStatements);

    const variablePreamble: string[] = [];
    const batchEmitting: SqlServerAlignedResultSource[] = [];
    let nocountOn = false;
    let replayBlocked = false;

    for (const statement of batchStatements) {
      const nocountToggle = sqlServerSetNocountToggle(statement.sql);
      if (nocountToggle !== undefined) {
        nocountOn = nocountToggle;
        allStatementsWithPreamble.push({ statement });
        continue;
      }
      const consumesSequence = hasSqlServerSequenceValue(statement.sql);
      if (isSqlServerVariableStatement(statement.sql)) {
        needsVariableMapping = true;
        // 不能跳过危险赋值后沿用旧变量值，直到下一个 GO 才能重新建立上下文。
        replayBlocked ||= consumesSequence || !hasCompleteVariableStatement(statement.sql);
        if (!replayBlocked) variablePreamble.push(statement.sql);
        allStatementsWithPreamble.push({ statement });
        continue;
      }
      const selectable = isSqlServerSelectableQuery(statement.sql);
      const blocked = replayBlocked || consumesSequence;
      const preamble = selectable && !blocked ? formatPreambleStatements(variablePreamble) : undefined;
      needsVariableMapping ||= consumesSequence;
      if (selectable) {
        sources.push({ ...statement, keyword: "SELECT", preamble, replayBlocked: blocked });
      } else if (/^USE\b/i.test(statement.sql)) {
        sources.push({ ...statement, keyword: "USE" });
      } else if (!/^PRINT\b/i.test(statement.sql)) {
        canMap = false;
      }
      if (isSqlServerSilentBatchStatement(statement.sql, nocountOn)) {
        allStatementsWithPreamble.push({ statement });
        continue;
      }
      const entry: SqlServerAlignedResultSource = { statement, ...(preamble ? { preamble } : {}) };
      allStatementsWithPreamble.push(entry);
      batchEmitting.push(entry);
    }

    if (batchEmitting.length > 0) {
      emittingEntries.push(...batchEmitting);
    } else {
      // A GO batch with only silent statements (e.g. `USE FooDB; GO` or a lone
      // `DECLARE @x INT = 1;`) emits one empty status result in sqlserver.rs.
      emittingEntries.push({ statement: batchStatements[batchStatements.length - 1]! });
    }
  }

  return { statements, emittingEntries, allStatementsWithPreamble, sources, needsVariableMapping, canMap };
}

// 只在批次包含变量或序列时补充结果来源，普通批次沿用原有的结果和消息匹配规则。
export function sqlServerVariableBatchSources(sql: string, parameterOptions?: SqlParameterOptions) {
  if (!sql.includes("@") && !/next/i.test(sql)) return undefined;
  const { sources, needsVariableMapping, canMap } = collectSqlServerBatchSources(sql, parameterOptions);
  if (!needsVariableMapping) return undefined;
  return canMap ? sources : [];
}

/**
 * Aligns SQL Server batch results (which lack explicit `statement_index` values
 * and omit silent `DECLARE`/`SET`/`SELECT @... = ...` statements) back to their
 * originating statements while attaching the in-scope `GO`-batch variable
 * preamble to each result.
 */
export function alignSqlServerBatchResultsToStatements(results: readonly QueryResult[], sql: string, parameterOptions?: SqlParameterOptions): SqlServerBatchAlignment {
  const { statements, emittingEntries, allStatementsWithPreamble } = collectSqlServerBatchSources(sql, parameterOptions);

  // Some callers/drivers (or test mocks) return one empty status result per
  // statement even when statements share a GO batch. When result count matches
  // the total statement count and every silent statement slot holds a
  // non-tabular status result, align 1:1 so we never drop statements.
  const hasExplicitIndex = results.some((result) => Number.isInteger(result.statement_index) && result.statement_index! >= 0);
  const useOneToOneFallback =
    !hasExplicitIndex &&
    results.length === allStatementsWithPreamble.length &&
    results.length !== emittingEntries.length &&
    allStatementsWithPreamble.every((entry, index) => {
      if (!isSqlServerSilentBatchStatement(entry.statement.sql)) return true;
      const candidate = results[index];
      return !!candidate && candidate.columns.length === 0 && candidate.execution_error !== true;
    });

  const targetEntries = useOneToOneFallback ? allStatementsWithPreamble : emittingEntries;

  const aligned: Array<SqlServerAlignedResultSource | undefined> = [];
  let cursor = 0;
  for (const result of results) {
    const explicitIndex = Number.isInteger(result.statement_index) && result.statement_index! >= 0 ? result.statement_index : undefined;
    if (explicitIndex !== undefined) {
      const target = allStatementsWithPreamble[explicitIndex];
      aligned.push(target);
      cursor = Math.max(cursor, explicitIndex + 1);
      continue;
    }

    aligned.push(targetEntries[cursor]);
    cursor += 1;
  }

  return { aligned, statements };
}
