import type { ColumnInfo, DatabaseType } from "@/types/database";
import { createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import type { BuildSingleColumnAlterSqlOptions, TableStructureChangeSql } from "@/lib/table/tableStructureEditorSql";
import { joinSqlStatementsForScript } from "@/lib/sql/sqlBatchScript";

export interface ResolveDataGridAlterTargetColumnsOptions {
  contextHeaderColumn: string | null;
  contextHeaderColumnIndex: number | null;
  contextHeaderVisibleColIdx: number | null;
  selectedVisibleColumnIndexes: ReadonlySet<number>;
  visibleColumnIndexes: readonly number[];
  resultColumns: readonly string[];
  sourceColumns?: readonly (string | undefined)[];
  tableColumns?: readonly ColumnInfo[];
}

export interface BuildDataGridCopyAlterSqlOptionsInput {
  operation?: "alter" | "add";
  columns: readonly ColumnInfo[];
  databaseType?: DatabaseType;
  driverProfile?: string | null;
  identifierQuote?: string;
  schema?: string;
  tableName: string;
}

export interface BuildDataGridMultiColumnAlterSqlInput extends BuildDataGridCopyAlterSqlOptionsInput {
  buildSingleColumnAlterSql: (options: BuildSingleColumnAlterSqlOptions) => Promise<TableStructureChangeSql>;
  emptySqlErrorMessage: string;
}

export interface BuiltDataGridAlterSql {
  sql: string;
  statements: string[];
  warnings: string[];
}

const ALTER_PREVIEW_PREFIX = "ddl-alter-preview:";

/**
 * Resolves the table columns targeted by a column-header "Copy as SQL ALTER" action.
 *
 * When the right-clicked header is part of a multi-column selection, all selected
 * columns are returned in visual left-to-right order; otherwise only the clicked
 * column is targeted. Columns missing from `tableColumns` (e.g. computed expressions)
 * are skipped, and duplicate mappings to the same physical column are deduplicated.
 */
export function resolveDataGridAlterTargetColumns(options: ResolveDataGridAlterTargetColumnsOptions): ColumnInfo[] {
  if (!options.contextHeaderColumn || !options.tableColumns?.length) return [];

  const byExactName = new Map<string, ColumnInfo>();
  const byLowerName = new Map<string, ColumnInfo | null>();
  for (const column of options.tableColumns) {
    if (!byExactName.has(column.name)) byExactName.set(column.name, column);
    const lower = column.name.toLowerCase();
    // Case-sensitive engines can have multiple physical columns with the same folded name.
    byLowerName.set(lower, byLowerName.has(lower) ? null : column);
  }
  const findColumn = (name: string | undefined): ColumnInfo | undefined => {
    if (!name) return undefined;
    return byExactName.get(name) ?? byLowerName.get(name.toLowerCase()) ?? undefined;
  };

  const hasMultiSelectionOnContext = options.contextHeaderVisibleColIdx !== null && options.selectedVisibleColumnIndexes.has(options.contextHeaderVisibleColIdx) && options.selectedVisibleColumnIndexes.size > 1;

  const targetActualIndexes: number[] = [];
  if (hasMultiSelectionOnContext) {
    for (const visibleIndex of [...options.selectedVisibleColumnIndexes].sort((a, b) => a - b)) {
      const actualIndex = options.visibleColumnIndexes[visibleIndex];
      if (actualIndex !== undefined) targetActualIndexes.push(actualIndex);
    }
  } else if (options.contextHeaderVisibleColIdx !== null) {
    const actualIndex = options.visibleColumnIndexes[options.contextHeaderVisibleColIdx];
    if (actualIndex !== undefined) targetActualIndexes.push(actualIndex);
    else if (options.contextHeaderColumnIndex !== null) targetActualIndexes.push(options.contextHeaderColumnIndex);
  } else if (options.contextHeaderColumnIndex !== null) {
    targetActualIndexes.push(options.contextHeaderColumnIndex);
  }

  if (targetActualIndexes.length === 0) {
    const fallback = findColumn(options.contextHeaderColumn);
    return fallback ? [fallback] : [];
  }

  const alignedSourceColumns = options.sourceColumns && options.sourceColumns.length === options.resultColumns.length ? options.sourceColumns : undefined;
  const seen = new Set<ColumnInfo>();
  const targets: ColumnInfo[] = [];

  for (const actualIndex of targetActualIndexes) {
    let columnName: string | undefined;
    if (alignedSourceColumns && actualIndex >= 0 && actualIndex < alignedSourceColumns.length) {
      columnName = alignedSourceColumns[actualIndex];
    } else if (actualIndex >= 0 && actualIndex < options.resultColumns.length) {
      columnName = options.resultColumns[actualIndex];
    } else if (!hasMultiSelectionOnContext) {
      columnName = options.contextHeaderColumn;
    }

    const columnInfo = findColumn(columnName);
    if (columnInfo && !seen.has(columnInfo)) {
      seen.add(columnInfo);
      targets.push(columnInfo);
    }
  }

  return targets;
}

export function buildDataGridCopyAlterSqlOptions(options: BuildDataGridCopyAlterSqlOptionsInput): BuildSingleColumnAlterSqlOptions[] {
  return createColumnDrafts([...options.columns], options.databaseType).map((draft, index) => {
    const columnInfo = options.columns[index]!;
    const preview = {
      databaseType: options.databaseType,
      driverProfile: options.driverProfile,
      ...(options.identifierQuote !== undefined ? { identifierQuote: options.identifierQuote } : {}),
      schema: options.schema,
      tableName: options.tableName,
    };
    // As with ADD, keep the actual metadata when the builder must distinguish
    // an existing AUTO_INCREMENT (possibly on a unique key) from a new one.
    if (options.operation === "add") return { ...preview, column: { ...draft, id: `ddl-preview:${draft.id}` } };
    if (options.databaseType === "kingbase" && columnInfo.extra?.trim().toLowerCase() === "auto_increment") {
      return { ...preview, column: { ...draft, id: ALTER_PREVIEW_PREFIX + draft.id } };
    }
    // Force a diff against every column attribute so the dialect SQL builder emits a full ALTER statement.
    const original = { ...columnInfo, data_type: "", is_nullable: !columnInfo.is_nullable, column_default: null, comment: null, extra: null };
    return { ...preview, column: { ...draft, original } };
  });
}

export async function buildDataGridMultiColumnAlterSql(options: BuildDataGridMultiColumnAlterSqlInput): Promise<BuiltDataGridAlterSql> {
  if (options.columns.length === 0) {
    throw new Error(options.emptySqlErrorMessage);
  }

  const requests = buildDataGridCopyAlterSqlOptions(options);
  const results = await Promise.all(requests.map((request) => options.buildSingleColumnAlterSql(request)));
  if (results.some((result, index) => (options.operation === "add" || requests[index]!.column.id.startsWith(ALTER_PREVIEW_PREFIX)) && !result.statements.some((statement) => statement.trim()))) {
    throw new Error(results.flatMap((result) => result.warnings).join("\n") || options.emptySqlErrorMessage);
  }
  const statements = results.flatMap((result) => result.statements).filter((statement) => statement.trim().length > 0);
  const warnings = results.flatMap((result) => result.warnings);
  const sql = joinSqlStatementsForScript(statements, options.databaseType);
  if (!sql) {
    throw new Error(options.emptySqlErrorMessage);
  }
  return { sql, statements, warnings };
}
