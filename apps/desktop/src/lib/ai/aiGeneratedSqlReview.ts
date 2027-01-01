import { isSqlAiCodeLanguage, normalizeAiCodeLanguage, parseAiMessage } from "./aiMessageRender";

export function completedReviewSql(content: string, events: readonly { type: string }[]): string[] {
  if (!events.some((event) => event.type === "agent_end") || events.some((event) => event.type === "error" || event.type === "output_truncated" || event.type === "write_sql_confirmation_required" || event.type.startsWith("tool_"))) return [];
  const blocks = parseAiMessage(content).filter((block) => block.type === "code" && isSqlAiCodeLanguage(normalizeAiCodeLanguage(block.lang)));
  if (blocks.some((block) => !block.closed)) return [];
  return blocks.map((block) => block.content);
}
