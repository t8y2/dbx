import { sortDataGridRowIndexes, type DataGridSortDirection, type GridSortInput } from "@/lib/dataGrid/dataGridSort";
import { markNormalizedRowsRaw } from "./resultPayload";
import { originalResultRowOrder } from "@/lib/dataGrid/resultKeyLocator";
import type { LegacyResultSort, QueryResult, QueryTab } from "@/types/database";

export function captureLocalResultSort(tab: QueryTab): Omit<NonNullable<QueryResult["local_sort"]>, "order"> | undefined {
  const { resultSortMode, resultSortColumn: column, resultSortColumnIndex: columnIndex, resultSortDirection: direction } = tab;
  if (resultSortMode !== "local" || !column || columnIndex === undefined || !direction) return undefined;
  return { column, columnIndex, direction };
}

// Old archives stored an entire second set of rows and documents. Read that
// layout once and switch to a permutation on the next local sort.
export function clearLegacySortBaseline(owner: LegacyResultSort) {
  owner.resultLocalSortOriginalRows = undefined;
  owner.resultLocalSortOriginalLargeValueCells = undefined;
  owner.resultLocalSortOriginalRawKeyCells = undefined;
  owner.resultLocalSortOriginalMongoDocuments = undefined;
  owner.resultLocalSortOriginalMongoCopyDocuments = undefined;
}

// Appending must not move existing rows while the grid holds edit indexes.
// Preserve their source positions and extend only for rows within the cap.
export function appendLocalSortOrder(sort: QueryResult["local_sort"], count: number): QueryResult["local_sort"] {
  if (!sort || !count) return sort;
  const order = sort.order.slice();
  for (let i = 0; i < count; i++) order.push(order.length);
  return { ...sort, order };
}

function inverse(order: readonly number[]): number[] {
  const positions: number[] = [];
  positions.length = order.length;
  for (let i = 0; i < order.length; i++) positions[order[i]] = i;
  return positions;
}

function reorder(result: QueryResult, indexes: number[], sort?: QueryResult["local_sort"]): QueryResult {
  const { large_value_cells, raw_key_cells, raw_blob_cells, neo4j_node_cells, graph_data } = result;
  // One shared inverse for all sparse cell lists, allocated only if needed.
  const positions = large_value_cells?.length || raw_key_cells?.length || raw_blob_cells?.length || neo4j_node_cells?.length || graph_data?.cells.length ? inverse(indexes) : [];
  const remap = <T extends { row_index: number }>(cells?: T[]) => cells?.map((cell) => ({ ...cell, row_index: positions[cell.row_index] }));
  const parallel = <T>(values?: T[]) => values && indexes.map((index) => values[index]);
  return markNormalizedRowsRaw({
    ...result,
    rows: indexes.map((index) => result.rows[index]),
    local_sort: sort,
    mongo_documents: parallel(result.mongo_documents),
    mongo_copy_documents: parallel(result.mongo_copy_documents),
    spatial_values: parallel(result.spatial_values),
    large_value_cells: remap(large_value_cells),
    raw_key_cells: remap(raw_key_cells),
    raw_blob_cells: remap(raw_blob_cells),
    neo4j_node_cells: remap(neo4j_node_cells),
    graph_data: graph_data && { ...graph_data, cells: graph_data.cells.map((cell) => ({ ...cell, row: positions[cell.row] })) },
  });
}

function legacySource(result: QueryResult, tab: QueryTab): QueryResult {
  const rows = tab.resultLocalSortOriginalRows;
  if (!rows || result.local_sort || rows.length !== result.rows.length) return result;
  const order = originalResultRowOrder(result, rows, tab.resultLocalSortOriginalRawKeyCells);
  // Old writers didn't permute graph or spatial metadata. Those arrays are
  // already in source order. Only take hydrated cells from the displayed rows.
  const hydrated = order && reorder(result, order);
  return {
    ...result,
    rows: hydrated?.rows ?? rows,
    large_value_cells: hydrated ? hydrated.large_value_cells : tab.resultLocalSortOriginalLargeValueCells,
    raw_blob_cells: hydrated?.raw_blob_cells,
    raw_key_cells: tab.resultLocalSortOriginalRawKeyCells,
    mongo_documents: tab.resultLocalSortOriginalMongoDocuments,
    mongo_copy_documents: tab.resultLocalSortOriginalMongoCopyDocuments,
  };
}

function sortColumnType(result: QueryResult, tab: QueryTab, column: string, columnIndex: number) {
  const previousColumns = tab.result?.columns;
  const labelIndex = previousColumns?.[columnIndex] === column ? columnIndex : (previousColumns?.indexOf(column) ?? -1);
  return (result.column_types?.[columnIndex]?.trim() || undefined) ?? (tab.tableMeta?.columns?.find((item) => item.name.toLowerCase() === column.toLowerCase())?.data_type?.trim() || undefined) ?? (tab.resultColumnTypeLabels?.[labelIndex]?.trim() || undefined);
}

// Send only the selected column and original positions. Keep the rows and
// sparse metadata on their owner, including any edits made during the sort.
export function startResultSort(result: QueryResult, tab: QueryTab, column: string, columnIndex: number, direction: DataGridSortDirection) {
  if (typeof Worker === "undefined" || result.rows.length < 25_000 || tab.resultLocalSortOriginalRows || tab.hasPendingDataEditorDraft || tab.pendingDataChangeCount || tab.hasPendingNestedDraft) return;
  let worker: Worker;
  try {
    worker = new Worker(new URL("../../dataGrid/dataGridSort.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return;
  }
  const values = result.rows.map((row) => row[columnIndex]);
  let cancel!: () => void;
  const pending = new Promise<number[] | undefined>((resolve) => {
    cancel = () => {
      worker.terminate();
      resolve(undefined);
    };
    worker.onerror = worker.onmessageerror = cancel;
    worker.onmessage = ({ data }: MessageEvent<Uint32Array>) => {
      worker.terminate();
      resolve(Array.from(data));
    };
    try {
      const input: GridSortInput = {
        values,
        direction,
        columnType: sortColumnType(result, tab, column, columnIndex),
        sourceOrder: result.local_sort?.order,
      };
      worker.postMessage(input);
    } catch {
      cancel();
    }
  });
  // Raw grid edits can replace a value without replacing the rows array.
  const unchanged = () => result.rows.length === values.length && values.every((value, index) => Object.is(result.rows[index]?.[columnIndex], value));
  return { pending, cancel, unchanged };
}

export function sortResultRows(result: QueryResult, tab: QueryTab, column: string, columnIndex: number, direction: DataGridSortDirection | null, sortedIndexes?: number[]): QueryResult {
  const current = legacySource(result, tab);
  const order = current.local_sort?.order;
  if (!direction) return order ? reorder(current, inverse(order)) : current;
  const columnType = sortColumnType(result, tab, column, columnIndex);
  const indexes = sortedIndexes ?? sortDataGridRowIndexes(current.rows, columnIndex, direction, columnType, order);
  return reorder(current, indexes, { column, columnIndex, direction, order: order ? indexes.map((i) => order[i]) : indexes });
}
