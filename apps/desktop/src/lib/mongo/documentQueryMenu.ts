import { getDataGridConditionSuggestionPosition, fieldMenuWidth, CONDITION_SUGGESTION_MAX_WIDTH, type DataGridConditionSuggestionRect } from "@/lib/dataGrid/dataGridConditionSuggestionPosition";
import type { MongoCompletionItem } from "./mongoCompletion";

export function documentQueryMenuDetail(item: MongoCompletionItem) {
  return item.type === "column" ? item.detail?.replace(/^observed field(?: · |$)/, "") : item.detail;
}

export function documentQueryMenuPosition(rect: DataGridConditionSuggestionRect, viewportWidth: number, items: readonly MongoCompletionItem[]) {
  // Allow for the glyph, keycap, gaps, scrollbar and a short type hint.
  return getDataGridConditionSuggestionPosition(rect, {
    viewportWidth,
    preferredWidth: fieldMenuWidth(
      items.map((item) => ({ value: item.label })),
      7.5,
      160,
    ),
    maxWidth: CONDITION_SUGGESTION_MAX_WIDTH,
  });
}
