import { encodeSpreadsheetTsvCell } from "@/lib/common/spreadsheetTsv";

export interface AdvancedColumnInfoCopyRow {
  /** One-based position in the currently displayed column list. */
  index: number;
  name: string;
  /** Displayed column type, already formatted by the current dialect. */
  type: string;
  nullable: boolean;
  defaultValue: string;
  comment?: string | null;
  /** Dialect length/precision value, such as `30 BYTE` or `10,2`; empty when the type has no parameters. */
  lengthPrecision: string;
  primaryKey: boolean;
}

export interface AdvancedColumnInfoCopyLabels {
  index: string;
  name: string;
  type: string;
  nullable: string;
  defaultValue: string;
  comment: string;
  lengthPrecision: string;
  primaryKey: string;
  yes: string;
  no: string;
}

/**
 * Clipboard TSV shared by the object-browser field tab and the structure
 * editor's field rows. The first six columns keep their historical order and
 * values; length/precision and primary key are appended.
 */
export function buildAdvancedColumnInfoCopyText(rows: readonly AdvancedColumnInfoCopyRow[], labels: AdvancedColumnInfoCopyLabels): string {
  if (rows.length === 0) return "";
  const headers = [labels.index, labels.name, labels.type, labels.nullable, labels.defaultValue, labels.comment, labels.lengthPrecision, labels.primaryKey];
  const lines = rows.map((row) => [String(row.index), row.name, row.type, row.nullable ? "YES" : "NO", row.defaultValue, row.comment ?? "", row.lengthPrecision, row.primaryKey ? labels.yes : labels.no].map(encodeSpreadsheetTsvCell).join("\t"));
  return [headers.map(encodeSpreadsheetTsvCell).join("\t"), ...lines].join("\n");
}
