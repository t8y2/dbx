import { buildOrderedGridRows, naturalGridInserts, type GridNewRowMeta } from "./gridNewRowPlacement";
import { matchesRowStatusFilter, type RowStatusFilter } from "./gridRowStatus";

export type DisplayRowRef = { id: number; displayIndex: number; sourceIndex: number; isNew: false } | { id: number; displayIndex: number; newIndex: number; isNew: true } | { id: number; displayIndex: number; isNew: false; isDraft: true };

type SourceRowStatus = "clean" | "edited" | "deleted";

export function sourceRowStatus(deleted: boolean, dirtyColumnCount: number): SourceRowStatus {
  return deleted ? "deleted" : dirtyColumnCount ? "edited" : "clean";
}

// A count denotes the natural order of the current result (including a
// locally sorted result). Only a filter or explicit order needs an index.
export type GridRowOrder = number | readonly number[];

export function filterGridRowOrder(source: GridRowOrder, matches: (sourceIndex: number) => boolean): number[] {
  if (typeof source !== "number") return source.filter(matches);
  const indexes: number[] = [];
  for (let index = 0; index < source; index++) if (matches(index)) indexes.push(index);
  return indexes;
}

interface GridDisplayRowsOptions {
  source: GridRowOrder;
  newRowMeta: readonly GridNewRowMeta[];
  newRowCount: number;
  filter: RowStatusFilter;
  statusAt: (sourceIndex: number) => SourceRowStatus;
  editingRowId?: number;
  draftRowId?: number;
}

// Row IDs are source indexes, -(pending index + 1), or the reserved draft ID.
// The draft is always last. Keep it out of the ordered indexes so toggling
// quick entry never needs a second array of row references.
export function createGridRowModel({ source, newRowMeta, newRowCount, filter, statusAt, editingRowId, draftRowId }: GridDisplayRowsOptions) {
  const visible = (index: number) => filter === "all" || index === editingRowId || matchesRowStatusFilter(statusAt(index), filter);
  const showPending = matchesRowStatusFilter("new", filter);
  let order = source;
  let appended = showPending ? newRowCount : 0;
  const placed = appended > 0 && newRowMeta.some((meta) => meta?.placement);
  const inserts = placed && typeof source === "number" && filter === "all" ? naturalGridInserts(source, newRowMeta, newRowCount) : undefined;
  if (placed && !inserts) {
    // Resolve anchors before status filtering: even a hidden source row
    // determines where its pending neighbours are placed.
    const indexes = typeof source === "number" ? Array.from({ length: source }, (_, i) => i) : source;
    const ids: number[] = [];
    for (const entry of buildOrderedGridRows(indexes, newRowMeta, newRowCount)) {
      if (entry.kind === "new") ids.push(-entry.newIndex - 1);
      else if (visible(entry.sourceIndex)) ids.push(entry.sourceIndex);
    }
    order = ids;
    appended = 0;
  } else if (filter !== "all") {
    order = filterGridRowOrder(source, visible);
  }
  const orderedCount = typeof order === "number" ? order : order.length;
  const dataLength = orderedCount + appended;
  const length = dataLength + Number(draftRowId !== undefined);
  let reverse: Map<number, number> | undefined;
  function idAt(index: number): number | undefined {
    if (!Number.isInteger(index) || index < 0 || index >= length) return undefined;
    if (index === dataLength) return draftRowId;
    if (inserts) return inserts.idAt(index);
    if (index >= orderedCount) return -(index - orderedCount + 1);
    return typeof order === "number" ? index : order[index];
  }
  function at(displayIndex: number): DisplayRowRef | undefined {
    const id = idAt(displayIndex);
    if (id === undefined) return undefined;
    if (displayIndex === dataLength) return { id, displayIndex, isNew: false, isDraft: true };
    return id < 0 ? { id, displayIndex, newIndex: -id - 1, isNew: true } : { id, displayIndex, sourceIndex: id, isNew: false };
  }
  function indexOf(id: number): number {
    if (!Number.isInteger(id)) return -1;
    if (id === draftRowId) return dataLength;
    if (inserts) return inserts.indexOf(id);
    if (id < 0 && -id <= appended) return orderedCount - id - 1;
    if (typeof order === "number") return id >= 0 && id < order ? id : -1;
    if (!reverse) {
      reverse = new Map();
      for (let i = 0; i < order.length; i++) reverse.set(order[i], i);
    }
    return reverse.get(id) ?? -1;
  }
  function slice(start = 0, end = length): DisplayRowRef[] {
    const rows: DisplayRowRef[] = [];
    for (let i = Math.max(0, start); i < Math.min(length, end); i++) rows.push(at(i)!);
    return rows;
  }
  function* rows() {
    for (let i = 0; i < length; i++) yield at(i)!;
  }
  function ids() {
    if (inserts) {
      const result = inserts.ids();
      if (draftRowId !== undefined) result.push(draftRowId);
      return result;
    }
    return Array.from({ length }, (_, i) => idAt(i)!);
  }
  return { length, dataLength, idAt, at, indexOf, slice, rows, ids };
}
export type GridRowModel = ReturnType<typeof createGridRowModel>;
