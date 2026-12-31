import type { DatabaseType } from "@/types/database";
import { sqlSafetyText, tokenizeSqlForRisk } from "@/lib/sql/sqlRisk";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";

export const SQL_CONFIRMATION_OPERATIONS = ["DROP", "DELETE", "TRUNCATE", "ALTER", "UPDATE", "MERGE", "REPLACE"] as const;

export interface SqlConfirmationSettings {
  dangerousSqlOperations?: string[];
  confirmUnfilteredUpdatesOnly?: boolean;
}

export function normalizeDangerousSqlOperations(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => !(SQL_CONFIRMATION_OPERATIONS as readonly unknown[]).includes(item))) {
    return [...SQL_CONFIRMATION_OPERATIONS];
  }
  return SQL_CONFIRMATION_OPERATIONS.filter((keyword) => value.includes(keyword));
}

/** Applies only to interactive editor confirmation. Production, DDL and file policies are independent. */
export function requiresSqlConfirmation(sql: string, databaseType?: DatabaseType, settings?: SqlConfirmationSettings): boolean {
  const operations = new Set(normalizeDangerousSqlOperations(settings?.dangerousSqlOperations));
  const needsConfirmation = (statement: string) => {
    const tokens = tokenizeSqlForRisk(statement);
    const withClause = tokens[0]?.normalized === "with";
    let depth = 0;
    let update = false;
    for (const [index, token] of tokens.entries()) {
      const word = token.normalized;
      if (word === "(") depth++;
      if (word === ")") depth--;
      if (depth !== 0) continue;
      if (update) {
        if (word === "where") return false;
        continue;
      }
      if (index > 0 && !withClause) return false;
      // Skip CTE names and bodies until reaching the outer operation.
      if (withClause && (word === "select" || word === "insert")) return false;
      if (!operations.has(word.toUpperCase())) continue;
      if (word !== "update" || settings?.confirmUnfilteredUpdatesOnly !== true) return true;
      update = true;
    }
    return update;
  };
  // The safety lexer keeps literals and quoted identifiers opaque, and the
  // statement splitter additionally handles dialect delimiters such as GO.
  const check = (input: string) => sqlSafetyText(input, databaseType, true).split(";").some(needsConfirmation);
  return check(sql) || splitSqlStatementRanges(sql, databaseType).some((range) => range.sql !== sql && check(range.sql));
}
