import { SQL_DDL_KEYWORDS, SQL_EXPLAIN_OPTION_KEYWORDS, SQL_PRIMARY_STATEMENT_KEYWORDS, splitSqlStatementsForSafety, tokenizeSqlForRisk, type SqlRiskToken } from "@/lib/sql/sqlRisk";
import { isElasticsearchRestRequestText, splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { isCouchDbDatabaseType, isElasticsearchCompatibleDatabaseType, isMeilisearchDatabaseType, isSolrDatabaseType, type DatabaseType } from "@/types/database";

export interface DdlExecutionAssessment {
  blocked: boolean;
  /** Distinct upper-cased DDL verbs detected, in order of appearance. */
  operations: string[];
  /** First DDL verb detected (e.g. "CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME"). */
  firstOperation?: string;
}

/**
 * Unified decision produced by the client-side dangerous-operation guardrail:
 * - `"block-ddl"`: interactive DDL execution is blocked to prevent accidental schema changes.
 * - `"confirm"`: dangerous SQL requires an explicit confirmation prompt before running.
 * - `"allow"`: neither client-side guardrail applies.
 */
export type SqlDangerGuardDecision = { action: "allow" } | { action: "confirm" } | { action: "block-ddl"; operations: string[]; firstOperation: string };

export interface SqlDangerGuardOptions {
  databaseType?: DatabaseType;
  confirmDangerousSqlExecution: boolean;
  blockDdlExecution: boolean;
  isDangerousSql: (sql: string, databaseType?: DatabaseType) => boolean;
}

const NON_SQL_DIALECTS = new Set(["redis", "mongodb", "neo4j"]);

function isDirectDdlKeyword(keyword: string): boolean {
  return keyword !== "comment" && SQL_DDL_KEYWORDS.has(keyword);
}

function isHttpJsonRestDialect(databaseType?: DatabaseType | string): boolean {
  const dbType = databaseType as DatabaseType | undefined;
  return isElasticsearchCompatibleDatabaseType(dbType) || isMeilisearchDatabaseType(dbType) || isSolrDatabaseType(dbType) || isCouchDbDatabaseType(dbType);
}

function matchingParenIndex(tokens: readonly SqlRiskToken[], openIndex: number): number {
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

function trimWrappingParentheses(tokens: SqlRiskToken[]): SqlRiskToken[] {
  let start = 0;
  let end = tokens.length;
  while (tokens[start]?.text === "(" && matchingParenIndex(tokens, start) === end - 1) {
    start += 1;
    end -= 1;
  }
  return tokens.slice(start, end);
}

function classifyExplainTokensForDdl(tokens: SqlRiskToken[]): string | undefined {
  const innerIndex = tokens.findIndex((token, index) => index > 0 && SQL_PRIMARY_STATEMENT_KEYWORDS.has(token.normalized) && !SQL_EXPLAIN_OPTION_KEYWORDS.has(token.normalized));
  if (innerIndex < 0) return undefined;
  const optionTokens = tokens.slice(1, innerIndex);
  const executesStatement = optionTokens.some((token) => token.normalized === "analyze" || token.normalized === "analyse");
  if (!executesStatement) return undefined;
  return classifyTokensForDdl(tokens.slice(innerIndex));
}

function classifyWithTokensForDdl(tokens: SqlRiskToken[]): string | undefined {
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

    if (SQL_PRIMARY_STATEMENT_KEYWORDS.has(token.normalized) && token.normalized !== "set") {
      return classifyTokensForDdl(tokens.slice(index));
    }
  }
  return undefined;
}

function classifySetTokensForDdl(tokens: SqlRiskToken[]): string | undefined {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (tokens[index - 1]?.text !== "(") continue;
    if (tokens[index + 1]?.text === "(") continue;
    if (isDirectDdlKeyword(token.normalized)) {
      return token.normalized.toUpperCase();
    }
  }
  return undefined;
}

function classifyTokensForDdl(tokens: SqlRiskToken[]): string | undefined {
  const useful = trimWrappingParentheses(tokens);
  const firstIndex = useful.findIndex((token) => /^[a-z_]/i.test(token.text));
  if (firstIndex < 0) return undefined;
  const firstKeyword = useful[firstIndex]!.normalized;

  if (isDirectDdlKeyword(firstKeyword)) {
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
 * Reuses `sqlRisk.ts`'s dialect-aware keyword definitions and comment/string stripping
 * together with `splitSqlStatementRanges` so DDL keywords inside string literals,
 * comments, SHOW CREATE, or plain EXPLAIN are not flagged, while DDL preceded by
 * comments, hidden in multi-statement batches (including SQL Server GO and MySQL
 * DELIMITER/executable comments), or run via EXPLAIN ANALYZE is detected.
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
    const operation = classifyTokensForDdl(tokenizeSqlForRisk(statement));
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

/**
 * Interactive DDL blocking is a nested sub-option of the dangerous-operation guardrail,
 * so it only takes effect while the parent dangerous-operation toggle is enabled.
 */
export function isInteractiveDdlBlockingEnabled(confirmDangerousSqlExecution: boolean, blockDdlExecution: boolean): boolean {
  return confirmDangerousSqlExecution === true && blockDdlExecution === true;
}

/**
 * Evaluates both client-side dangerous-operation guardrails in one place so disabling the
 * parent dangerous-operation toggle turns off both confirmation and interactive DDL blocking,
 * and interactive DDL blocking takes precedence over dangerous-operation confirmation when enabled.
 */
export function evaluateSqlDangerGuard(sql: string, options: SqlDangerGuardOptions): SqlDangerGuardDecision {
  if (!options.confirmDangerousSqlExecution) {
    return { action: "allow" };
  }
  if (isInteractiveDdlBlockingEnabled(options.confirmDangerousSqlExecution, options.blockDdlExecution)) {
    const ddlAssessment = detectBlockedDdl(sql, options.databaseType);
    if (ddlAssessment.blocked && ddlAssessment.firstOperation) {
      return {
        action: "block-ddl",
        operations: ddlAssessment.operations,
        firstOperation: ddlAssessment.firstOperation,
      };
    }
  }
  if (options.isDangerousSql(sql, options.databaseType)) {
    return { action: "confirm" };
  }
  return { action: "allow" };
}
