import { tokenIsIdentifier, tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { classifySqlRisk } from "@/lib/sql/sqlRisk";
import { executableStatementRanges } from "@/lib/sql/sqlStatementRanges";

function startsSettingsClause(tokens: readonly SqlSemanticToken[], index: number): boolean {
  if (tokens[index]?.normalized !== "settings" || !tokenIsIdentifier(tokens[index + 1])) return false;
  let afterName = index + 2;
  while (tokens[afterName]?.text === "." && tokenIsIdentifier(tokens[afterName + 1])) {
    afterName += 2;
  }
  const separator = tokens[afterName]?.text;
  // ClickHouse accepts qualified setting names and shorthand boolean settings.
  return separator === undefined || separator === "=" || separator === ",";
}

/** Resolve the original statement rather than the limited SQL for the current page. */
export function clickHouseResultFilterSource(sql: string): string | undefined {
  const statements = executableStatementRanges(sql, "clickhouse");
  if (statements.length !== 1) return undefined;

  const source = statements[0]!.sql.trim().replace(/;\s*$/u, "");
  const assessment = classifySqlRisk(source, { dialect: "clickhouse" });
  if (assessment.statements.length !== 1 || assessment.risk !== "read" || !["select", "with"].includes(assessment.statements[0]?.firstKeyword ?? "")) return undefined;

  // FORMAT and INTO belong to the outer statement, not to a derived table.
  const tokens = tokenizeSqlSemantic(source, "clickhouse", { mysqlBackslashEscape: true, squareBracketsAsDelimiters: true }).filter((token) => token.depth === 0 && token.kind !== "comment");
  const hasOutputClause = tokens.some((token, index) => {
    if (token.kind !== "word") return false;
    const next = tokens[index + 1];
    if (token.normalized === "into") return next?.normalized === "outfile";
    return token.normalized === "format" && tokens[index - 1]?.text !== "." && tokenIsIdentifier(next) && (index + 2 === tokens.length || startsSettingsClause(tokens, index + 2));
  });
  if (hasOutputClause) return undefined;

  return source;
}
