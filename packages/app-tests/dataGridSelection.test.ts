import { createGridRowModel } from "../../apps/desktop/src/lib/dataGrid/gridDisplayRows.ts";
import { strict as assert } from "node:assert";
import { test } from "vitest";
import { computed, ref } from "vue";
import { useDataGridSelection } from "../../apps/desktop/src/composables/useDataGridSelection.ts";

function positions(source: number, draftRowId?: number) {
  return computed(() => createGridRowModel({ source, draftRowId, filter: "all", newRowMeta: [], newRowCount: 0, statusAt: () => "clean" }));
}

function createSelection() {
  const data = [
    [1, "Ada", "math"],
    [2, "Bob", "quote"],
    [3, "O'Hara", null],
  ];
  return useDataGridSelection({
    columns: computed(() => ["id", "name", "note"]),
    rowModel: positions(3),
    rowDataAt: (index) => data[index],
    editingCell: ref(null),
    showTranspose: ref(false),
    transposeRowIndex: ref(null),
    gridRef: ref(undefined),
  });
}

function mouseEvent(options: Partial<MouseEvent> = {}): MouseEvent {
  return {
    button: 0,
    preventDefault() {},
    ...options,
  } as MouseEvent;
}

function createSelectionWithDraftRow() {
  return useDataGridSelection({
    columns: computed(() => ["id", "name"]),
    rowModel: positions(1, Number.MIN_SAFE_INTEGER),
    rowDataAt: (index) => (index === 0 ? [1, "Ada"] : [null, null]),
    editingCell: ref(null),
    showTranspose: ref(false),
    transposeRowIndex: ref(null),
    gridRef: ref(undefined),
  });
}

test("cell selection does not read row data before a range exists", () => {
  let displayItemsReads = 0;
  const selection = useDataGridSelection({
    columns: computed(() => ["id", "name"]),
    rowModel: positions(1),
    rowDataAt: () => {
      displayItemsReads++;
      return [1, "Ada"];
    },
    editingCell: ref(null),
    showTranspose: ref(false),
    transposeRowIndex: ref(null),
    gridRef: ref(undefined),
  });

  assert.equal(selection.hasCellSelection.value, false);
  assert.equal(displayItemsReads, 0);
});

test("all-cell selection excludes the quick entry draft row from selected data", () => {
  const selection = createSelectionWithDraftRow();

  selection.selectAllCells();

  assert.deepEqual(selection.selectedCells.value, {
    columns: ["id", "name"],
    rows: [[1, "Ada"]],
  });
  assert.equal(selection.selectedCellCount.value, 2);
});

test("column selection excludes the quick entry draft row from selected data", () => {
  const selection = createSelectionWithDraftRow();

  selection.selectColumn(1);

  assert.deepEqual(selection.selectedCells.value, {
    columns: ["name"],
    rows: [["Ada"]],
  });
  assert.equal(selection.selectedCellCount.value, 1);
});

test("discrete draft cell selection is excluded from selected cell count", () => {
  const selection = createSelectionWithDraftRow();

  selection.selectSingleCell(1, 0);
  selection.handleDataCellMousedown(1, 1, Number.MIN_SAFE_INTEGER, mouseEvent({ ctrlKey: true }));

  assert.deepEqual(selection.selectedCells.value, {
    columns: [],
    rows: [],
  });
  assert.equal(selection.selectedCellCount.value, 0);
  assert.equal(selection.hasCellSelection.value, false);
});

test("mixed discrete cell selection counts only real data cells", () => {
  const selection = createSelectionWithDraftRow();

  selection.selectSingleCell(0, 0);
  selection.handleDataCellMousedown(1, 1, Number.MIN_SAFE_INTEGER, mouseEvent({ ctrlKey: true }));

  assert.deepEqual(selection.selectedCells.value, {
    columns: ["id"],
    rows: [[1]],
  });
  assert.equal(selection.selectedCellCount.value, 1);
});

test("ctrl clicking cells toggles only the clicked cells", () => {
  const selection = createSelection();

  selection.selectSingleCell(0, 0);
  selection.handleDataCellMousedown(2, 2, 2, mouseEvent({ ctrlKey: true }));

  assert.equal(selection.cellIsSelected(0, 0), true);
  assert.equal(selection.cellIsSelected(2, 2), true);
  assert.equal(selection.cellIsSelected(1, 1), false);
  assert.equal(selection.selectedCellCount.value, 2);
});

test("shift clicking cells keeps range selection", () => {
  const selection = createSelection();

  selection.selectSingleCell(0, 0);
  selection.handleDataCellMousedown(2, 2, 2, mouseEvent({ shiftKey: true }));

  assert.equal(selection.cellIsSelected(0, 0), true);
  assert.equal(selection.cellIsSelected(1, 1), true);
  assert.equal(selection.cellIsSelected(2, 2), true);
  assert.equal(selection.selectedCellCount.value, 9);
});

test("position-only interaction does not read cells and sparse copies resolve only selected rows", () => {
  const reads: number[] = [];
  const rowModel = computed(() =>
    createGridRowModel({
      source: 100000,
      newRowMeta: [],
      newRowCount: 1,
      draftRowId: Number.MIN_SAFE_INTEGER,
      filter: "all",
      statusAt: () => {
        throw new Error("unexpected status lookup");
      },
    }),
  );
  const selection = useDataGridSelection({
    columns: computed(() => ["id", "name"]),
    rowModel,
    rowDataAt: (index) => {
      reads.push(index);
      return [index, "value" + index];
    },
    editingCell: ref(null),
    showTranspose: ref(false),
    transposeRowIndex: ref(null),
    gridRef: ref(undefined),
  });
  selection.selectAllCells();
  assert.equal(selection.selectedCellCount.value, 200002);
  selection.selectRow(100000);
  assert.deepEqual([...selection.selectedRowIds.value], [-1]);
  selection.selectSingleCell(55000, 1);
  assert.equal(selection.selectedCellCount.value, 1);
  assert.deepEqual(reads, []);
  assert.deepEqual(selection.selectedCells.value.rows, [["value55000"]]);
  assert.deepEqual(reads, [55000]);
  reads.length = 0;
  selection.selectedCellKeys.value = new Set(["99999:0", "1:1", "1:0", "100001:0"]);
  assert.equal(selection.selectedCellCount.value, 3);
  assert.deepEqual(reads, []);
  assert.deepEqual(selection.selectedCells.value.rows, [[1, "value1"], [99999]]);
  assert.deepEqual(reads, [1, 99999]);
});

test("clearing the grid removes all selection types and resets Shift anchors", () => {
  const selection = createSelection();
  assert.equal(selection.clearAllSelections(), false);
  selection.selectSingleCell(0, 1);
  selection.extendCellSelectionTo(2, 2);
  assert.equal(selection.clearAllSelections(), true);
  assert.equal(selection.selectedCellCount.value, 0);
  assert.equal(selection.selectionFocus.value, null);
  selection.selectRow(2);
  selection.clearAllSelections();
  assert.equal(selection.hasRowSelection.value, false);
  assert.equal(selection.lastClickedRowIndex.value, null);
  selection.selectColumn(0);
  selection.clearAllSelections();
  assert.equal(selection.hasColumnSelection.value, false);
  selection.selectColumn(2, mouseEvent({ shiftKey: true }));
  assert.deepEqual([...selection.selectedColumnIndexes.value], [2]);
});
