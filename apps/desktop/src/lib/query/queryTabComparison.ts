import { uniqueDataGridColumnOrderKeys } from "@/lib/dataGrid/dataGridColumnOrder";
import type { QueryResult } from "@/types/database";

export function comparableQueryColumns(result: QueryResult, sources: readonly (string | undefined)[] | undefined, masked: ReadonlySet<number>) {
  const hidden = new Set(result.hidden_column_indexes);
  const hiddenKeys = new Set(result.local_hidden_column_keys);
  const keys = uniqueDataGridColumnOrderKeys(result.columns, sources);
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
    if (!hidden.has(index) && !masked.has(index) && !hiddenKeys.has(keys[index]!) && name.trim()) positions.set(name, index);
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
