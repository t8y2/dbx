import { effectScope, nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDataGridSearch } from "@/composables/useDataGridSearch";
import { dataGridSearchMatchKey as key } from "@/lib/dataGrid/canvasDataGridRenderer";

describe("grid search navigation and highlighting", () => {
  let scope: ReturnType<typeof effectScope>;

  beforeEach(() => {
    vi.useFakeTimers();
    scope = effectScope();
  });
  afterEach(() => {
    scope.stop();
    vi.useRealTimers();
  });

  async function settle() {
    await nextTick();
    await vi.advanceTimersByTimeAsync(160);
    await nextTick();
  }

  it("streams rows lazily and finds sparse cell keys beyond 32 bits without allocating a Set of hits", async () => {
    let scans = 0;
    const search = scope.run(() =>
      useDataGridSearch({
        columns: ["a", "b"],
        searchTarget: "data",
        rows: function* () {
          scans++;
          for (let i = 0; i <= 65536; i++) yield i;
        },
        getCellSearchText: (row, col) => (row % 2 === col ? "hit" : "miss"),
      }),
    )!;
    expect(scans).toBe(0);
    search.searchText.value = "Hit";
    await settle();
    const lookup = search.matchLookup.value;
    expect(lookup).not.toBeInstanceOf(Set);
    expect(lookup.size).toBe(65537);
    for (const i of [0, 1, 903, 32768, 65535, 65536]) {
      expect(lookup.has(key(i, i % 2))).toBe(true);
      expect(lookup.has(key(i, 1 - (i % 2)))).toBe(false);
      expect(search.matchAt(i)).toEqual({ kind: "cell", displayRow: i, col: i % 2 });
    }
    expect(lookup.has(key(-1, 0))).toBe(false);
    expect(lookup.has(key(65537, 1))).toBe(false);
    search.navigateMatch(-1);
    expect(search.currentMatch.value?.displayRow).toBe(65536);
    expect(scans).toBe(1);
    search.close();
    await nextTick();
    expect(search.matchLookup.value.size).toBe(0);
    expect(search.currentMatch.value).toBeNull();
  });

  it("preserves visual header order and avoids scanning rows for column-only search", async () => {
    const rows = vi.fn(() => [["x", "x", "x"]]);
    const search = scope.run(() =>
      useDataGridSearch({
        columns: ["xa", "xb", "xc"],
        rows,
        columnCandidates: [
          { actualIndex: 2, visibleIndex: 0, name: "xc" },
          { actualIndex: 0, visibleIndex: 1, name: "xa" },
        ],
        searchTarget: "columns",
        getCellSearchText: (row, col) => row[col],
      }),
    )!;
    search.searchText.value = "x";
    await settle();
    expect(rows).not.toHaveBeenCalled();
    expect(search.matchKeys.value).toEqual([key(-1, 2), key(-1, 0)]);
    expect(search.matchLookup.value.has(key(-1, 2))).toBe(true);
    expect(search.matchLookup.value.has(key(-1, 1))).toBe(false);
    search.navigateMatch(1);
    expect(search.currentMatch.value).toEqual({ kind: "column", displayRow: -1, col: 0 });
  });

  it("retains the selected match across edits and respects case and replacement scope", async () => {
    const rows = ref([
      ["Hit", "Hit"],
      ["hit", "Hit"],
      ["Hit", "Hit"],
    ]);
    const search = scope.run(() =>
      useDataGridSearch({
        columns: ["a", "b"],
        rows: function* () {
          yield* rows.value;
        },
        searchTarget: "data",
        literalQuery: true,
        caseSensitive: true,
        isCellSearchable: (_, col) => col === 0,
        getCellSearchText: (row, col) => row[col].toLowerCase(),
        getCellRawSearchText: (row, col) => row[col],
      }),
    )!;
    search.searchText.value = "Hit";
    await settle();
    expect(search.matchKeys.value).toEqual([key(0, 0), key(2, 0)]);
    search.navigateMatch(1);
    rows.value[1][0] = "Hit";
    await nextTick();
    expect(search.currentMatchIndex.value).toBe(2);
    expect(search.currentMatch.value?.displayRow).toBe(2);
    expect(search.matchLookup.value.has(key(1, 1))).toBe(false);
    expect(search.matchLookup.value.has(key(1, 0))).toBe(true);
  });
});
