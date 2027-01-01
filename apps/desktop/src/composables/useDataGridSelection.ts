import type { GridRowModel } from "@/lib/dataGrid/gridDisplayRows";
import { ref, computed, watch, getCurrentScope, onScopeDispose, type ComputedRef, type Ref } from "vue";
import { allCellsSelectionRange, extractColumnsSelection, extractSelection, isCellInSelection, normalizeSelectionRange, normalizeSelectedColumnIndexes, type CellPosition, type CellSelectionMatrix, type CellSelectionRange, type SelectionData } from "@/lib/dataGrid/gridSelection";
import type { DataGridRuntimeScope } from "@/lib/dataGrid/dataGridRuntime";

import type { CellValue } from "@/lib/dataGrid/cellValue";

export interface UseDataGridSelectionOptions {
  columns: ComputedRef<string[]>;
  rowModel: ComputedRef<GridRowModel>;
  rowDataAt: (index: number) => CellValue[] | undefined;
  editingCell: Ref<{ rowId: number; col: number } | null>;
  showTranspose: Ref<boolean>;
  transposeRowIndex: Ref<number | null>;
  gridRef: Ref<HTMLDivElement | undefined>;
  getScrollElement?: () => HTMLElement | null;
  cellFromClientPoint?: (clientX: number, clientY: number) => CellPosition | null;
  rowFromClientPoint?: (clientX: number, clientY: number) => number | null;
  onUserCellSelection?: () => void;
  shouldUpdateDraggedRowsImmediately?: () => boolean;
  onDraggedRowSelectionChange?: () => void;
  runtimeScope?: DataGridRuntimeScope;
}

interface RestoredCellSelectionState {
  anchor?: CellPosition;
  focus?: CellPosition;
  cellKeys?: ReadonlySet<string>;
  selectingAll?: boolean;
}

const AUTO_SCROLL_EDGE_SIZE = 40;
const AUTO_SCROLL_MAX_SPEED = 28;
// Trackpad/mouse jitter during a plain click can move the pointer a few pixels between
// mousedown and mouseup. Without a minimum drag distance, that jitter reads as an
// intentional drag and turns a single click into a multi-cell/row selection. Same class
// of gesture as the group tab bar's horizontal tab-drag threshold, though that one is
// tuned higher to also absorb touchscreen tap jitter, which doesn't apply here.
const GRID_SELECTION_DRAG_THRESHOLD_PX = 12;
type RowSelectionOperation = "replace" | "add" | "remove";

export function useDataGridSelection(options: UseDataGridSelectionOptions) {
  const { columns, rowModel, rowDataAt, editingCell, showTranspose, transposeRowIndex, gridRef, getScrollElement, cellFromClientPoint, rowFromClientPoint } = options;

  // Position-only operations (drag, count, highlight) must never resolve cell data.
  const rowCount = () => rowModel.value.length;
  const rowIdAt = (index: number) => rowModel.value.idAt(index);
  const isSelectable = (index: number) => index >= 0 && index < rowModel.value.dataLength;
  function selectableCount(start: number, end: number) {
    return Math.max(0, Math.min(end + 1, rowModel.value.dataLength) - Math.max(0, start));
  }
  function selectedRows(start: number, end: number) {
    const rows: CellValue[][] = [];
    const last = Math.min(rowCount() - 1, end);
    for (let i = Math.max(0, start); i <= last; i++) {
      if (!isSelectable(i)) continue;
      const row = rowDataAt(i);
      if (row) rows.push(row);
    }
    return rows;
  }

  const selectionAnchor = ref<CellPosition | null>(null);
  const selectionFocus = ref<CellPosition | null>(null);
  const isSelectingCells = ref(false);
  const isSelectingRows = ref(false);
  let selectionPointerClientX = 0;
  let selectionPointerClientY = 0;
  let selectionPointerDownClientX = 0;
  let selectionPointerDownClientY = 0;
  let selectionDragConfirmed = false;
  let selectionAutoScrollFrame = 0;
  let selectionInterruptionListenersAttached = false;
  let rowSelectionRangeAnchorIndex = -1;
  const rowSelectionFocusIndex = ref(-1);
  let rowSelectionBaseIds = new Set<number>();
  let rowSelectionOperation: RowSelectionOperation = "replace";

  const isSelectingAll = ref(false);
  const selectedCellKeys = ref<Set<string>>(new Set());
  const selectedRowIds = ref<Set<number>>(new Set());
  // A new selection supersedes the previous drag endpoint. During a drag
  // the Set is mutated in place and the Shift anchor deliberately stays put.
  watch(
    selectedRowIds,
    () => {
      rowSelectionFocusIndex.value = -1;
    },
    { flush: "sync" },
  );
  const selectedColumnIndexes = ref<Set<number>>(new Set());
  const lastClickedRowIndex = ref<number | null>(null);
  const lastClickedColumnIndex = ref<number | null>(null);
  const hasRowSelection = computed(() => selectedRowIds.value.size > 0);
  const selectedRowCount = computed(() => selectedRowIds.value.size);
  const hasColumnSelection = computed(() => selectedColumnIndexes.value.size > 0);

  const selectedRange = computed<CellSelectionRange | null>(() => {
    if (!selectionAnchor.value || !selectionFocus.value) return null;
    return normalizeSelectionRange(selectionAnchor.value, selectionFocus.value);
  });

  const selectedCells = computed<SelectionData>(() => {
    if (hasColumnSelection.value) {
      const rows = selectedRows(0, rowCount() - 1);
      return extractColumnsSelection(columns.value, rows, selectedColumnIndexes.value);
    }
    if (selectedCellKeys.value.size > 0) {
      const selectableKeys = [...selectedCellKeys.value].filter((key) => {
        const position = parseCellKey(key);
        return !!position && isSelectable(position.rowIndex);
      });
      return extractSelectedCellKeys(columns.value, rowCount(), rowDataAt, selectableKeys);
    }
    const range = selectedRange.value;
    if (!range) return { columns: [], rows: [] };
    const rows = selectedRows(range.startRow, range.endRow);
    return extractSelection(columns.value, rows, {
      startRow: 0,
      endRow: rows.length - 1,
      startCol: range.startCol,
      endCol: range.endCol,
    });
  });

  function buildCellSelectionMatrix(rowIndexes: number[], columnIndexes: number[]): CellSelectionMatrix | null {
    const normalizedRows = normalizeSelectedColumnIndexes(rowIndexes).filter(isSelectable);
    const normalizedColumns = normalizeSelectedColumnIndexes(columnIndexes).filter((index) => index < columns.value.length);
    if (normalizedRows.length === 0 || normalizedColumns.length === 0) return null;
    return {
      rowIndexes: normalizedRows,
      columnIndexes: normalizedColumns,
      columns: normalizedColumns.map((index) => columns.value[index]),
      rows: normalizedRows.map((rowIndex) => {
        const row = rowDataAt(rowIndex);
        return normalizedColumns.map((columnIndex) => row?.[columnIndex] ?? null);
      }),
    };
  }

  const selectedCellMatrix = computed<CellSelectionMatrix | null>(() => {
    if (hasColumnSelection.value) {
      return buildCellSelectionMatrix(
        Array.from({ length: rowCount() }, (_, index) => index),
        [...selectedColumnIndexes.value],
      );
    }

    if (selectedCellKeys.value.size > 0) {
      const columnsByRow = new Map<number, number[]>();
      for (const key of selectedCellKeys.value) {
        const position = parseCellKey(key);
        if (!position || position.colIndex >= columns.value.length || !isSelectable(position.rowIndex)) continue;
        const selectedColumns = columnsByRow.get(position.rowIndex) ?? [];
        selectedColumns.push(position.colIndex);
        columnsByRow.set(position.rowIndex, selectedColumns);
      }
      const rowIndexes = [...columnsByRow.keys()].sort((a, b) => a - b);
      const columnIndexes = normalizeSelectedColumnIndexes(columnsByRow.get(rowIndexes[0]) ?? []);
      if (rowIndexes.length === 0 || columnIndexes.length === 0) return null;
      const hasConsistentColumns = rowIndexes.every((rowIndex) => {
        const rowColumns = normalizeSelectedColumnIndexes(columnsByRow.get(rowIndex) ?? []);
        return rowColumns.length === columnIndexes.length && rowColumns.every((columnIndex, index) => columnIndex === columnIndexes[index]);
      });
      return hasConsistentColumns ? buildCellSelectionMatrix(rowIndexes, columnIndexes) : null;
    }

    const range = selectedRange.value;
    if (!range) return null;
    return buildCellSelectionMatrix(
      Array.from({ length: range.endRow - range.startRow + 1 }, (_, index) => range.startRow + index),
      Array.from({ length: range.endCol - range.startCol + 1 }, (_, index) => range.startCol + index),
    );
  });

  // 选区计数/是否有选区不走 selectedCells 物化：框选拖拽时每帧都会读这些值
  const selectedCellCount = computed(() => {
    if (hasColumnSelection.value) {
      const colCount = selectedColumnIndexes.value.size;
      if (colCount === 0) return 0;
      return selectableCount(0, rowCount() - 1) * colCount;
    }
    if (selectedCellKeys.value.size > 0) {
      let count = 0;
      for (const key of selectedCellKeys.value) {
        const position = parseCellKey(key);
        if (position && isSelectable(position.rowIndex)) count += 1;
      }
      return count;
    }
    const range = selectedRange.value;
    if (!range) return 0;
    const colCount = range.endCol - range.startCol + 1;
    return selectableCount(range.startRow, range.endRow) * colCount;
  });

  // hasCellSelection 跟随计数语义：仅选中草稿行/草稿单元格时视为无选区
  const hasCellSelection = computed(() => selectedCellCount.value > 0);

  function firstSelectedCellPosition(): CellPosition | null {
    if (selectedCellKeys.value.size === 0) {
      const range = selectedRange.value;
      return range ? { rowIndex: range.startRow, colIndex: range.startCol } : null;
    }

    let first: CellPosition | null = null;
    for (const key of selectedCellKeys.value) {
      const cell = parseCellKey(key);
      if (!cell || cell.colIndex >= columns.value.length || !isSelectable(cell.rowIndex)) continue;
      if (!first || cell.rowIndex < first.rowIndex || (cell.rowIndex === first.rowIndex && cell.colIndex < first.colIndex)) first = cell;
    }
    return first;
  }

  function clearCellSelection() {
    selectionAnchor.value = null;
    selectionFocus.value = null;
    selectedCellKeys.value = new Set();
    selectedColumnIndexes.value = new Set();
    isSelectingCells.value = false;
    isSelectingAll.value = false;
  }

  function clearRowSelection() {
    isSelectingAll.value = false;
    selectedRowIds.value = new Set();
    lastClickedRowIndex.value = null;
  }

  function clearAllSelections() {
    if (!selectionAnchor.value && !selectedCellKeys.value.size && !selectedColumnIndexes.value.size && !selectedRowIds.value.size) return false;
    if (isSelectingCells.value || isSelectingRows.value) finishSelection();
    clearCellSelection();
    clearRowSelection();
    lastClickedColumnIndex.value = null;
    return true;
  }

  function selectSingleCell(rowIndex: number, colIndex: number) {
    const cell = { rowIndex, colIndex };
    selectedCellKeys.value = new Set();
    selectionAnchor.value = cell;
    selectionFocus.value = cell;
  }

  function selectRow(rowIndex: number) {
    const id = rowIdAt(rowIndex);
    if (id === undefined) return;
    clearCellSelection();
    selectedRowIds.value = new Set([id]);
    lastClickedRowIndex.value = rowIndex;
  }

  function selectColumns(startCol: number, endCol: number, options?: { merge?: boolean }) {
    const normalizedColumns = normalizeSelectedColumnIndexes(Array.from({ length: Math.abs(endCol - startCol) + 1 }, (_, index) => Math.min(startCol, endCol) + index));
    // Column selection is column-based and deliberately independent of the row count, so an
    // empty result (0 rows, N columns) keeps header multi-select working.
    if (normalizedColumns.length === 0) return;
    clearRowSelection();
    selectedCellKeys.value = new Set();
    selectionAnchor.value = null;
    selectionFocus.value = null;
    const next = options?.merge ? new Set(selectedColumnIndexes.value) : new Set<number>();
    normalizedColumns.forEach((index) => next.add(index));
    selectedColumnIndexes.value = next;
    focusGridWithoutScrolling();
  }

  function selectColumn(colIndex: number, event?: MouseEvent) {
    const isShift = Boolean(event?.shiftKey);
    const isMeta = Boolean(event?.metaKey || event?.ctrlKey);
    if (isShift && lastClickedColumnIndex.value !== null) {
      selectColumns(lastClickedColumnIndex.value, colIndex, { merge: hasColumnSelection.value });
    } else if (isMeta) {
      clearRowSelection();
      selectionAnchor.value = null;
      selectionFocus.value = null;
      selectedCellKeys.value = new Set();
      const next = new Set(selectedColumnIndexes.value);
      if (next.has(colIndex)) {
        next.delete(colIndex);
      } else {
        next.add(colIndex);
      }
      selectedColumnIndexes.value = next;
      focusGridWithoutScrolling();
    } else {
      selectColumns(colIndex, colIndex);
    }
    lastClickedColumnIndex.value = colIndex;
  }

  function reconcileSelectionAfterColumnReorder(previousColumnIndexes: readonly number[], nextColumnIndexes: readonly number[]) {
    const lastClickedColumn = lastClickedColumnIndex.value === null ? undefined : previousColumnIndexes[lastClickedColumnIndex.value];
    const nextLastClickedColumnIndex = lastClickedColumn === undefined ? -1 : nextColumnIndexes.indexOf(lastClickedColumn);
    lastClickedColumnIndex.value = nextLastClickedColumnIndex >= 0 ? nextLastClickedColumnIndex : null;

    if (hasColumnSelection.value) {
      const selectedColumns = new Set([...selectedColumnIndexes.value].map((index) => previousColumnIndexes[index]).filter((index): index is number => index !== undefined));
      selectedColumnIndexes.value = new Set(nextColumnIndexes.flatMap((columnIndex, index) => (selectedColumns.has(columnIndex) ? [index] : [])));
      return;
    }

    const selectedCellColumnIndexes = cellSelectionColumnIndexes();
    const remappedCellColumnIndexes = selectedCellColumnIndexes.map((index) => {
      const selectedColumn = previousColumnIndexes[index];
      return selectedColumn === undefined ? -1 : nextColumnIndexes.indexOf(selectedColumn);
    });
    const sortedRemappedCellColumnIndexes = [...remappedCellColumnIndexes].sort((a, b) => a - b);
    const selectionRemainsContiguous = sortedRemappedCellColumnIndexes.length > 0 && sortedRemappedCellColumnIndexes.every((index, position) => index >= 0 && index === sortedRemappedCellColumnIndexes[0]! + position);
    if (selectionRemainsContiguous) {
      const remappedColumnIndexByPreviousIndex = new Map(selectedCellColumnIndexes.map((index, position) => [index, remappedCellColumnIndexes[position]!]));
      if (selectedCellKeys.value.size > 0) {
        selectedCellKeys.value = new Set(
          [...selectedCellKeys.value].map((key) => {
            const position = parseCellKey(key)!;
            return cellKey(position.rowIndex, remappedColumnIndexByPreviousIndex.get(position.colIndex)!);
          }),
        );
        if (selectionAnchor.value) selectionAnchor.value = { ...selectionAnchor.value, colIndex: remappedColumnIndexByPreviousIndex.get(selectionAnchor.value.colIndex)! };
        if (selectionFocus.value) selectionFocus.value = { ...selectionFocus.value, colIndex: remappedColumnIndexByPreviousIndex.get(selectionFocus.value.colIndex)! };
      } else if (selectionAnchor.value && selectionFocus.value) {
        const selectionStartsLeft = selectionAnchor.value.colIndex <= selectionFocus.value.colIndex;
        const startCol = sortedRemappedCellColumnIndexes[0]!;
        const endCol = sortedRemappedCellColumnIndexes[sortedRemappedCellColumnIndexes.length - 1]!;
        selectionAnchor.value = { ...selectionAnchor.value, colIndex: selectionStartsLeft ? startCol : endCol };
        selectionFocus.value = { ...selectionFocus.value, colIndex: selectionStartsLeft ? endCol : startCol };
      }
      return;
    }

    clearCellSelection();
    lastClickedColumnIndex.value = null;
  }

  function cellSelectionColumnIndexes(): number[] {
    if (selectedCellKeys.value.size > 0) {
      const selectedColumnIndexes = new Set<number>();
      for (const key of selectedCellKeys.value) {
        const position = parseCellKey(key);
        if (!position) return [];
        selectedColumnIndexes.add(position.colIndex);
      }
      return [...selectedColumnIndexes];
    }

    const range = selectedRange.value;
    if (!range) return [];
    return Array.from({ length: range.endCol - range.startCol + 1 }, (_, index) => range.startCol + index);
  }

  function singleSelectedColumnIndex(): number | undefined {
    if (hasRowSelection.value) return;
    if (hasColumnSelection.value) return selectedColumnIndexes.value.size === 1 ? selectedColumnIndexes.value.values().next().value : undefined;
    if (!hasCellSelection.value) return;
    const indexes = cellSelectionColumnIndexes();
    return indexes.length === 1 ? indexes[0] : undefined;
  }

  function selectAllCells() {
    const range = allCellsSelectionRange(rowCount(), columns.value.length);
    if (!range) return;
    clearRowSelection();
    selectedColumnIndexes.value = new Set();
    selectedCellKeys.value = new Set();
    lastClickedColumnIndex.value = null;
    selectionAnchor.value = { rowIndex: range.startRow, colIndex: range.startCol };
    selectionFocus.value = { rowIndex: range.endRow, colIndex: range.endCol };
    isSelectingAll.value = true;
    focusGridWithoutScrolling();
  }

  function extendCellSelectionTo(rowIndex: number, colIndex: number) {
    selectedCellKeys.value = new Set();
    if (!selectionAnchor.value) {
      selectSingleCell(rowIndex, colIndex);
      return;
    }
    selectionFocus.value = { rowIndex, colIndex };
  }

  function toggleCellSelection(rowIndex: number, colIndex: number) {
    const key = cellKey(rowIndex, colIndex);
    const next = selectedCellKeys.value.size > 0 ? new Set(selectedCellKeys.value) : selectedRangeToCellKeys(selectedRange.value);
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
    }
    selectedCellKeys.value = next;
    selectedColumnIndexes.value = new Set();
    if (next.size > 0) {
      selectionAnchor.value = { rowIndex, colIndex };
      selectionFocus.value = null;
    } else {
      selectionAnchor.value = null;
      selectionFocus.value = null;
    }
    isSelectingCells.value = false;
    isSelectingAll.value = false;
    lastClickedColumnIndex.value = colIndex;
    if (showTranspose.value) transposeRowIndex.value = rowIndex;
  }

  function handleRowClick(rowIndex: number, rowId: number, event: MouseEvent) {
    const isMeta = event.metaKey || event.ctrlKey;
    const isShift = event.shiftKey;

    clearCellSelection();

    if (isMeta) {
      const next = new Set(selectedRowIds.value);
      if (next.has(rowId)) {
        next.delete(rowId);
      } else {
        next.add(rowId);
      }
      selectedRowIds.value = next;
      lastClickedRowIndex.value = rowIndex;
    } else if (isShift && lastClickedRowIndex.value !== null) {
      selectedRowIds.value = rowIdsInRange(lastClickedRowIndex.value, rowIndex);
    } else {
      selectedRowIds.value = new Set([rowId]);
      lastClickedRowIndex.value = rowIndex;
    }
  }

  function rowIdsInRange(startRow: number, endRow: number): Set<number> {
    const ids = new Set<number>();
    const start = Math.max(0, Math.min(startRow, endRow));
    const end = Math.min(rowCount() - 1, Math.max(startRow, endRow));
    for (let index = start; index <= end; index++) {
      const id = rowIdAt(index);
      if (id !== undefined) ids.add(id);
    }
    return ids;
  }

  function applyDraggedRowRange(focusRowIndex: number) {
    if (focusRowIndex === rowSelectionFocusIndex.value) return;
    const previousFocusIndex = rowSelectionFocusIndex.value;
    const previousStart = previousFocusIndex < 0 ? 0 : Math.min(rowSelectionRangeAnchorIndex, previousFocusIndex);
    const previousEnd = previousFocusIndex < 0 ? -1 : Math.max(rowSelectionRangeAnchorIndex, previousFocusIndex);
    const nextStart = Math.min(rowSelectionRangeAnchorIndex, focusRowIndex);
    const nextEnd = Math.max(rowSelectionRangeAnchorIndex, focusRowIndex);
    const changedStart = previousFocusIndex < 0 ? nextStart : Math.min(previousStart, nextStart);
    const changedEnd = Math.max(previousEnd, nextEnd);
    const selectedIds = selectedRowIds.value;
    for (let index = changedStart; index <= changedEnd; index++) {
      const wasInRange = index >= previousStart && index <= previousEnd;
      const isInRange = index >= nextStart && index <= nextEnd;
      if (wasInRange === isInRange) continue;
      const id = rowIdAt(index);
      if (id === undefined) continue;
      if (isInRange) {
        if (rowSelectionOperation === "remove") selectedIds.delete(id);
        else selectedIds.add(id);
      } else if (rowSelectionOperation !== "replace" && rowSelectionBaseIds.has(id)) {
        selectedIds.add(id);
      } else {
        selectedIds.delete(id);
      }
    }
    rowSelectionFocusIndex.value = focusRowIndex;
    options.onDraggedRowSelectionChange?.();
  }

  function updateRowSelectionFromPointer() {
    const rowIndex = rowFromClientPoint?.(selectionPointerClientX, selectionPointerClientY);
    if (rowIndex === null || rowIndex === undefined) return;
    applyDraggedRowRange(rowIndex);
  }

  function confirmSelectionDrag(clientX: number, clientY: number): boolean {
    if (selectionDragConfirmed) return true;
    const distance = Math.hypot(clientX - selectionPointerDownClientX, clientY - selectionPointerDownClientY);
    if (distance < GRID_SELECTION_DRAG_THRESHOLD_PX) return false;
    selectionDragConfirmed = true;
    return true;
  }

  function primaryMouseButtonReleased(event: MouseEvent): boolean {
    return typeof event.buttons === "number" && (event.buttons & 1) === 0;
  }

  function handleSelectionVisibilityChange() {
    if (document.visibilityState === "hidden") finishSelection();
  }

  function attachSelectionInterruptionListeners() {
    if (selectionInterruptionListenersAttached) return;
    selectionInterruptionListenersAttached = true;
    if (typeof window !== "undefined") {
      window.addEventListener("blur", finishSelection);
      window.addEventListener("pointercancel", finishSelection, true);
    }
    document.addEventListener("visibilitychange", handleSelectionVisibilityChange);
  }

  function detachSelectionInterruptionListenersIfIdle() {
    if (!selectionInterruptionListenersAttached || isSelectingCells.value || isSelectingRows.value) return;
    selectionInterruptionListenersAttached = false;
    if (typeof window !== "undefined") {
      window.removeEventListener("blur", finishSelection);
      window.removeEventListener("pointercancel", finishSelection, true);
    }
    document.removeEventListener("visibilitychange", handleSelectionVisibilityChange);
  }

  function handleRowSelectionPointerMove(event: MouseEvent) {
    if (!isSelectingRows.value) return;
    if (primaryMouseButtonReleased(event)) {
      finishRowSelection();
      return;
    }
    if (!confirmSelectionDrag(event.clientX, event.clientY)) return;
    selectionPointerClientX = event.clientX;
    selectionPointerClientY = event.clientY;
    if (options.shouldUpdateDraggedRowsImmediately?.()) updateRowSelectionFromPointer();
    if (!selectionAutoScrollFrame) selectionAutoScrollFrame = requestAnimationFrame(runSelectionAutoScroll);
  }

  function finishRowSelection(event?: MouseEvent) {
    if (!isSelectingRows.value) return;
    if (event && confirmSelectionDrag(event.clientX, event.clientY)) {
      selectionPointerClientX = event.clientX;
      selectionPointerClientY = event.clientY;
      updateRowSelectionFromPointer();
    }
    isSelectingRows.value = false;
    // Keep the range origin stable across repeated Shift selections. For a
    // plain or meta selection this is the row where the gesture started; for
    // Shift it remains the previous anchor.
    lastClickedRowIndex.value = rowSelectionRangeAnchorIndex >= 0 ? rowSelectionRangeAnchorIndex : lastClickedRowIndex.value;
    document.removeEventListener("mouseup", finishRowSelection);
    document.removeEventListener("mousemove", handleRowSelectionPointerMove);
    stopSelectionAutoScroll();
    detachSelectionInterruptionListenersIfIdle();
  }

  function beginRowSelection(rowIndex: number, rowId: number, event: MouseEvent) {
    if (event.button !== 0) return;
    finishSelection();
    event.preventDefault();
    focusGridWithoutScrolling();
    clearCellSelection();

    const isMeta = event.metaKey || event.ctrlKey;
    const isShift = event.shiftKey;
    rowSelectionRangeAnchorIndex = isShift && lastClickedRowIndex.value !== null ? lastClickedRowIndex.value : rowIndex;
    rowSelectionBaseIds = new Set(selectedRowIds.value);
    rowSelectionOperation = isMeta ? (rowSelectionBaseIds.has(rowId) ? "remove" : "add") : "replace";
    selectedRowIds.value = rowSelectionOperation === "replace" ? new Set() : new Set(rowSelectionBaseIds);
    applyDraggedRowRange(rowIndex);

    isSelectingRows.value = true;
    selectionPointerClientX = event.clientX;
    selectionPointerClientY = event.clientY;
    selectionPointerDownClientX = event.clientX;
    selectionPointerDownClientY = event.clientY;
    selectionDragConfirmed = false;
    document.addEventListener("mouseup", finishRowSelection);
    document.addEventListener("mousemove", handleRowSelectionPointerMove);
    attachSelectionInterruptionListeners();
  }

  function finishCellSelection(event?: MouseEvent) {
    const restoreGridFocus = isSelectingCells.value && event?.type === "mouseup";
    isSelectingCells.value = false;
    document.removeEventListener("mouseup", finishCellSelection);
    document.removeEventListener("mousemove", handleSelectionPointerMove);
    stopSelectionAutoScroll();
    detachSelectionInterruptionListenersIfIdle();
    if (restoreGridFocus && !editingCell.value) focusGridWithoutScrolling();
  }

  function restoreCellSelectionState(state: RestoredCellSelectionState) {
    finishCellSelection();
    selectedColumnIndexes.value = new Set();
    selectedCellKeys.value = new Set(state.cellKeys ?? []);
    selectionAnchor.value = state.anchor ?? null;
    selectionFocus.value = state.focus ?? null;
    isSelectingAll.value = state.selectingAll ?? false;
  }

  function stopSelectionAutoScroll() {
    if (!selectionAutoScrollFrame) return;
    cancelAnimationFrame(selectionAutoScrollFrame);
    selectionAutoScrollFrame = 0;
  }

  function selectionScrollVelocity(pointer: number, start: number, end: number): number {
    if (pointer < start + AUTO_SCROLL_EDGE_SIZE) {
      return -AUTO_SCROLL_MAX_SPEED * Math.min(1, (start + AUTO_SCROLL_EDGE_SIZE - pointer) / AUTO_SCROLL_EDGE_SIZE);
    }
    if (pointer > end - AUTO_SCROLL_EDGE_SIZE) {
      return AUTO_SCROLL_MAX_SPEED * Math.min(1, (pointer - (end - AUTO_SCROLL_EDGE_SIZE)) / AUTO_SCROLL_EDGE_SIZE);
    }
    return 0;
  }

  function updateSelectionFromPointer() {
    const cell = cellFromClientPoint?.(selectionPointerClientX, selectionPointerClientY);
    if (cell) extendCellSelection(cell.rowIndex, cell.colIndex);
  }

  function runSelectionAutoScroll() {
    selectionAutoScrollFrame = 0;
    if (!isSelectingCells.value && !isSelectingRows.value) return;

    const scroller = getScrollElement?.();
    if (!scroller) {
      if (isSelectingRows.value) updateRowSelectionFromPointer();
      else updateSelectionFromPointer();
      return;
    }
    const rect = scroller.getBoundingClientRect();
    const deltaX = isSelectingCells.value ? selectionScrollVelocity(selectionPointerClientX, rect.left, rect.right) : 0;
    const deltaY = selectionScrollVelocity(selectionPointerClientY, rect.top, rect.bottom);
    const previousLeft = scroller.scrollLeft;
    const previousTop = scroller.scrollTop;

    scroller.scrollLeft += deltaX;
    scroller.scrollTop += deltaY;
    if (isSelectingRows.value) updateRowSelectionFromPointer();
    else updateSelectionFromPointer();
    if (scroller.scrollLeft !== previousLeft || scroller.scrollTop !== previousTop) {
      selectionAutoScrollFrame = requestAnimationFrame(runSelectionAutoScroll);
    }
  }

  function handleSelectionPointerMove(event: MouseEvent) {
    if (!isSelectingCells.value) return;
    if (primaryMouseButtonReleased(event)) {
      finishCellSelection();
      return;
    }
    if (!confirmSelectionDrag(event.clientX, event.clientY)) return;
    selectionPointerClientX = event.clientX;
    selectionPointerClientY = event.clientY;
    updateSelectionFromPointer();
    if (!selectionAutoScrollFrame) selectionAutoScrollFrame = requestAnimationFrame(runSelectionAutoScroll);
  }

  function focusGridWithoutScrolling() {
    gridRef.value?.focus({ preventScroll: true });
  }

  function beginCellSelection(rowIndex: number, colIndex: number, event: MouseEvent) {
    if (event.button !== 0) return;
    if (editingCell.value) return;
    finishSelection();
    event.preventDefault();
    focusGridWithoutScrolling();
    clearCellSelection();
    selectSingleCell(rowIndex, colIndex);
    isSelectingCells.value = true;
    selectionPointerClientX = event.clientX;
    selectionPointerClientY = event.clientY;
    selectionPointerDownClientX = event.clientX;
    selectionPointerDownClientY = event.clientY;
    selectionDragConfirmed = false;
    lastClickedColumnIndex.value = colIndex;
    if (showTranspose.value) transposeRowIndex.value = rowIndex;
    document.addEventListener("mouseup", finishCellSelection);
    document.addEventListener("mousemove", handleSelectionPointerMove);
    attachSelectionInterruptionListeners();
  }

  function finishSelection() {
    finishCellSelection();
    finishRowSelection();
  }

  if (options.runtimeScope) options.runtimeScope.addCleanup(finishSelection);
  else if (getCurrentScope()) onScopeDispose(finishSelection);

  // Some callers extend the selection off native DOM hover events rather than the pointermove
  // handler above, with no pixel-distance info of their own. They should check this first, so
  // hovering into an adjacent cell during click jitter doesn't grow the selection.
  function isCellSelectionDragConfirmed(): boolean {
    return selectionDragConfirmed;
  }

  function extendCellSelection(rowIndex: number, colIndex: number) {
    if (!isSelectingCells.value || !selectionAnchor.value) return;
    const current = selectionFocus.value;
    if (current?.rowIndex === rowIndex && current?.colIndex === colIndex) return;
    selectionFocus.value = { rowIndex, colIndex };
  }

  function handleDataCellMousedown(rowIndex: number, colIndex: number, _rowId: number, event: MouseEvent) {
    if (event.button !== 0) return;
    if (editingCell.value) return;
    options.onUserCellSelection?.();

    const isMeta = event.metaKey || event.ctrlKey;
    const isShift = event.shiftKey;

    if (isMeta) {
      event.preventDefault();
      focusGridWithoutScrolling();
      clearRowSelection();
      toggleCellSelection(rowIndex, colIndex);
      return;
    }

    if (isShift) {
      event.preventDefault();
      focusGridWithoutScrolling();
      clearRowSelection();
      extendCellSelectionTo(rowIndex, colIndex);
      return;
    }

    clearRowSelection();
    beginCellSelection(rowIndex, colIndex, event);
  }

  function isRowSelected(rowId: number): boolean {
    return selectedRowIds.value.has(rowId);
  }

  function cellIsSelected(rowIndex: number, colIndex: number): boolean {
    if (selectedCellKeys.value.size > 0) return selectedCellKeys.value.has(cellKey(rowIndex, colIndex));
    if (hasColumnSelection.value) return rowIndex >= 0 && rowIndex < rowCount() && selectedColumnIndexes.value.has(colIndex);
    return isCellInSelection(rowIndex, colIndex, selectedRange.value);
  }

  function columnIsSelected(colIndex: number): boolean {
    if (hasColumnSelection.value) return selectedColumnIndexes.value.has(colIndex);
    // Ctrl/Cmd+A 是"选中数据区"：复制只包含单元格，不含表头与行号，所以表头不跟着高亮。
    if (isSelectingAll.value) return false;
    const range = selectedRange.value;
    if (!range) return false;
    return range.startCol <= colIndex && range.endCol >= colIndex && range.startRow === 0 && range.endRow >= rowCount() - 1;
  }

  // Unlike columnIsSelected (used for header highlighting, where any column touched by a
  // wider selection should light up), this requires the selected cell RANGE to cover this
  // column only. An explicit multi-column header selection (hasColumnSelection) is left as-is:
  // that's a deliberate user gesture (click/shift-click/ctrl-click headers), not a stray
  // full-height cell range left over from selecting a block in the grid body.
  function columnIsExclusivelySelected(colIndex: number): boolean {
    if (hasColumnSelection.value) return selectedColumnIndexes.value.has(colIndex);
    const range = selectedRange.value;
    if (!range) return false;
    return range.startCol === colIndex && range.endCol === colIndex && range.startRow === 0 && range.endRow >= rowCount() - 1;
  }

  function selectedRangeStart(): CellPosition | null {
    const range = selectedRange.value;
    if (!range) return null;
    return { rowIndex: range.startRow, colIndex: range.startCol };
  }

  return {
    selectionAnchor,
    selectionFocus,
    isSelectingCells,
    isSelectingRows,
    selectedRange,
    selectedCells,
    selectedCellMatrix,
    selectedCellCount,
    firstSelectedCellPosition,
    singleSelectedColumnIndex,
    hasCellSelection,
    isSelectingAll,
    selectedCellKeys,
    clearCellSelection,
    clearAllSelections,
    selectSingleCell,
    selectRow,
    selectColumn,
    selectColumns,
    reconcileSelectionAfterColumnReorder,
    selectAllCells,
    extendCellSelectionTo,
    finishCellSelection,
    restoreCellSelectionState,
    beginCellSelection,
    extendCellSelection,
    isCellSelectionDragConfirmed,
    cellIsSelected,
    columnIsSelected,
    columnIsExclusivelySelected,
    selectedRangeStart,
    selectedRowIds,
    selectedColumnIndexes,
    lastClickedRowIndex,
    rowSelectionFocusIndex,
    hasRowSelection,
    selectedRowCount,
    hasColumnSelection,
    clearRowSelection,
    handleRowClick,
    beginRowSelection,
    finishRowSelection,
    handleDataCellMousedown,
    isRowSelected,
  };
}

function cellKey(rowIndex: number, colIndex: number): string {
  return `${rowIndex}:${colIndex}`;
}

function parseCellKey(key: string): CellPosition | null {
  const [row, col] = key.split(":");
  const rowIndex = Number(row);
  const colIndex = Number(col);
  if (!Number.isInteger(rowIndex) || !Number.isInteger(colIndex) || rowIndex < 0 || colIndex < 0) return null;
  return { rowIndex, colIndex };
}

function selectedRangeToCellKeys(range: CellSelectionRange | null): Set<string> {
  const keys = new Set<string>();
  if (!range) return keys;
  for (let rowIndex = range.startRow; rowIndex <= range.endRow; rowIndex++) {
    for (let colIndex = range.startCol; colIndex <= range.endCol; colIndex++) {
      keys.add(cellKey(rowIndex, colIndex));
    }
  }
  return keys;
}

function extractSelectedCellKeys(columns: readonly string[], count: number, rowDataAt: (index: number) => CellValue[] | undefined, keys: Iterable<string>): SelectionData {
  const positions = [...keys]
    .map(parseCellKey)
    .filter((position): position is CellPosition => !!position && position.rowIndex < count && position.colIndex < columns.length)
    .sort((a, b) => a.rowIndex - b.rowIndex || a.colIndex - b.colIndex);
  const selectedColumnIndexes = normalizeSelectedColumnIndexes(positions.map((position) => position.colIndex)).filter((index) => index < columns.length);
  const rowsByIndex = new Map<number, CellValue[]>();

  let previousIndex = -1;
  let row: CellValue[] | undefined;
  for (const position of positions) {
    if (position.rowIndex !== previousIndex) {
      previousIndex = position.rowIndex;
      row = rowDataAt(previousIndex);
    }
    if (!row) continue;
    const values = rowsByIndex.get(position.rowIndex) ?? [];
    values.push(row[position.colIndex] ?? null);
    rowsByIndex.set(position.rowIndex, values);
  }

  return {
    columns: selectedColumnIndexes.map((index) => columns[index]),
    rows: [...rowsByIndex.values()],
  };
}
