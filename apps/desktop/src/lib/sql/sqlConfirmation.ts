import type { DatabaseType } from "@/types/database";
import { sqlSafetyText, tokenizeSqlForRisk } from "@/lib/sql/sqlRisk";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";

export const SQL_CONFIRMATION_OPERATIONS = ["DROP", "DELETE", "TRUNCATE", "ALTER", "UPDATE", "MERGE", "REPLACE"] as const;

export interface SqlConfirmationSettings {
  dangerousSqlOperations?: string[];
  confirmUnfilteredUpdatesOnly?: boolean;
}

export function isDangerousSqlOperations(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => (SQL_CONFIRMATION_OPERATIONS as readonly unknown[]).includes(item));
}

export function normalizeDangerousSqlOperations(value: unknown): string[] {
  if (!isDangerousSqlOperations(value)) {
    return [...SQL_CONFIRMATION_OPERATIONS];
  }
  return SQL_CONFIRMATION_OPERATIONS.filter((keyword) => value.includes(keyword));
}

/** Applies only to interactive editor confirmation. Production, DDL and file policies are independent. */
export function requiresSqlConfirmation(sql: string, databaseType?: DatabaseType, settings?: SqlConfirmationSettings): boolean {
  const operations = new Set(normalizeDangerousSqlOperations(settings?.dangerousSqlOperations));
  const needsConfirmation = (statement: string) => {
    const tokens = tokenizeSqlForRisk(statement);
    // Scope filters to their own statement. A modifying CTE can be the
    // only write in a SELECT, and SQL Server batches may omit semicolons.
    type Scope = { head: boolean; cte: boolean; update: boolean };
    const scopes: Scope[] = [{ head: true, cte: false, update: false }];
    let depth = 0;
    for (const [index, token] of tokens.entries()) {
      const word = token.normalized;
      const scope = scopes[depth];
      if (word === "(") {
        const previous = tokens[index - 1]?.normalized;
        const cteBody = scope.cte && (previous === "as" || previous === "materialized");
        depth++;
        scopes[depth] = { head: cteBody, cte: false, update: false };
        continue;
      }
      if (word === ")") {
        if (scope.update) return true;
        depth = Math.max(depth - 1, 0);
        scopes.length = depth + 1;
        continue;
      }
      if (word === "with" && scope.head) {
        scope.cte = true;
        scope.head = false;
        continue;
      }
      if (word === "where") {
        scope.update = false;
        continue;
      }
      const isCommand = word === "select" || word === "insert" || SQL_CONFIRMATION_OPERATIONS.some((op) => op === word.toUpperCase());
      // T-SQL permits adjacent statements without a delimiter. REPLACE is
      // a scalar function/identifier here, and MERGE JOIN is a join hint.
      // Do not mistake a qualified column for a command. A trailing decimal
      // point in a numeric literal can still precede the next statement.
      const qualified = tokens[index - 1]?.normalized === "." && !/^\d+$/.test(tokens[index - 2]?.normalized ?? "");
      const batch = depth === 0 && databaseType === "sqlserver" && !qualified && word !== "replace" && !(word === "merge" && tokens[index + 1]?.normalized === "join");
      if (isCommand && (scope.head || scope.cte || batch)) {
        if (scope.update) return true;
        scope.cte = false;
        if (operations.has(word.toUpperCase())) {
          if (word !== "update" || settings?.confirmUnfilteredUpdatesOnly !== true) return true;
          scope.update = true;
        }
      }
      scope.head = false;
    }
    return scopes.some((scope) => scope.update);
  };
  // The safety lexer keeps literals and quoted identifiers opaque, and the
  // statement splitter additionally handles dialect delimiters such as GO.
  const check = (input: string) => sqlSafetyText(input, databaseType, true).split(";").some(needsConfirmation);
  return check(sql) || splitSqlStatementRanges(sql, databaseType).some((range) => range.sql !== sql && check(range.sql));
}
