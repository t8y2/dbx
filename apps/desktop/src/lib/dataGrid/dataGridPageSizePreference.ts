import { normalizeResultPageSize } from "@/lib/dataGrid/paginationPageSize";
import { effectiveQueryResultMaxRows } from "@/lib/dataGrid/queryResultRowLimit";
import { tableOpenPageLimit } from "@/lib/table/tableOpenPageLimit";

export type DataGridPageSizePreference = "results" | "table-open";

type DataGridContext = "results" | "table-data" | undefined;
type DataGridPageSizeSettings = {
  pageSize: unknown;
  tableOpenPageSize: unknown;
};

export interface DataGridQueryResultRowLimitSettings {
  queryResultMaxRowsEnabled?: boolean;
  queryResultMaxRows?: unknown;
}

export function resolveDataGridPageSizePreference(context: DataGridContext, preference?: DataGridPageSizePreference): DataGridPageSizePreference {
  return preference ?? (context === "table-data" ? "table-open" : "results");
}

export function preferredDataGridPageSize(settings: DataGridPageSizeSettings, preference: DataGridPageSizePreference, pageLimit?: number): number {
  return preference === "table-open" ? normalizeResultPageSize(pageLimit ?? tableOpenPageLimit(settings.tableOpenPageSize)) : normalizeResultPageSize(settings.pageSize);
}

export function dataGridPageSizeSettingsPatch(preference: DataGridPageSizePreference, value: unknown, rowLimit?: DataGridQueryResultRowLimitSettings): { pageSize: number; queryResultMaxRows?: number } | { tableOpenPageSize: number } {
  const normalized = normalizeResultPageSize(value);
  if (preference === "table-open") return { tableOpenPageSize: normalized };
  const currentMaxRows = rowLimit ? effectiveQueryResultMaxRows(rowLimit.queryResultMaxRowsEnabled, rowLimit.queryResultMaxRows) : undefined;
  if (currentMaxRows !== undefined && normalized > currentMaxRows) {
    return { pageSize: normalized, queryResultMaxRows: normalized };
  }
  return { pageSize: normalized };
}
