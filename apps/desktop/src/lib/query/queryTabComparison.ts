import { columnFormatterKeys } from "@/lib/dataGrid/columnFormatter";
import { dataGridColumnLayoutScopeKey, loadDataGridColumnLayout, type DataGridColumnLayoutScope } from "@/lib/dataGrid/dataGridColumnLayoutStorage";
import { uniqueDataGridColumnOrderKeys } from "@/lib/dataGrid/dataGridColumnOrder";
import { isHiddenGridColumn } from "@/lib/table/tableEditing";
import { queryResultHasAmbiguousSource } from "@/lib/tabs/tabPresentation";
import type { QueryResult, QueryTab } from "@/types/database";

export function canCompareQueryTab(tab: Pick<QueryTab, "mode" | "isExecuting" | "result" | "resultRuns" | "activeResultRunId" | "connectionId">) {
  const result = tab.result;
  if (tab.mode !== "query" || tab.isExecuting || !result?.columns.length || result.execution_error || result.server_message || result.graph_data || result.mongo_documents || result.neo4j_node_cells?.length) return false;
  // An unattributed result must not inherit display rules from the current tab.
  if (!result.sourceExecutionTarget && queryResultHasAmbiguousSource(tab)) return false;
  const run = tab.resultRuns?.find((item) => item.id === tab.activeResultRunId);
  // 旧批次没有完整执行目标时，切换连接后不能将当前网格的掩码与原连接的字段混用。
  return !!result.sourceExecutionTarget || run?.multiDbExecution?.kind === "multi-db" || !run?.connectionId || run.connectionId === tab.connectionId;
}

export function comparableQueryColumns(result: QueryResult, tab: Pick<QueryTab, "querySourceColumns" | "queryDisplaySourceColumns" | "tableMeta">, scope: Pick<DataGridColumnLayoutScope, "database" | "schema" | "databaseType" | "sql"> & { connectionId: string }, masks: ReadonlySet<string>) {
  const hidden = new Set(result.hidden_column_indexes);
  const keys = uniqueDataGridColumnOrderKeys(result.columns, tab.querySourceColumns);
  const layout = { ...scope, context: "results", columns: result.columns, sourceColumns: tab.querySourceColumns, tableName: tab.tableMeta?.tableName, tableSchema: tab.tableMeta?.schema };
  // 比较只读取当前布局，旧版布局和结果快照依次作为回退，不触发布局迁移。
  const stored = loadDataGridColumnLayout(dataGridColumnLayoutScopeKey(layout), keys) ?? loadDataGridColumnLayout(dataGridColumnLayoutScopeKey(layout, true), keys);
  const hiddenKeys = new Set(stored?.hiddenKeys ?? result.local_hidden_column_keys);
  for (const cells of [result.large_value_cells, result.spatial_columns, result.raw_blob_cells, result.raw_key_cells]) {
    for (const cell of cells ?? []) hidden.add(cell.column_index);
  }
  const positions = new Map<string, number>();
  const seen = new Set<string>();
  result.columns.forEach((name, index) => {
    if (seen.has(name)) {
      positions.delete(name);
      return;
    }
    seen.add(name);
    if (hidden.has(index) || hiddenKeys.has(keys[index]!) || !name.trim() || isHiddenGridColumn(scope.databaseType, name, tab.tableMeta?.primaryKeys ?? [], tab.tableMeta?.tableType)) return;
    if (masks.size) {
      // 有脱敏规则时不比较来源不明的表达式。单表查询还须识别按别名保存的旧规则。
      const displaySource = tab.queryDisplaySourceColumns?.[index];
      const sourceColumn = tab.querySourceColumns?.[index];
      if (!displaySource?.sourceColumn && !sourceColumn) return;
      const candidates = columnFormatterKeys({ ...scope, resultColumn: name, sourceColumn, displaySource, tableMeta: tab.tableMeta });
      if (!candidates.length || candidates.some((key) => masks.has(key))) return;
    }
    positions.set(name, index);
  });
  return positions;
}

export function compareLoadedRows(left: QueryResult, right: QueryResult, leftIndexes: number[], rightIndexes: number[]) {
  // 仅在用户确认后建立一次索引。行数、单元格和字符串总量分别限制，避免宽表和长文本阻塞界面。
  const total = left.rows.length + right.rows.length;
  if (!leftIndexes.length || leftIndexes.length !== rightIndexes.length || total > 100_000 || total * leftIndexes.length > 200_000) return undefined;
  let remaining = 8 * 1024 * 1024;
  const counts = new Map<string, number>();
  let matched = 0;
  for (const [result, indexes, source] of [
    [left, leftIndexes, true],
    [right, rightIndexes, false],
  ] as const) {
    for (const row of result.rows) {
      const values = [];
      for (const index of indexes) {
        const value = row[index];
        if (typeof value === "string") {
          remaining -= value.length;
          if (remaining < 0) return undefined;
        } else if (typeof value === "number") {
          if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) return undefined;
        } else if (value !== null && typeof value !== "boolean") return undefined;
        values.push(value);
      }
      // 使用带类型的完整元组计数，避免拼接分隔符冲突或将重复行折叠为一行。
      const key = JSON.stringify(values);
      const count = counts.get(key) ?? 0;
      if (source) counts.set(key, count + 1);
      else if (count > 0) {
        matched++;
        counts.set(key, count - 1);
      }
    }
  }
  return { matched, leftOnly: left.rows.length - matched, rightOnly: right.rows.length - matched };
}
