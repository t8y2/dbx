import type { DatabaseType, QueryResult } from "@/types/database";
import { classifySqlRisk } from "@/lib/sql/sqlRisk";
import { executableStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import { clickHouseResultFilterSource } from "./clickHouseResultFilterSql";

export function resultFilterDraftSource(result: QueryResult, dialect: DatabaseType | undefined): string | undefined {
  if (!dialect || !result.sourceStatement || result.sourceStatementAmbiguous || result.sourcePreamble || result.execution_error || result.server_message) return undefined;
  // 外层 WHERE 只能按结果列名引用，不能从同名列猜测来源表或改写原投影。
  const names = result.columns.map((name) => name.trim().toLowerCase());
  if (names.includes("") || new Set(names).size !== names.length) return undefined;
  if (dialect === "clickhouse") return clickHouseResultFilterSource(result.sourceStatement);
  if (!["mysql", "postgres", "sqlite", "duckdb", "oracle", "sqlserver"].includes(dialect)) return undefined;

  const statements = executableStatementRanges(result.sourceStatement, dialect);
  if (statements.length !== 1) return undefined;
  const source = statements[0]!.sql.trim().replace(/;\s*$/u, "");
  const assessment = classifySqlRisk(source, { dialect });
  if (assessment.statements.length !== 1 || assessment.risk !== "read" || !["select", "with"].includes(assessment.statements[0]?.firstKeyword ?? "")) return undefined;
  // SQL Server 不能直接嵌套 CTE 或普通 ORDER BY，保留原查询而不猜测改写方式。
  if (dialect === "sqlserver" && assessment.statements[0]?.firstKeyword === "with") return undefined;
  const tokens = tokenizeSqlSemantic(source, dialect);
  if (tokens.some((token) => token.depth === 0 && token.kind === "word" && (token.normalized === "into" || (dialect === "sqlserver" && ["order", "option", "for"].includes(token.normalized))))) return undefined;
  return source;
}

export function resultFilterDraftSql(source: string, conditions: (string | undefined)[]): string | undefined {
  if (!conditions.length || conditions.some((condition) => !condition?.trim())) return undefined;
  // 保持别名、聚合、排序和用户原有的 LIMIT 在内层，外层只筛选已经投影的结果。
  return `SELECT * FROM (\n${source}\n) dbx_filtered_result\nWHERE ${conditions.map((condition) => `(${condition})`).join("\n  AND ")}`;
}
