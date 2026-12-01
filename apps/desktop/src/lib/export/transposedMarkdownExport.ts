/**
 * Transposed ("wide table") Markdown export used by the grid's transpose view.
 *
 * The grid can show one record per column with the field list down the rows.
 * Exporting that view must produce the same shape instead of the regular
 * record-per-row table, otherwise the file no longer matches what the user
 * sees. Optionally a "field comment" column is inserted so wide tables stay
 * readable when the field names alone are cryptic.
 */

export interface TransposedMarkdownColumnLabels {
  field: string;
  comment: string;
  data: string;
}

export type TransposedMarkdownNameMode = "alias" | "description";

export interface TransposedMarkdownDialogOptions {
  includeComment: boolean;
  nameMode: TransposedMarkdownNameMode;
}

export interface TransposedMarkdownExportOptions {
  labels: TransposedMarkdownColumnLabels;
  /** Insert the field-comment column between the field name and the values. */
  includeComment?: boolean;
  /**
   * Which label leads the field name column when the query aliased a column:
   * the query alias (default) or the base column description.
   */
  nameMode?: TransposedMarkdownNameMode;
}

export interface TransposedMarkdownExportResult {
  markdown: string;
  recordCount: number;
}

/** Backslashes double first; pipes and line breaks then become table-safe. */
function escapeMarkdownWideCell(value: unknown, emptyWhenNull = false): string {
  if (value === null || value === undefined) return emptyWhenNull ? "" : "NULL";
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "<br>")
    .replace(/\|/g, "\\|");
}

export function formatTransposedMarkdown(columns: readonly string[], comments: readonly (string | null | undefined)[] | undefined, rows: readonly (readonly unknown[])[], options: TransposedMarkdownExportOptions): TransposedMarkdownExportResult {
  const { labels, includeComment = false, nameMode = "alias" } = options;
  const recordCount = rows.length;
  const hasComments = includeComment && recordCount > 0;
  const valueHeaders = Array.from({ length: recordCount }, (_, index) => (recordCount > 1 ? `${labels.data} ${index + 1}` : labels.data));
  const header = [labels.field, ...(hasComments ? [labels.comment] : []), ...valueHeaders];
  const lines = [`| ${header.map((cell) => escapeMarkdownWideCell(cell, true)).join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`];

  columns.forEach((column, columnIndex) => {
    const comment = comments?.[columnIndex] ?? "";
    const descriptionFirst = nameMode === "description" && !!comment.trim();
    const nameCell = descriptionFirst ? comment : column;
    const cells = [escapeMarkdownWideCell(nameCell, true)];
    if (hasComments) {
      // The description column only repeats the alias when the two differ.
      const secondary = descriptionFirst ? (column.trim() && column.trim() !== comment.trim() ? column : "") : comment;
      cells.push(escapeMarkdownWideCell(secondary, true));
    }
    for (const row of rows) cells.push(escapeMarkdownWideCell(row[columnIndex]));
    lines.push(`| ${cells.join(" | ")} |`);
  });

  return { markdown: `${lines.join("\n")}\n`, recordCount };
}
