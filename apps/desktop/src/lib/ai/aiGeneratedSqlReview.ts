import type { ConnectionConfig } from "@/types/database";
import { quickConnectionOpenTarget } from "@/lib/connection/connectionOpenTarget";
import { supportsConnectionQueryActions, supportsSqlFileExecution } from "@/lib/database/databaseFeatureSupport";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { isSqlAiCodeLanguage, normalizeAiCodeLanguage, parseAiMessage } from "./aiMessageRender";

export function supportsGeneratedSqlReview(connection: ConnectionConfig | undefined): boolean {
  if (!connection || quickConnectionOpenTarget(connection).kind !== "query") return false;
  const dialect = effectiveDatabaseTypeForConnection(connection) ?? connection.db_type;
  return supportsConnectionQueryActions(dialect) && supportsSqlFileExecution(dialect) && dialect !== "neo4j" && dialect !== "nebula";
}

type ReviewEvent = { type: string; tool_call_id?: string; tool_name?: string; is_error?: boolean };

// 对齐普通 SQL 问答的只读工具，只接受已成对完成的调用，不把中间步骤当成回答。
const askTools = new Set(["get_current_time", "list_databases", "list_tables", "get_columns"]);

export function completedReviewSql(content: string, events: readonly ReviewEvent[]): string[] {
  if (!events.some((event) => event.type === "agent_end")) return [];
  const pending = new Map<string, string>();
  for (const event of events) {
    if (event.type === "error" || event.type === "output_truncated" || event.type === "write_sql_confirmation_required" || event.type === "production_write_blocked") return [];
    if (!event.type.startsWith("tool_")) continue;
    const { tool_call_id: id, tool_name: name } = event;
    if (!id || !name || !askTools.has(name)) return [];
    if (event.type === "tool_call_start" && !pending.has(id)) pending.set(id, name);
    else if (event.type === "tool_call_end" && event.is_error === false && pending.get(id) === name) pending.delete(id);
    else return [];
  }
  if (pending.size) return [];
  const blocks = parseAiMessage(content).filter((block) => block.type === "code" && isSqlAiCodeLanguage(normalizeAiCodeLanguage(block.lang)));
  if (blocks.some((block) => !block.closed)) return [];
  return blocks.map((block) => block.content);
}
