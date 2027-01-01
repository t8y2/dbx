import { buildOrderedGridRows } from "../gridNewRowPlacement";
import { computed, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { sourceRowItem } from "../gridRowChanges";
import { createGridRowModel, filterGridRowOrder, sourceRowStatus } from "../gridDisplayRows";

it("keeps positions and reverse lookups stable across edits when all rows are shown", () => {
  const dirty = shallowRef(new Set<number>());
  const source = Array.from({ length: 10000 }, (_, i) => i);
  const statusAt = vi.fn((index: number) => sourceRowStatus(false, Number(dirty.value.has(index))));
  const rows = computed(() => createGridRowModel({ source, newRowMeta: [], newRowCount: 0, filter: "all", statusAt }));
  const before = rows.value;
  dirty.value = new Set([45]);
  expect(rows.value).toBe(before);
  expect(rows.value.indexOf(45)).toBe(45);
  expect(statusAt).not.toHaveBeenCalled();
  expect(statusAt(45)).toBe("edited");
});

it("recomputes filtered positions on edits, keeps the active row and prefers deletion over edits", () => {
  const dirty = shallowRef(new Set([7, 4]));
  const statusAt = (index: number) => sourceRowStatus(index === 4, Number(dirty.value.has(index)));
  const options = { source: [4, 7, 2, 5], newRowMeta: [], newRowCount: 0, statusAt };
  const rows = computed(() => createGridRowModel({ ...options, filter: "edited", editingRowId: 2 }));
  expect(rows.value.slice().map((row) => row.id)).toEqual([7, 2]);
  dirty.value = new Set([5]);
  expect(rows.value.slice().map((row) => row.id)).toEqual([2, 5]);
  expect(
    createGridRowModel({ ...options, filter: "deleted" })
      .slice()
      .map((row) => row.id),
  ).toEqual([4]);
});

it("places pending rows and the quick-entry draft in filtered source order", () => {
  const options = { source: [3, 1], newRowMeta: [{ token: 1, placement: { anchorId: 1, position: "above" as const }, untouched: true }], newRowCount: 1, statusAt: () => "clean" as const };
  const refs = createGridRowModel({ ...options, filter: "all", draftRowId: -99 });
  expect(refs.slice().map((row) => [row.id, row.displayIndex])).toEqual([
    [3, 0],
    [-1, 1],
    [1, 2],
    [-99, 3],
  ]);
  expect(createGridRowModel({ ...options, filter: "new" }).slice()).toEqual([{ id: -1, displayIndex: 0, newIndex: 0, isNew: true }]);
});

it("addresses natural rows, pending inserts and draft without reading edit state or enumerating source rows", () => {
  const statusAt = vi.fn(() => "clean" as const);
  const model = createGridRowModel({ source: 100_000, newRowMeta: [], newRowCount: 2, filter: "all", draftRowId: Number.MIN_SAFE_INTEGER, statusAt });
  expect(model.length).toBe(100_003);
  expect(model.dataLength).toBe(100_002);
  expect(model.slice(99_999).map((ref) => ref.id)).toEqual([99_999, -1, -2, Number.MIN_SAFE_INTEGER]);
  for (const index of [0, 99_999, 100_000, 100_001, 100_002]) expect(model.indexOf(model.at(index)!.id)).toBe(index);
  for (const index of [-1, 1.5, NaN, model.length]) expect(model.at(index)).toBeUndefined();
  for (const id of [-3, 1.5, NaN, 100_000]) expect(model.indexOf(id)).toBe(-1);
  expect(statusAt).not.toHaveBeenCalled();
});

it("composes filters without losing source indexes, anchored inserts or deletion precedence", () => {
  const source = filterGridRowOrder(
    filterGridRowOrder([5, 2, 4, 0, 1, 3], (i) => i !== 2),
    (i) => i > 0,
  );
  const model = createGridRowModel({
    source,
    newRowMeta: [
      { token: 7, placement: { anchorId: 4, position: "below" } },
      { token: 9, placement: { anchorId: -7, position: "above" } },
    ],
    newRowCount: 2,
    filter: "changed",
    statusAt: (i) => sourceRowStatus(i === 3, i === 5 ? 1 : 0),
  });
  expect(model.ids()).toEqual([5, -2, -1, 3]);
  expect([...model.rows()]).toEqual(model.slice());
  expect(model.indexOf(4)).toBe(-1);
  model.ids().forEach((id, i) => expect(model.indexOf(id)).toBe(i));
  expect(filterGridRowOrder(6, (i) => i % 2 === 0)).toEqual([0, 2, 4]);
});

it("projects changes on demand, shares clean rows and never mutates source cells", () => {
  const original = [4, "before", true];
  const clean = Object.freeze([false, false, false]) as boolean[];
  const ref = { id: 3, displayIndex: 1, sourceIndex: 3, isNew: false as const };
  const unchanged = sourceRowItem(ref, original, undefined, false, clean);
  expect(unchanged.data).toBe(original);
  expect(unchanged.isDirtyCol).toBe(clean);
  const changes = new Map<number, string | null>([
    [1, null],
    [2, "changed"],
    [7, "out of bounds"],
  ]);
  const changed = sourceRowItem(ref, original, changes, true, clean);
  expect(changed.status).toBe("deleted");
  expect(changed.data).toEqual([4, null, "changed"]);
  expect(changed.isDirtyCol).toEqual([false, true, true]);
  expect(original).toEqual([4, "before", true]);
  changes.clear();
  expect(sourceRowItem(ref, original, changes, false, clean).data).toBe(original);
});

it("matches full placement order and reverse lookup for nested and missing anchors", () => {
  let seed = 713;
  function pick(limit: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  }
  for (let trial = 0; trial < 120; trial++) {
    const size = pick(43);
    const newRowMeta = Array.from({ length: pick(30) + 1 }, (_, i) => ({
      token: 2 * i + 1,
      placement: pick(5) === 0 ? null : { anchorId: pick(3) === 0 ? -(2 * pick(i + 2) + 1) : pick(size + 3), position: pick(2) === 0 ? ("above" as const) : ("below" as const) },
    }));
    const options = { filter: "all" as const, statusAt: () => "clean" as const, newRowMeta, newRowCount: newRowMeta.length + 1, draftRowId: -1000 };
    const expected = createGridRowModel({ ...options, source: Array.from({ length: size }, (_, i) => i) });
    const actual = createGridRowModel({ ...options, source: size });
    expect(actual.ids()).toEqual(expected.ids());
    expect(actual.slice()).toEqual(expected.slice());
    expect(actual.ids().map((id) => actual.indexOf(id))).toEqual(expected.ids().map((_, i) => i));
    expect(actual.indexOf(size)).toBe(-1);
    expect(actual.indexOf(-options.newRowCount - 1)).toBe(-1);
  }
});

it("locates sparse inserts on a virtual result without allocating a full source order", () => {
  const source = 2 ** 32;
  const model = createGridRowModel({
    source,
    filter: "all",
    statusAt: () => "clean",
    newRowCount: 4,
    newRowMeta: [
      { token: 2, placement: { anchorId: 7, position: "below" } },
      { token: 3, placement: { anchorId: source - 1, position: "above" } },
      { token: 4, placement: { anchorId: -3, position: "above" } },
      { token: 5, placement: { anchorId: source, position: "below" } },
    ],
  });
  expect(model.slice(7, 10).map((item) => item.id)).toEqual([7, -1, 8]);
  expect(model.slice(source - 1).map((item) => item.id)).toEqual([source - 2, -3, -2, source - 1, -4]);
  expect(model.indexOf(source - 1)).toBe(source + 2);
  expect(model.indexOf(-2)).toBe(source + 1);
});

it("matches the full placement algorithm for sparse source orders, hidden anchors, pending chains and drafts", () => {
  let seed = 9024;
  function pick(limit: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  }
  for (let trial = 0; trial < 100; trial++) {
    const source = Array.from({ length: pick(40) }, (_, i) => i * 3).reverse();
    const newRowMeta = Array.from({ length: pick(18) + 1 }, (_, i) => ({
      token: 2 * i + 1,
      placement: pick(5) === 0 ? null : { anchorId: pick(3) === 0 ? -(2 * pick(i + 2) + 1) : 3 * pick(source.length + 3), position: pick(2) === 0 ? ("above" as const) : ("below" as const) },
    }));
    const newRowCount = newRowMeta.length + 1;
    const editingRowId = source[1];
    const statusAt = (i: number) => sourceRowStatus(i % 5 === 0, i % 2);
    for (const filter of ["all", "changed", "new"] as const) {
      const model = createGridRowModel({ source, newRowMeta, newRowCount, filter, editingRowId, statusAt, draftRowId: -900 });
      const expected = buildOrderedGridRows(source, newRowMeta, newRowCount)
        .map((row) => (row.kind === "new" ? -row.newIndex - 1 : row.sourceIndex))
        .filter((id) => id < 0 || id === editingRowId || filter === "all" || (filter === "changed" && statusAt(id) !== "clean"));
      expected.push(-900);
      expect(model.ids()).toEqual(expected);
      expect(model.slice().map((item) => item.id)).toEqual(expected);
      expect(expected.map(model.indexOf)).toEqual(expected.map((_, i) => i));
    }
  }
});

it("shows pending rows and the active edit without enumerating source statuses", () => {
  const options = {
    source: 2 ** 32,
    filter: "new" as const,
    newRowCount: 2,
    statusAt: () => {
      throw new Error("source rows cannot be new");
    },
  };
  const newRowMeta = [
    { token: 3, placement: { anchorId: 72, position: "below" as const } },
    { token: 4, placement: { anchorId: 72, position: "above" as const } },
  ];
  expect(createGridRowModel({ ...options, newRowMeta, editingRowId: 72 }).ids()).toEqual([-2, 72, -1]);
  expect(createGridRowModel({ ...options, newRowMeta }).ids()).toEqual([-2, -1]);
  expect(createGridRowModel({ ...options, newRowMeta: [] }).ids()).toEqual([-1, -2]);
  expect(createGridRowModel({ ...options, newRowMeta: [], editingRowId: 72 }).ids()).toEqual([72, -1, -2]);
});
