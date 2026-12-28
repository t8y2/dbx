// pnpm exec vitest bench --run scripts/bench/gridInteractions.bench.ts
import { bench, describe } from "vitest";
import { createGridRowModel } from "@/lib/dataGrid/gridDisplayRows";
import { captureDataGridSelection, restoreDataGridSelection, type CaptureDataGridSelectionOptions } from "@/lib/dataGrid/dataGridSelectionPersistence";
import { sourceRowItem } from "@/lib/dataGrid/gridRowChanges";

const columns = Array.from({ length: 100 }, (_, i) => "col" + i);
const rows = Array.from({ length: 100_000 }, (_, i) => [i % 8, i, ...columns.slice(2)]);
const target = 90_000;
const base = { source: rows.length, filter: "all" as const, statusAt: () => "clean" as const };
const grid = createGridRowModel({ ...base, newRowCount: 0, newRowMeta: [] });
const options: CaptureDataGridSelectionOptions = {
  columns,
  rows,
  primaryKeys: [],
  visibleColumnIndexes: columns.map((_, i) => i),
  displayItems: grid.slice(),
  selectedRowIds: new Set(),
  selectedColumnIndexes: new Set(),
  selectedCellKeys: new Set(),
  selectionAnchor: { rowIndex: target, colIndex: 91 },
  selectionFocus: { rowIndex: target, colIndex: 91 },
  selectingAll: false,
};
const keyed = { ...options, primaryKeys: ["col1"] };
const range = { ...options, selectionFocus: { rowIndex: target - 8, colIndex: 95 } };
const snapshot = captureDataGridSelection(options)!;
const insert = { ...base, newRowMeta: [{ token: 1, placement: { anchorId: target, position: "below" as const } }], newRowCount: 1 };
const reversed = Array.from({ length: rows.length }, (_, i) => rows.length - i - 1);
const pasted = { ...base, newRowMeta: Array.from({ length: 2000 }, (_, i) => ({ token: i + 1, placement: null })), newRowCount: 2000 };
const dirty = new Map([[91, "edited"]]);
const clean = columns.map(() => false);
const config = { time: 100, iterations: 5, warmupTime: 1, warmupIterations: 1 };
describe("100k x 100 grid interactions", () => {
  bench(
    "capture cell without PK",
    () => {
      captureDataGridSelection(options);
    },
    config,
  );
  bench(
    "restore cell without PK",
    () => {
      restoreDataGridSelection({ ...options, snapshot });
    },
    config,
  );
  bench(
    "capture range with repeated leading column",
    () => {
      captureDataGridSelection(range);
    },
    config,
  );
  bench(
    "capture cell by PK",
    () => {
      captureDataGridSelection(keyed);
    },
    config,
  );
  bench(
    "anchored insert and locate",
    () => {
      createGridRowModel(insert).indexOf(-1);
    },
    config,
  );
  bench(
    "anchored insert in explicit row order",
    () => {
      createGridRowModel({ ...insert, source: reversed }).idAt(1);
    },
    config,
  );
  bench(
    "anchored insert filtered to pending rows",
    () => {
      createGridRowModel({ ...insert, filter: "new" }).idAt(0);
    },
    config,
  );
  bench(
    "append order for 2k pasted rows",
    () => {
      createGridRowModel(pasted).indexOf(-1);
    },
    config,
  );
  bench(
    "scroll 100 windows of 40 rows with edits",
    () => {
      for (let page = 0; page < 100; page++)
        for (const ref of grid.slice(page * 900, page * 900 + 40)) {
          if ("sourceIndex" in ref) sourceRowItem(ref, rows[ref.sourceIndex]!, ref.displayIndex % 10 === 0 ? dirty : undefined, false, clean);
        }
    },
    config,
  );
});
