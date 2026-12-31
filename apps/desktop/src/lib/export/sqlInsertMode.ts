import { createApp } from "vue";
import SqlInsertModeDialog from "@/components/export/SqlInsertModeDialog.vue";
import i18n from "@/i18n";
import type { ManualExportMode } from "@/lib/export/manualExportQueue";
import { getDefaultExportExecutionMode } from "./exportExecutionMode";
import type { ExportReadOptions } from "./exportReadOptions";

export type SqlInsertMode = "batch" | "single";
export type SqlInsertDialect = "source" | "standard";

export interface SqlExportColumnSelection {
  sourceIndex: number;
  name: string;
  nameOccurrence: number;
}

interface SqlInsertTarget {
  tableName: string;
  schema?: string;
}

export interface SqlExportOptions extends ExportReadOptions {
  insertTarget?: SqlInsertTarget;
  insertMode: SqlInsertMode;
  includeSchema?: boolean;
  splitMaxMb?: number;
  selectedColumns?: SqlExportColumnSelection[];
  executionMode?: ManualExportMode;
}

export interface SqlExportDialogOptions {
  insertTarget?: SqlInsertTarget;
  allowSplit?: boolean;
  targetSchema?: { name?: string; included: boolean };
  columns?: SqlExportColumnSelection[];
  showExecutionMode?: boolean;
  defaultBatchSize?: number;
  tableCount?: number;
  format?: "csv" | "json" | "sql";
  advancedOpen?: boolean;
}

export const DEFAULT_SQL_INSERT_MODE: SqlInsertMode = "batch";
export const DEFAULT_SQL_INSERT_DIALECT: SqlInsertDialect = "source";

export function showSqlInsertModeDialog(options: SqlExportDialogOptions = {}): Promise<SqlExportOptions | null> {
  if (typeof document === "undefined") {
    return Promise.resolve({
      insertMode: DEFAULT_SQL_INSERT_MODE,
      ...(options.columns ? { selectedColumns: [...options.columns] } : {}),
    });
  }

  return new Promise((resolve) => {
    const container = document.createElement("div");
    document.body.append(container);
    let settled = false;
    let app: ReturnType<typeof createApp> | null = null;
    const finish = (value: SqlExportOptions | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
      app?.unmount();
      container.remove();
    };
    app = createApp(SqlInsertModeDialog, {
      open: true,
      allowSplit: options.allowSplit === true,
      targetSchema: options.targetSchema,
      columns: options.columns,
      insertTarget: options.insertTarget,
      showExecutionMode: options.showExecutionMode,
      defaultBatchSize: options.defaultBatchSize,
      tableCount: options.tableCount,
      format: options.format,
      advancedOpen: options.advancedOpen,
      initialExecutionMode: options.showExecutionMode ? getDefaultExportExecutionMode() : "immediate",
      onConfirm: (options: SqlExportOptions) => finish(options),
      onCancel: () => finish(null),
    });
    app.use(i18n);
    app.mount(container);
  });
}
