import * as api from "@/lib/backend/api";
import { classifySqlRisk, isSqlRiskMutation } from "@/lib/sql/sqlRisk";
import { classifyRedisCommandSafety } from "@/lib/redis/redisCommandSafety";
import { isRedisCommentLine } from "@/lib/redis/redisCommandTokenizer";
import type { DatabaseType } from "@/types/database";

/** `NOT_REPEATED` of crates/dbx-sql-core/src/sql_risk.rs. */
export const STATEMENT_NOT_REPEATED = "This statement changes data. It is not run again for another page, order, count or export.";

/** Whether running the SQL once more could change something once more. The core decides for SQL. */
export async function repeatingChangesData(sql: string, databaseType: DatabaseType | undefined): Promise<boolean> {
  if (databaseType === "mongodb") return isSqlRiskMutation(classifySqlRisk(sql, { dialect: databaseType }).risk);
  if (databaseType === "redis") {
    return sql
      .split("\n")
      .map((line) => line.trim())
      .some((line) => line && !isRedisCommentLine(line) && classifyRedisCommandSafety(line) !== "allowed");
  }
  const plan = await api.prepareQueryPaginationExecutionPlan({ sql, queryBaseSql: sql, databaseType, pagination: { limit: 1, offset: 0 }, useAgentCursor: false });
  return plan.changesData === true;
}
