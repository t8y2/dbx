import { buildOrderedGridRows, type GridNewRowMeta } from "./gridNewRowPlacement";
import { matchesRowStatusFilter, type RowStatusFilter } from "./gridRowStatus";

export type DisplayRowRef = { id: number; displayIndex: number; sourceIndex: number; isNew: false } | { id: number; displayIndex: number; newIndex: number; isNew: true } | { id: number; displayIndex: number; isNew: false; isDraft: true };

type SourceRowStatus = "clean" | "edited" | "deleted";

export function sourceRowStatus(deleted: boolean, dirtyColumnCount: number): SourceRowStatus {
  return deleted ? "deleted" : dirtyColumnCount ? "edited" : "clean";
}

interface GridDisplayRowsOptions {
  source: readonly number[];
  newRowMeta: readonly GridNewRowMeta[];
  newRowCount: number;
  filter: RowStatusFilter;
  statusAt: (sourceIndex: number) => SourceRowStatus;
  editingRowId?: number;
  draftRowId?: number;
}

// A row reference describes position only. Reading edit state here when the
// filter is off would invalidate every position and the reverse index on each edit.
export function buildGridDisplayRows({ source, newRowMeta, newRowCount, filter, statusAt, editingRowId, draftRowId }: GridDisplayRowsOptions): DisplayRowRef[] {
  const refs: DisplayRowRef[] = [];
  const order = newRowCount ? buildOrderedGridRows(source, newRowMeta, newRowCount) : source;
  for (const entry of order) {
    if (typeof entry === "number" || entry.kind === "source") {
      const sourceIndex = typeof entry === "number" ? entry : entry.sourceIndex;
      if (filter !== "all" && sourceIndex !== editingRowId && !matchesRowStatusFilter(statusAt(sourceIndex), filter)) continue;
      refs.push({ id: sourceIndex, displayIndex: refs.length, sourceIndex, isNew: false });
    } else if (matchesRowStatusFilter("new", filter)) {
      // Blank placeholders still belong to the new-row filter until saved.
      refs.push({ id: -(entry.newIndex + 1), displayIndex: refs.length, newIndex: entry.newIndex, isNew: true });
    }
  }
  if (draftRowId !== undefined) refs.push({ id: draftRowId, displayIndex: refs.length, isNew: false, isDraft: true });
  return refs;
}
