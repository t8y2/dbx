export interface DataGridConditionSuggestionRect {
  left: number;
  bottom: number;
  width: number;
}

export interface DataGridConditionSuggestionPositionOptions {
  viewportWidth: number;
  minWidth?: number;
  preferredWidth?: number;
  maxWidth?: number;
  viewportMargin?: number;
  topOffset?: number;
}

export interface DataGridConditionSuggestionPosition {
  left: number;
  top: number;
  width: number;
}

export interface DataGridConditionSuggestionContent {
  value: string;
  kind: "column" | "keyword" | "history";
  comment?: string | null;
}

export const CONDITION_SUGGESTION_MAX_WIDTH = 600;

function textWidthUnits(value: string): number {
  return [...value].reduce((total, character) => total + (character.charCodeAt(0) > 0xff ? 2 : 1), 0);
}

export function fieldMenuWidth(rows: readonly Pick<DataGridConditionSuggestionContent, "value" | "comment">[], characterWidth: number, reservedWidth: number): number {
  let width = 360;
  for (const row of rows) {
    // Size each pair together. The longest comment can belong to the shortest field.
    const labelWidth = textWidthUnits(row.value) * characterWidth;
    const comment = row.comment?.trim();
    const commentWidth = comment ? 8 + textWidthUnits(comment) * 6.5 : 0;
    width = Math.max(width, reservedWidth + labelWidth + commentWidth);
    if (width >= CONDITION_SUGGESTION_MAX_WIDTH) return CONDITION_SUGGESTION_MAX_WIDTH;
  }
  return Math.ceil(width);
}

export function getDataGridConditionSuggestionPreferredWidth(suggestions: readonly DataGridConditionSuggestionContent[]): number | undefined {
  const entries = suggestions.filter((suggestion) => suggestion.kind !== "history");
  if (!entries.some((entry) => entry.kind === "column" || entry.comment?.trim())) return undefined;
  // 14px monospace with space for padding, scrollbar and Tab.
  return fieldMenuWidth(entries, 8.5, 80);
}

export function getDataGridConditionSuggestionPosition(inputRect: DataGridConditionSuggestionRect, options: DataGridConditionSuggestionPositionOptions): DataGridConditionSuggestionPosition {
  const minWidth = options.minWidth ?? 180;
  const viewportMargin = options.viewportMargin ?? 8;
  const topOffset = options.topOffset ?? 2;
  const availableWidth = Math.max(0, options.viewportWidth - viewportMargin * 2);
  const widthLimit = Math.min(availableWidth, options.maxWidth ?? availableWidth);
  const width = Math.min(Math.max(inputRect.width, minWidth, options.preferredWidth ?? 0), widthLimit);
  const maxLeft = Math.max(viewportMargin, options.viewportWidth - viewportMargin - width);
  const left = Math.min(Math.max(inputRect.left, viewportMargin), maxLeft);

  return {
    left,
    top: inputRect.bottom + topOffset,
    width,
  };
}
