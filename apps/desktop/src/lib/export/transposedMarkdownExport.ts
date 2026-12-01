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

export interface TransposedMarkdownExportOptions {
  labels: TransposedMarkdownColumnLabels;
  /** Insert the field-comment column between the field name and the values. */
  includeComment?: boolean;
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
  const { labels, includeComment = false } = options;
  const recordCount = rows.length;
  const hasComments = includeComment && recordCount > 0;
  const valueHeaders = Array.from({ length: recordCount }, (_, index) => (recordCount > 1 ? `${labels.data} ${index + 1}` : labels.data));
  const header = [labels.field, ...(hasComments ? [labels.comment] : []), ...valueHeaders];
  const lines = [`| ${header.map((cell) => escapeMarkdownWideCell(cell, true)).join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`];

  columns.forEach((column, columnIndex) => {
    const cells = [escapeMarkdownWideCell(column, true)];
    if (hasComments) cells.push(escapeMarkdownWideCell(comments?.[columnIndex] ?? "", true));
    for (const row of rows) cells.push(escapeMarkdownWideCell(row[columnIndex]));
    lines.push(`| ${cells.join(" | ")} |`);
  });

  return { markdown: `${lines.join("\n")}\n`, recordCount };
}
