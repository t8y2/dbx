import { computed, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { buildGridDisplayRows, sourceRowStatus } from "../gridDisplayRows";

it("keeps positions and reverse lookups stable across edits when all rows are shown", () => {
  const dirty = shallowRef(new Set<number>());
  const source = Array.from({ length: 10000 }, (_, i) => i);
  const statusAt = vi.fn((index: number) => sourceRowStatus(false, Number(dirty.value.has(index))));
  const rows = computed(() => buildGridDisplayRows({ source, newRowMeta: [], newRowCount: 0, filter: "all", statusAt }));
  const positions = computed(() => new Map(rows.value.map((row) => [row.id, row.displayIndex])));
  const before = positions.value;
  dirty.value = new Set([45]);
  expect(positions.value).toBe(before);
  expect(positions.value.get(45)).toBe(45);
  expect(statusAt).not.toHaveBeenCalled();
  expect(statusAt(45)).toBe("edited");
});

it("recomputes filtered positions on edits, keeps the active row and prefers deletion over edits", () => {
  const dirty = shallowRef(new Set([7, 4]));
  const statusAt = (index: number) => sourceRowStatus(index === 4, Number(dirty.value.has(index)));
  const options = { source: [4, 7, 2, 5], newRowMeta: [], newRowCount: 0, statusAt };
  const rows = computed(() => buildGridDisplayRows({ ...options, filter: "edited", editingRowId: 2 }));
  expect(rows.value.map((row) => row.id)).toEqual([7, 2]);
  dirty.value = new Set([5]);
  expect(rows.value.map((row) => row.id)).toEqual([2, 5]);
  expect(buildGridDisplayRows({ ...options, filter: "deleted" }).map((row) => row.id)).toEqual([4]);
});

it("places pending rows and the quick-entry draft in filtered source order", () => {
  const options = { source: [3, 1], newRowMeta: [{ token: 1, placement: { anchorId: 1, position: "above" as const }, untouched: true }], newRowCount: 1, statusAt: () => "clean" as const };
  const refs = buildGridDisplayRows({ ...options, filter: "all", draftRowId: -99 });
  expect(refs.map((row) => [row.id, row.displayIndex])).toEqual([
    [3, 0],
    [-1, 1],
    [1, 2],
    [-99, 3],
  ]);
  expect(buildGridDisplayRows({ ...options, filter: "new" })).toEqual([{ id: -1, displayIndex: 0, newIndex: 0, isNew: true }]);
});
