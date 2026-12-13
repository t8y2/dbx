import { nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDataGridSearch } from "@/composables/useDataGridSearch";
import { buildVisibleColumnSearchCandidates, type DataGridSearchTarget } from "@/lib/dataGrid/dataGridColumnSearch";
import { clearDataGridSearchStates, createDataGridSearchScopeKey, loadDataGridSearchState, saveDataGridSearchState } from "@/lib/dataGrid/dataGridSearchStatePersistence";

afterEach(() => {
  vi.useRealTimers();
});

async function flushSearchDebounce() {
  await nextTick();
  vi.runOnlyPendingTimers();
  await nextTick();
  await nextTick();
}

describe("useDataGridSearch", () => {
  it("supports literal case-sensitive replacement searches without column-name matches", async () => {
    vi.useFakeTimers();
    const sensitive = ref(true);
    const search = useDataGridSearch({
      columns: ["HIT", "value"],
      rows: [
        ["HIT", "hit hit"],
        [" hit ", "hit"],
      ],
      getCellSearchText: (row, col) => row[col].toLowerCase(),
      getCellRawSearchText: (row, col) => row[col],
      caseSensitive: sensitive,
      literalQuery: true,
      includeColumnMatches: false,
      isCellSearchable: (_row, col) => col === 0,
    });
    search.searchText.value = "HIT";
    await flushSearchDebounce();
    expect(search.matches.value).toEqual([{ kind: "cell", displayRow: 0, col: 0 }]);
    sensitive.value = false;
    await flushSearchDebounce();
    expect(search.matchCount.value).toBe(2);
    search.searchText.value = " hit ";
    await flushSearchDebounce();
    expect(search.matches.value).toEqual([{ kind: "cell", displayRow: 1, col: 0 }]);
  });
  it("degrades case-sensitive matching to case-insensitive without a raw-text provider", async () => {
    vi.useFakeTimers();
    const search = useDataGridSearch({
      columns: ["name"],
      rows: [["Alice"]],
      // No getCellRawSearchText: only the lowercase cache exists, so an
      // uppercase query must still match instead of never finding the cell.
      getCellSearchText: (row, col) => row[col].toLowerCase(),
      caseSensitive: true,
      literalQuery: false,
      includeColumnMatches: false,
    });
    search.searchText.value = "ALICE";
    await flushSearchDebounce();
    expect(search.matchCount.value).toBe(1);
  });

  it("debounces matching across columns and cells", async () => {
    vi.useFakeTimers();
    // getCellSearchText 契约：返回小写文本（调用方负责缓存小写副本）
    const search = useDataGridSearch({ columns: ["id", "name"], rows: [[1, "Alice"]], getCellSearchText: (row, column) => String(row[column] ?? "").toLowerCase() });
    search.searchText.value = "ali";
    await nextTick();
    expect(search.matches.value).toEqual([]);
    vi.advanceTimersByTime(150);
    await nextTick();
    expect(search.matches.value).toEqual([{ kind: "cell", displayRow: 0, col: 1 }]);
    // matchSet 用数值 key：(displayRow+1)*65536+col
    expect(search.matchSet.value.has((0 + 1) * 65536 + 1)).toBe(true);
    expect(search.matchCount.value).toBe(1);
    expect(search.matchAt(0)).toEqual({ kind: "cell", displayRow: 0, col: 1 });
  });

  it("shares one scan between match keys, set, and current-match access", async () => {
    vi.useFakeTimers();
    const getCellSearchText = vi.fn((row: string[], column: number) => row[column]);
    const search = useDataGridSearch({ columns: ["left", "right"], rows: [["hit", "hit"]], getCellSearchText });
    search.searchText.value = "hit";
    await flushSearchDebounce();

    expect(search.matchSet.value.size).toBe(2);
    expect(search.currentMatch.value).toEqual({ kind: "cell", displayRow: 0, col: 0 });
    expect(search.matchCount.value).toBe(2);
    expect(getCellSearchText).toHaveBeenCalledTimes(2);
  });

  it("keys column-name matches with displayRow -1", async () => {
    vi.useFakeTimers();
    const search = useDataGridSearch({ columns: ["id", "name"], rows: [], getCellSearchText: () => "" });
    search.searchText.value = "nam";
    await nextTick();
    vi.advanceTimersByTime(150);
    await nextTick();
    expect(search.matches.value).toEqual([{ kind: "column", displayRow: -1, col: 1 }]);
    expect(search.matchSet.value.has((-1 + 1) * 65536 + 1)).toBe(true);
  });

  it("suggests columns and replaces only the active token", async () => {
    const columns = ref(["customer_id", "created_at"]);
    const search = useDataGridSearch({ columns, rows: [], getCellSearchText: () => "" });
    search.searchText.value = "status = cus";
    await nextTick();
    expect(search.suggestions.value).toEqual(["customer_id"]);
    expect(search.acceptSuggestion()).toBe(true);
    expect(search.searchText.value).toBe("status = customer_id");
  });

  it("navigates forward and backward with first/last wrapping", async () => {
    vi.useFakeTimers();
    const onNavigate = vi.fn();
    const search = useDataGridSearch({
      columns: ["left", "right"],
      rows: [
        ["hit", "hit"],
        ["none", "hit"],
      ],
      getCellSearchText: (row, column) => row[column],
      onNavigate,
    });
    search.searchText.value = "hit";
    await flushSearchDebounce();

    expect(search.currentMatchIndex.value).toBe(0);
    search.navigateMatch(1);
    expect(search.currentMatchIndex.value).toBe(1);
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: "cell", displayRow: 0, col: 1 });

    search.navigateMatch(-1);
    expect(search.currentMatchIndex.value).toBe(0);
    search.navigateMatch(-1);
    expect(search.currentMatchIndex.value).toBe(2);
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: "cell", displayRow: 1, col: 1 });

    search.navigateMatch(1);
    expect(search.currentMatchIndex.value).toBe(0);
  });

  it("resets navigation when results change or the query is cleared", async () => {
    vi.useFakeTimers();
    const rows = ref([["hit"], ["hit"]]);
    const onNavigate = vi.fn();
    const search = useDataGridSearch({ columns: ["value"], rows, getCellSearchText: (row, column) => row[column], onNavigate });
    search.searchText.value = "hit";
    await flushSearchDebounce();
    search.navigateMatch(1);
    expect(search.currentMatchIndex.value).toBe(1);

    rows.value = [["hit"]];
    await nextTick();
    await nextTick();
    expect(search.currentMatchIndex.value).toBe(0);
    expect(search.currentMatch.value).toEqual({ kind: "cell", displayRow: 0, col: 0 });

    rows.value = [];
    await nextTick();
    expect(search.currentMatchIndex.value).toBe(-1);
    expect(search.currentMatch.value).toBeNull();

    rows.value = [["hit"]];
    await nextTick();
    search.searchText.value = "";
    await nextTick();
    expect(search.matches.value).toEqual([]);
    expect(search.currentMatchIndex.value).toBe(-1);
  });

  it("does not auto-navigate or reset match position when rows change without a query change (#13241)", async () => {
    vi.useFakeTimers();
    const rows = ref([
      ["hit", "other1"],
      ["hit", "other2"],
    ]);
    const onNavigate = vi.fn();
    const search = useDataGridSearch({
      columns: ["id", "extra"],
      rows,
      getCellSearchText: (row, column) => row[column],
      onNavigate,
    });
    search.searchText.value = "hit";
    await flushSearchDebounce();
    expect(search.currentMatchIndex.value).toBe(0);
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: "cell", displayRow: 0, col: 0 });

    // User navigates to match 1
    search.navigateMatch(1);
    expect(search.currentMatchIndex.value).toBe(1);
    expect(onNavigate).toHaveBeenCalledTimes(2);
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: "cell", displayRow: 1, col: 0 });

    // User edits an unrelated column on row 1 (or sets it to NULL), updating rows
    onNavigate.mockClear();
    rows.value = [
      ["hit", "other1"],
      ["hit", "null"],
    ];
    await nextTick();
    await nextTick();

    // Match position must remain at index 1 and onNavigate must NOT be called
    expect(search.currentMatchIndex.value).toBe(1);
    expect(search.currentMatch.value).toEqual({ kind: "cell", displayRow: 1, col: 0 });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("preserves match index without onNavigate when cell is set to null or rows reload after commit (#13241)", async () => {
    vi.useFakeTimers();
    const rows = ref<Array<[string, string | null]>>([
      ["user-1", "val1"],
      ["user-2", "val2"],
    ]);
    const onNavigate = vi.fn();
    const search = useDataGridSearch({
      columns: ["_id", "status"],
      rows,
      getCellSearchText: (row, column) => (row[column] ?? "").toLowerCase(),
      onNavigate,
    });
    search.searchText.value = "user";
    await flushSearchDebounce();
    expect(search.currentMatchIndex.value).toBe(0);
    expect(onNavigate).toHaveBeenCalledTimes(1);

    // Navigate to second document
    search.navigateMatch(1);
    expect(search.currentMatchIndex.value).toBe(1);
    expect(onNavigate).toHaveBeenCalledTimes(2);

    // Set field to null
    onNavigate.mockClear();
    rows.value = [
      ["user-1", "val1"],
      ["user-2", null],
    ];
    await nextTick();
    await nextTick();
    expect(search.currentMatchIndex.value).toBe(1);
    expect(onNavigate).not.toHaveBeenCalled();

    // Reload after commit with fresh objects but same data
    rows.value = [
      ["user-1", "val1"],
      ["user-2", null],
    ];
    await nextTick();
    await nextTick();
    expect(search.currentMatchIndex.value).toBe(1);
    expect(onNavigate).not.toHaveBeenCalled();
  });
});

describe("useDataGridSearch persistence (#8524)", () => {
  const COLUMNS = ["left", "right"];
  const SCOPE = createDataGridSearchScopeKey(COLUMNS);
  const ROWS = [
    ["hit", "hit"],
    ["none", "hit"],
  ];

  function createSearch({ onNavigate = vi.fn(), persistenceKey = "tab-1" as string | undefined } = {}) {
    const search = useDataGridSearch({
      columns: COLUMNS,
      rows: ROWS,
      getCellSearchText: (row: string[], column: number) => row[column],
      onNavigate,
      persistenceKey,
      persistenceScopeKey: () => SCOPE,
    });
    return { search, onNavigate };
  }

  beforeEach(() => clearDataGridSearchStates());

  it("persists the query, overlay and match index as the user searches", async () => {
    vi.useFakeTimers();
    const { search } = createSearch();
    search.overlayVisible.value = true;
    search.searchText.value = "hit";
    await flushSearchDebounce();
    search.navigateMatch(1);
    await nextTick();

    const saved = loadDataGridSearchState("tab-1", SCOPE);
    expect(saved).toMatchObject({ searchText: "hit", deferredSearchText: "hit", overlayVisible: true, currentMatchIndex: 1 });
  });

  it("restores text, overlay and match index without auto-navigating or debouncing", async () => {
    const { search, onNavigate } = createSearch();
    saveDataGridSearchState("tab-1", { scopeKey: SCOPE, searchText: "hit", deferredSearchText: "hit", overlayVisible: true, currentMatchIndex: 2 });

    expect(search.restorePersistedState()).toBe(true);
    // No advanceTimersByTime: the restore bypasses the debounce entirely.
    await nextTick();
    await nextTick();

    expect(search.overlayVisible.value).toBe(true);
    expect(search.deferredSearchText.value).toBe("hit");
    expect(search.matchCount.value).toBe(3);
    expect(search.currentMatchIndex.value).toBe(2);
    // The grid's own scroll restore owns the viewport when returning to a tab.
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("clamps a stale restored match index", async () => {
    const { search } = createSearch();
    saveDataGridSearchState("tab-1", { scopeKey: SCOPE, searchText: "none", deferredSearchText: "none", overlayVisible: true, currentMatchIndex: 9 });

    search.restorePersistedState();
    await nextTick();
    await nextTick();

    expect(search.matchCount.value).toBe(1);
    expect(search.currentMatchIndex.value).toBe(0);
  });

  it("does not reopen the suggestion popup on restore", async () => {
    const { search } = createSearch();
    saveDataGridSearchState("tab-1", { scopeKey: SCOPE, searchText: "le", deferredSearchText: "le", overlayVisible: true, currentMatchIndex: 0 });

    search.restorePersistedState();
    await nextTick();

    // "le" prefixes the "left" column, so the non-restore path would suggest it.
    expect(search.suggestions.value).toEqual([]);
    expect(search.suggestionIndex.value).toBe(-1);
  });

  it("does not restore across a column signature change", () => {
    const { search } = createSearch();
    saveDataGridSearchState("tab-1", { scopeKey: createDataGridSearchScopeKey(["renamed"]), searchText: "hit", deferredSearchText: "hit", overlayVisible: true, currentMatchIndex: 0 });

    expect(search.restorePersistedState()).toBe(false);
    expect(search.searchText.value).toBe("");
  });

  it("lets a keystroke during the restore window cancel the token", async () => {
    vi.useFakeTimers();
    const { search, onNavigate } = createSearch();
    saveDataGridSearchState("tab-1", { scopeKey: SCOPE, searchText: "hit", deferredSearchText: "hit", overlayVisible: true, currentMatchIndex: 2 });

    search.restorePersistedState();
    search.searchText.value = "none";
    await flushSearchDebounce();

    // Normal typing behaviour resumes: debounced, auto-navigated, index reset.
    expect(search.deferredSearchText.value).toBe("none");
    expect(search.currentMatchIndex.value).toBe(0);
    expect(onNavigate).toHaveBeenCalled();
  });

  it("clears the persisted entry when the search bar is closed", async () => {
    vi.useFakeTimers();
    const { search } = createSearch();
    search.overlayVisible.value = true;
    search.searchText.value = "hit";
    await flushSearchDebounce();
    expect(loadDataGridSearchState("tab-1", SCOPE)).toBeDefined();

    search.close();
    await nextTick();
    expect(loadDataGridSearchState("tab-1", SCOPE)).toBeUndefined();
  });

  it("opts out entirely when the host passes no persistence key", async () => {
    vi.useFakeTimers();
    // Built without the helper: an explicit `undefined` argument would hit its
    // default and silently re-enable persistence.
    const search = useDataGridSearch({
      columns: COLUMNS,
      rows: ROWS,
      getCellSearchText: (row: string[], column: number) => row[column],
    });
    search.overlayVisible.value = true;
    search.searchText.value = "hit";
    await flushSearchDebounce();

    expect(search.restorePersistedState()).toBe(false);
    expect(loadDataGridSearchState("tab-1", SCOPE)).toBeUndefined();
  });
});

describe("useDataGridSearch IME composition", () => {
  function createSearch() {
    const onNavigate = vi.fn();
    const search = useDataGridSearch({
      columns: ["id", "name"],
      rows: [["1", "Alice"]],
      getCellSearchText: (row: string[], column: number) => row[column].toLowerCase(),
      onNavigate,
    });
    return { search, onNavigate };
  }

  function keydown(init: { key: string; isComposing?: boolean; keyCode?: number }): KeyboardEvent & { preventDefault: ReturnType<typeof vi.fn> } {
    return { ...init, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent & { preventDefault: ReturnType<typeof vi.fn> };
  }

  it("leaves Tab to the input method while a composition is active", () => {
    const { search } = createSearch();
    // A column-prefix suggestion would otherwise make Tab accept it.
    search.searchText.value = "na";

    const event = keydown({ key: "Tab", isComposing: true });
    search.onKeydown(event);

    // The IME owns Tab: never swallow it, never accept a suggestion for the
    // not-yet-committed pinyin.
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it("leaves Enter and arrows to the input method while a composition is active", async () => {
    vi.useFakeTimers();
    const { search, onNavigate } = createSearch();
    search.searchText.value = "ali";
    await flushSearchDebounce();
    // The debounced query auto-navigates to its first match; drop that call so
    // the assertion below only observes navigation caused by the keydown.
    onNavigate.mockClear();

    for (const key of ["Enter", "ArrowDown", "ArrowUp"]) {
      const event = keydown({ key, isComposing: true });
      search.onKeydown(event);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("treats the keyCode 229 / Process fallback as a composition", () => {
    // Some engines report an active composition through keyCode 229 /
    // "Process" instead of `isComposing`. (The Enter WebKit sends *after*
    // compositionend is covered at the component level in
    // DataGridSearchIme.spec.ts: only the search bar sees composition events.)
    const { search } = createSearch();
    for (const event of [keydown({ key: "Enter", keyCode: 229 }), keydown({ key: "Process" })]) {
      search.onKeydown(event);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
  });

  it("keeps normal shortcut handling once the composition commits", () => {
    const { search } = createSearch();
    search.searchText.value = "ali";
    vi.useFakeTimers();

    const event = keydown({ key: "Enter" });
    search.onKeydown(event);

    // A committed query still navigates as before.
    expect(event.preventDefault).toHaveBeenCalled();
  });
});

describe("useDataGridSearch column-name target (#16621)", () => {
  beforeEach(() => clearDataGridSearchStates());

  it("isolates data-only and column-name searches and switches immediately on target change", async () => {
    vi.useFakeTimers();
    const searchTarget = ref<DataGridSearchTarget>("data");
    const caseSensitive = ref(false);
    const onNavigate = vi.fn();
    const columns = ["id", "order_status", "hidden_status", "Payment_Status"];
    const visibleColumnIndexes = [0, 3, 1];
    const search = useDataGridSearch({
      columns,
      rows: [["status_cell", "ok", "x", "done"]],
      getCellSearchText: (row, col) => row[col].toLowerCase(),
      searchTarget,
      caseSensitive,
      columnCandidates: () => buildVisibleColumnSearchCandidates({ columns, visibleColumnIndexes }),
      onNavigate,
    });

    search.searchText.value = "status";
    await flushSearchDebounce();
    // Default "data" target matches only cell values, not column headers.
    expect(search.matches.value).toEqual([{ kind: "cell", displayRow: 0, col: 0 }]);

    // Switching to "columns" resolves immediately without debounce, follows visible order, and excludes hidden columns.
    onNavigate.mockClear();
    searchTarget.value = "columns";
    await nextTick();
    await nextTick();
    expect(search.suggestions.value).toEqual([]);
    expect(search.matches.value).toEqual([
      { kind: "column", displayRow: -1, col: 3 },
      { kind: "column", displayRow: -1, col: 1 },
    ]);
    expect(search.currentMatchIndex.value).toBe(0);
    expect(onNavigate).toHaveBeenCalledWith({ kind: "column", displayRow: -1, col: 3 });

    // Case-sensitive matching applies to column names without requiring getCellRawSearchText.
    search.searchText.value = "Payment";
    await flushSearchDebounce();
    expect(search.matchCount.value).toBe(1);
    caseSensitive.value = true;
    await nextTick();
    await nextTick();
    expect(search.matches.value).toEqual([{ kind: "column", displayRow: -1, col: 3 }]);
    search.searchText.value = "payment";
    await flushSearchDebounce();
    expect(search.matchCount.value).toBe(0);
  });

  it("navigates column matches with ArrowDown/ArrowUp and persists/resets searchTarget", async () => {
    vi.useFakeTimers();
    const searchTarget = ref<DataGridSearchTarget>("columns");
    const onNavigate = vi.fn();
    const columns = ["id", "user_id", "order_id"];
    const scope = createDataGridSearchScopeKey(columns);
    const search = useDataGridSearch({
      columns,
      rows: [["1", "2", "3"]],
      getCellSearchText: (row, col) => row[col].toLowerCase(),
      searchTarget,
      columnCandidates: () => buildVisibleColumnSearchCandidates({ columns, visibleColumnIndexes: [0, 1, 2] }),
      onNavigate,
      persistenceKey: "tab-col",
      persistenceScopeKey: scope,
    });

    search.overlayVisible.value = true;
    search.searchText.value = "id";
    await flushSearchDebounce();
    expect(search.matchCount.value).toBe(3);

    const arrowDown = { key: "ArrowDown", preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
    search.onKeydown(arrowDown);
    expect(arrowDown.preventDefault).toHaveBeenCalled();
    expect(search.currentMatchIndex.value).toBe(1);
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: "column", displayRow: -1, col: 1 });

    const arrowUp = { key: "ArrowUp", preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
    search.onKeydown(arrowUp);
    expect(search.currentMatchIndex.value).toBe(0);

    await nextTick();
    expect(loadDataGridSearchState("tab-col", scope)).toMatchObject({ searchTarget: "columns", searchText: "id", currentMatchIndex: 0 });

    // Restoring into a fresh composable restores searchTarget = "columns" without auto-navigating.
    const restoredTarget = ref<DataGridSearchTarget>("data");
    const restoredOnNavigate = vi.fn();
    const restored = useDataGridSearch({
      columns,
      rows: [["1", "2", "3"]],
      getCellSearchText: (row, col) => row[col].toLowerCase(),
      searchTarget: restoredTarget,
      columnCandidates: () => buildVisibleColumnSearchCandidates({ columns, visibleColumnIndexes: [0, 1, 2] }),
      onNavigate: restoredOnNavigate,
      persistenceKey: "tab-col",
      persistenceScopeKey: scope,
    });
    expect(restored.restorePersistedState()).toBe(true);
    await nextTick();
    await nextTick();
    expect(restoredTarget.value).toBe("columns");
    expect(restored.matchCount.value).toBe(3);
    expect(restoredOnNavigate).not.toHaveBeenCalled();

    // Closing resets searchTarget back to "data" and clears persisted state.
    restored.close();
    await nextTick();
    expect(restoredTarget.value).toBe("data");
    expect(loadDataGridSearchState("tab-col", scope)).toBeUndefined();
  });
});
