import { splitSqlStatementsForSafety } from "@/lib/sql/sqlRisk";
import { isElasticsearchRestRequestText, splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { isCouchDbDatabaseType, isElasticsearchCompatibleDatabaseType, isMeilisearchDatabaseType, isSolrDatabaseType, type DatabaseType } from "@/types/database";

export interface DdlExecutionAssessment {
  blocked: boolean;
  /** Distinct upper-cased DDL verbs detected, in order of appearance. */
  operations: string[];
  /** First DDL verb detected (e.g. "CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME"). */
  firstOperation?: string;
}

interface SqlToken {
  text: string;
  normalized: string;
}

const DDL_STATEMENT_KEYWORDS = new Set(["create", "alter", "drop", "truncate", "rename", "grant", "revoke", "deny", "reindex", "vacuum", "optimize"]);
const EXPLAIN_OPTION_KEYWORDS = new Set(["explain", "analyze", "analyse", "verbose", "query", "plan", "format", "type", "costs", "buffers", "timing", "summary", "settings", "wal", "generic_plan"]);
const PRIMARY_STATEMENT_KEYWORDS = new Set([
  "select",
  "show",
  "describe",
  "desc",
  "values",
  "table",
  "with",
  "insert",
  "update",
  "delete",
  "merge",
  "replace",
  "upsert",
  "load",
  "call",
  "exec",
  "execute",
  "flush",
  "copy",
  "pragma",
  "use",
  "set",
  "comment",
  "begin",
  "start",
  "commit",
  "rollback",
  "abort",
  "savepoint",
  "release",
  ...DDL_STATEMENT_KEYWORDS,
]);

const NON_SQL_DIALECTS = new Set(["redis", "mongodb", "neo4j"]);

function isHttpJsonRestDialect(databaseType?: DatabaseType | string): boolean {
  const dbType = databaseType as DatabaseType | undefined;
  return isElasticsearchCompatibleDatabaseType(dbType) || isMeilisearchDatabaseType(dbType) || isSolrDatabaseType(dbType) || isCouchDbDatabaseType(dbType);
}

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const re = /[A-Za-z_@$#][A-Za-z0-9_@$#-]*|[0-9]+|[(),.;*]|\S/g;
  for (const match of sql.matchAll(re)) {
    const text = match[0];
    tokens.push({ text, normalized: /^[A-Za-z_@$#]/.test(text) ? text.toLowerCase() : text });
  }
  return tokens;
}

function matchingParenIndex(tokens: readonly SqlToken[], openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    if (tokens[index]?.text === "(") depth += 1;
    if (tokens[index]?.text === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function trimWrappingParentheses(tokens: SqlToken[]): SqlToken[] {
  let start = 0;
  let end = tokens.length;
  while (tokens[start]?.text === "(" && matchingParenIndex(tokens, start) === end - 1) {
    start += 1;
    end -= 1;
  }
  return tokens.slice(start, end);
}

function classifyExplainTokensForDdl(tokens: SqlToken[]): string | undefined {
  const innerIndex = tokens.findIndex((token, index) => index > 0 && PRIMARY_STATEMENT_KEYWORDS.has(token.normalized) && !EXPLAIN_OPTION_KEYWORDS.has(token.normalized));
  if (innerIndex < 0) return undefined;
  const optionTokens = tokens.slice(1, innerIndex);
  const executesStatement = optionTokens.some((token) => token.normalized === "analyze" || token.normalized === "analyse");
  if (!executesStatement) return undefined;
  return classifyTokensForDdl(tokens.slice(innerIndex));
}

function classifyWithTokensForDdl(tokens: SqlToken[]): string | undefined {
  let depth = 0;
  let afterAs = false;
  let inCteBody = false;
  let seenCteBody = false;

  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;

    if (token.text === "(") {
      if (depth === 0 && afterAs) {
        inCteBody = true;
      }
      depth += 1;
      continue;
    }
    if (token.text === ")") {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && inCteBody) {
        inCteBody = false;
        afterAs = false;
        seenCteBody = true;
      }
      continue;
    }
    if (depth !== 0) continue;

    if (!seenCteBody) {
      if (token.normalized === "as") {
        afterAs = true;
      }
      continue;
    }

    if (token.text === ",") {
      seenCteBody = false;
      afterAs = false;
      continue;
    }

    if (PRIMARY_STATEMENT_KEYWORDS.has(token.normalized) && token.normalized !== "set") {
      return classifyTokensForDdl(tokens.slice(index));
    }
  }
  return undefined;
}

function classifySetTokensForDdl(tokens: SqlToken[]): string | undefined {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (tokens[index - 1]?.text !== "(") continue;
    if (tokens[index + 1]?.text === "(") continue;
    if (DDL_STATEMENT_KEYWORDS.has(token.normalized)) {
      return token.normalized.toUpperCase();
    }
  }
  return undefined;
}

function classifyTokensForDdl(tokens: SqlToken[]): string | undefined {
  const useful = trimWrappingParentheses(tokens);
  const firstIndex = useful.findIndex((token) => /^[a-z_]/i.test(token.text));
  if (firstIndex < 0) return undefined;
  const firstKeyword = useful[firstIndex]!.normalized;

  if (DDL_STATEMENT_KEYWORDS.has(firstKeyword)) {
    return firstKeyword.toUpperCase();
  }
  if (firstKeyword === "comment") {
    return useful[firstIndex + 1]?.normalized === "on" ? "COMMENT" : undefined;
  }
  if (firstKeyword === "explain") {
    return classifyExplainTokensForDdl(useful.slice(firstIndex));
  }
  if (firstKeyword === "with") {
    return classifyWithTokensForDdl(useful.slice(firstIndex));
  }
  if (firstKeyword === "set") {
    return classifySetTokensForDdl(useful.slice(firstIndex));
  }
  return undefined;
}

function collectCandidateSafetyStatements(sql: string, databaseType?: DatabaseType | string): string[] {
  const dialect = typeof databaseType === "string" ? (databaseType as DatabaseType) : undefined;
  const statements: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (statement: string) => {
    const trimmed = statement.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    statements.push(trimmed);
  };

  for (const range of splitSqlStatementRanges(sql, dialect)) {
    for (const cleaned of splitSqlStatementsForSafety(range.sql, databaseType)) {
      pushUnique(cleaned);
    }
  }
  for (const cleaned of splitSqlStatementsForSafety(sql, databaseType)) {
    pushUnique(cleaned);
  }
  return statements;
}

/**
 * Inspects SQL text (single statement or multi-statement batch) for DDL operations
 * such as CREATE, ALTER, DROP, TRUNCATE, RENAME, GRANT, REVOKE, COMMENT ON, etc.
 *
 * Uses dialect-aware statement splitting and comment/string stripping so DDL keywords
 * inside string literals, comments, SHOW CREATE, or plain EXPLAIN are not flagged,
 * while DDL preceded by comments, hidden in multi-statement batches (including SQL
 * Server GO and MySQL DELIMITER/executable comments), or run via EXPLAIN ANALYZE is detected.
 */
export function detectBlockedDdl(sql: string, databaseType?: DatabaseType | string): DdlExecutionAssessment {
  if (!sql || !sql.trim()) {
    return { blocked: false, operations: [] };
  }
  const normalizedDialect = typeof databaseType === "string" ? databaseType.trim().toLowerCase() : "";
  if (normalizedDialect && NON_SQL_DIALECTS.has(normalizedDialect)) {
    return { blocked: false, operations: [] };
  }
  if (isHttpJsonRestDialect(databaseType) && isElasticsearchRestRequestText(sql)) {
    return { blocked: false, operations: [] };
  }

  const operations: string[] = [];
  const seenOperations = new Set<string>();
  for (const statement of collectCandidateSafetyStatements(sql, databaseType)) {
    const operation = classifyTokensForDdl(tokenizeSql(statement));
    if (operation && !seenOperations.has(operation)) {
      seenOperations.add(operation);
      operations.push(operation);
    }
  }

  return {
    blocked: operations.length > 0,
    operations,
    ...(operations[0] ? { firstOperation: operations[0] } : {}),
  };
}

export function containsDdlStatement(sql: string, databaseType?: DatabaseType | string): boolean {
  return detectBlockedDdl(sql, databaseType).blocked;
}
