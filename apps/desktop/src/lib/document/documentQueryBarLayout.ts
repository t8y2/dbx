import { clampSearchSplitWidth } from "@/lib/dataGrid/dataGridSearchSplit";

export const DOCUMENT_QUERY_DEFAULT_SPLIT_RATIO = 0.65;
export const DOCUMENT_QUERY_MIN_PANE_WIDTH = 120;
export const DOCUMENT_QUERY_INPUT_MIN_HEIGHT = 20;
export const DOCUMENT_QUERY_INPUT_AUTO_MAX_HEIGHT = 220;
export const DOCUMENT_QUERY_INPUT_MANUAL_MIN_HEIGHT = 24;
export const DOCUMENT_QUERY_INPUT_MANUAL_MAX_HEIGHT = 360;

export function clampDocumentQuerySplitWidth({ containerWidth, desiredWidth, defaultRatio = DOCUMENT_QUERY_DEFAULT_SPLIT_RATIO }: { containerWidth: number; desiredWidth?: number; defaultRatio?: number }): number {
  if (containerWidth <= 0) return 0;
  if (containerWidth <= DOCUMENT_QUERY_MIN_PANE_WIDTH * 2) {
    return clampSearchSplitWidth({ containerWidth, desiredWidth, defaultRatio: 0.5 });
  }
  const fallback = containerWidth * defaultRatio;
  const min = DOCUMENT_QUERY_MIN_PANE_WIDTH;
  const max = containerWidth - DOCUMENT_QUERY_MIN_PANE_WIDTH;
  return Math.min(Math.max(desiredWidth ?? fallback, min), max);
}

export function clampDocumentQueryManualHeight(height: number): number {
  if (!Number.isFinite(height)) return DOCUMENT_QUERY_INPUT_MANUAL_MIN_HEIGHT;
  return Math.min(Math.max(Math.round(height), DOCUMENT_QUERY_INPUT_MANUAL_MIN_HEIGHT), DOCUMENT_QUERY_INPUT_MANUAL_MAX_HEIGHT);
}

export function resolveDocumentQueryInputHeight(scrollHeight: number, manualHeight: number | null): number {
  if (manualHeight !== null) {
    return clampDocumentQueryManualHeight(manualHeight);
  }
  return Math.min(Math.max(scrollHeight, DOCUMENT_QUERY_INPUT_MIN_HEIGHT), DOCUMENT_QUERY_INPUT_AUTO_MAX_HEIGHT);
}
