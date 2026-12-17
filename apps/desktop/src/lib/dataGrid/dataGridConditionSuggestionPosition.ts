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

export function fieldMenuWidth(labels: readonly string[], characterWidth: number, reservedWidth: number): number {
  const longest = labels.reduce((width, label) => Math.max(width, textWidthUnits(label)), 0);
  return Math.min(CONDITION_SUGGESTION_MAX_WIDTH, Math.max(360, Math.ceil(longest * characterWidth) + reservedWidth));
}

export function getDataGridConditionSuggestionPreferredWidth(suggestions: readonly DataGridConditionSuggestionContent[]): number | undefined {
  const entries = suggestions.filter((suggestion) => suggestion.kind !== "history");
  const hasComment = entries.some((suggestion) => suggestion.comment?.trim());
  if (!hasComment && !entries.some((suggestion) => suggestion.kind === "column")) return undefined;
  // 14px monospace with space for padding, scrollbar, Tab and optional comments.
  return fieldMenuWidth(
    entries.map((entry) => entry.value),
    8.5,
    hasComment ? 208 : 80,
  );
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
