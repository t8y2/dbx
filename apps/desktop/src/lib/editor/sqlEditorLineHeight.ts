export const SQL_EDITOR_LINE_HEIGHT_CSS_VAR = "--dbx-sql-editor-line-height";
export const DEFAULT_SQL_EDITOR_LINE_HEIGHT = 1.6;
export const MIN_SQL_EDITOR_LINE_HEIGHT = 1.2;
export const MAX_SQL_EDITOR_LINE_HEIGHT = 2.4;

export function normalizeSqlEditorLineHeight(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SQL_EDITOR_LINE_HEIGHT;
  return Math.min(MAX_SQL_EDITOR_LINE_HEIGHT, Math.max(MIN_SQL_EDITOR_LINE_HEIGHT, Math.round(value * 10) / 10));
}
