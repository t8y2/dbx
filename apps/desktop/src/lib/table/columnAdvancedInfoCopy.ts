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
  primaryKeyYes: string;
  primaryKeyNo: string;
}

/**
 * Clipboard TSV shared by the object-browser field tab and the structure
 * editor's field rows. The first six columns keep their historical order and
 * values, including the English `YES`/`NO` nullable cells, so existing
 * exports stay byte-for-byte compatible. The appended length/precision cell
 * is dialect formatted text, and the primary-key column uses the localized
 * yes/no labels (for example 是/否 in Chinese).
 */
export function buildAdvancedColumnInfoCopyText(rows: readonly AdvancedColumnInfoCopyRow[], labels: AdvancedColumnInfoCopyLabels): string {
  if (rows.length === 0) return "";
  const headers = [labels.index, labels.name, labels.type, labels.nullable, labels.defaultValue, labels.comment, labels.lengthPrecision, labels.primaryKey];
  const lines = rows.map((row) => {
    const cells = [String(row.index), row.name, row.type, row.nullable ? "YES" : "NO", row.defaultValue, row.comment ?? "", row.lengthPrecision, row.primaryKey ? labels.primaryKeyYes : labels.primaryKeyNo];
    return cells.map(encodeSpreadsheetTsvCell).join("\t");
  });
  return [headers.map(encodeSpreadsheetTsvCell).join("\t"), ...lines].join("\n");
}
