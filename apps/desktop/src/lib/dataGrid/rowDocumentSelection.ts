export const maxDocumentRows = 100;

export interface RowDocumentSource {
  columns: string[];
  rows: (string | null | undefined)[][];
}

export function selectedRowDocument<T extends { isDraft?: boolean; isDeleted?: boolean }>(
  rowIds: number[],
  indexes: number[],
  columns: string[],
  position: (id: number) => number,
  itemAt: (index: number) => T | undefined,
  value: (item: T, column: number) => string | null | undefined,
): RowDocumentSource | undefined {
  if (!rowIds.length || rowIds.length > maxDocumentRows || !indexes.length || indexes.length * rowIds.length > 10_000) return;
  const positions = rowIds.map(position).sort((a, b) => a - b);
  const rows: RowDocumentSource["rows"] = [];
  for (const index of positions) {
    if (index < 0) return;
    const item = itemAt(index);
    if (!item || item.isDraft || item.isDeleted) return;
    rows.push(indexes.map((column) => value(item, column)));
  }
  return { columns: indexes.map((index) => columns[index]!), rows };
}
