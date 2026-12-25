import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import { classifySqlRisk } from "@/lib/sql/sqlRisk";
import { executableStatementRanges } from "@/lib/sql/sqlStatementRanges";

/** Resolve the original statement rather than the limited SQL for the current page. */
export function clickHouseResultFilterSource(sql: string): string | undefined {
  const statements = executableStatementRanges(sql, "clickhouse");
  if (statements.length !== 1) return undefined;

  const source = statements[0]!.sql.trim().replace(/;\s*$/u, "");
  const assessment = classifySqlRisk(source, { dialect: "clickhouse" });
  if (assessment.statements.length !== 1 || assessment.risk !== "read" || !["select", "with"].includes(assessment.statements[0]?.firstKeyword ?? "")) return undefined;

  // FORMAT and INTO belong to the outer statement, not to a derived table.
  const tokens = tokenizeSqlSemantic(source, "clickhouse").filter((token) => token.depth === 0 && token.kind !== "comment");
  const hasOutputClause = tokens.some((token, index) => {
    if (token.kind !== "word") return false;
    const next = tokens[index + 1];
    if (token.normalized === "into") return next?.normalized === "outfile";
    return token.normalized === "format" && (next?.kind === "word" || next?.kind === "quoted_identifier") && (index + 2 === tokens.length || tokens[index + 2]?.normalized === "settings");
  });
  if (hasOutputClause) return undefined;

  return source;
}
