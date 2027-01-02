import { encodeSpreadsheetTsvCell } from "@/lib/common/spreadsheetTsv";

/** Historical advanced-metadata cells kept in English `YES`/`NO` for backward compatibility. */
const LEGACY_NULLABLE_YES = "YES";
const LEGACY_NULLABLE_NO = "NO";
/** Raw shortcut spec rendered by CustomContextMenu via shortcutDisplayKeys(). */
export const ADVANCED_COLUMN_COPY_SHORTCUT = "Mod+Shift+C";

export interface AdvancedColumnInfoCopyRow {
  /**
   * One-based position in the source tab's displayed list: the grid's draft
   * row number in the structure editor, or the sorted/filtered table-info
   * display position in the object browser. Preserved as-is for partial
   * selections, so numbers may be non-contiguous and follow the visible list
   * order; they are not renumbered or normalized to the underlying table order.
   */
  index: number;
  name: string;
  /** Displayed column type, already formatted by the current dialect. */
  type: string;
  /** Historical nullable cell; rendered as English `YES`/`NO`, not localized. */
  nullable: boolean;
  /** Already-formatted default value, including the caller's absent-value placeholder. */
  defaultValue: string;
  comment?: string | null;
  /** Dialect length/precision value, such as `30 BYTE` or `10,2`; empty when the type has no parameters. */
  lengthPrecision: string;
  /** Rendered with the localized `primaryKeyYes`/`primaryKeyNo` labels, unlike `nullable`. */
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

/** Build the shared column labels from the active translator. */
export function advancedColumnInfoCopyLabels(translate: (key: string) => string): AdvancedColumnInfoCopyLabels {
  return {
    index: "#",
    name: translate("grid.columnName"),
    type: translate("grid.columnType"),
    nullable: translate("grid.tableInfoNullable"),
    defaultValue: translate("structureEditor.defaultValue"),
    comment: translate("grid.columnComment"),
    lengthPrecision: translate("structureEditor.lengthPrecision"),
    primaryKey: translate("structureEditor.primaryKey"),
    primaryKeyYes: translate("structureEditor.yes"),
    primaryKeyNo: translate("structureEditor.no"),
  };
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
    const cells = [String(row.index), row.name, row.type, row.nullable ? LEGACY_NULLABLE_YES : LEGACY_NULLABLE_NO, row.defaultValue, row.comment ?? "", row.lengthPrecision, row.primaryKey ? labels.primaryKeyYes : labels.primaryKeyNo];
    return cells.map(encodeSpreadsheetTsvCell).join("\t");
  });
  return [headers.map(encodeSpreadsheetTsvCell).join("\t"), ...lines].join("\n");
}

/** Shared entry point for both tabs: row building stays in callers, labels/TSV formatting live here. */
export function buildAdvancedColumnInfoCopyTextForColumns(rows: readonly AdvancedColumnInfoCopyRow[], translate: (key: string) => string): string {
  return buildAdvancedColumnInfoCopyText(rows, advancedColumnInfoCopyLabels(translate));
}
