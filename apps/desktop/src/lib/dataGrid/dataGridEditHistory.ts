import { computed, shallowRef } from "vue";
import type { CellValue } from "./cellValue";
import type { GridNewRowMeta } from "./gridNewRowPlacement";

type Changes = Map<number, CellValue>;
type HistoryState = { manualSaveRequired: boolean; transactionActive: boolean; cellCount: number };
export type GridHistorySnapshot = HistoryState & {
  kind: "snapshot";
  newRows: CellValue[][];
  newRowMeta: GridNewRowMeta[];
  quickEntryDraftRow?: CellValue[];
  dirtyRows: Map<number, Changes>;
  deletedRows: Set<number>;
};
export type GridEditEntry = GridHistorySnapshot | (HistoryState & ({ kind: "existing"; index: number; changes?: Changes; position?: number } | { kind: "insert"; index: number; row: CellValue[]; meta: GridNewRowMeta }));

const MAX_PENDING_CHANGES_HISTORY = 100;
const MAX_PENDING_HISTORY_CELLS = 2_000_000;

// Snapshots are detached from live rows. Vue only needs the stack length;
// proxying every saved map and cell adds work on both undo and redo.
function append(stack: readonly GridEditEntry[], entry: GridEditEntry) {
  let start = stack.length;
  let cells = entry.cellCount;
  while (start > 0 && stack.length - start + 1 < MAX_PENDING_CHANGES_HISTORY) {
    cells += stack[start - 1]!.cellCount;
    if (cells > MAX_PENDING_HISTORY_CELLS) break;
    start--;
  }
  return [...stack.slice(start), entry];
}

export function createGridEditHistory(inverse: (entry: GridEditEntry) => GridEditEntry, restore: (entry: GridEditEntry) => void, canRestore: (entry: GridEditEntry) => boolean) {
  const undo = shallowRef<GridEditEntry[]>([]);
  const redo = shallowRef<GridEditEntry[]>([]);
  function available(stack: typeof undo) {
    const entry = stack.value[stack.value.length - 1];
    return entry && canRestore(entry) ? entry : undefined;
  }
  function move(from: typeof undo, to: typeof undo) {
    const entry = available(from);
    if (!entry) return;
    const opposite = inverse(entry);
    from.value = from.value.slice(0, -1);
    to.value = append(to.value, opposite);
    restore(entry);
  }
  return {
    canUndoPendingChange: computed(() => !!available(undo)),
    canRedoPendingChange: computed(() => !!available(redo)),
    undoPendingChange: () => move(undo, redo),
    redoPendingChange: () => move(redo, undo),
    push(entry: GridEditEntry) {
      undo.value = append(undo.value, entry);
      redo.value = [];
    },
    clearPendingChangeHistory() {
      undo.value = [];
      redo.value = [];
    },
  };
}

// Row iteration order determines the order of the pending operations. When
// undoing a revert of the last dirty cell, put the row back in its old slot.
export function restoreDirtyRow(rows: Map<number, Changes>, entry: Extract<GridEditEntry, { kind: "existing" }>) {
  const { changes, index, position } = entry;
  if (!changes) rows.delete(index);
  else if (position !== undefined && !rows.has(index) && position < rows.size) {
    const ordered = [...rows];
    ordered.splice(position, 0, [index, changes]);
    return new Map(ordered);
  } else rows.set(index, changes);
  return rows;
}
