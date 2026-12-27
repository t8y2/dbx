import { computed, getCurrentScope, isRef, nextTick, onScopeDispose, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from "vue";
import { dataGridSearchMatchKey } from "@/lib/dataGrid/canvasDataGridRenderer";
import { findMatchingGridColumns, type DataGridColumnSearchCandidate, type DataGridSearchTarget } from "@/lib/dataGrid/dataGridColumnSearch";
import { loadDataGridSearchState, saveDataGridSearchState } from "@/lib/dataGrid/dataGridSearchStatePersistence";
import { dataGridReplacementPattern } from "@/lib/dataGrid/dataGridReplace";

export type DataGridSearchMatch = {
  kind: "cell" | "column";
  displayRow: number;
  col: number;
};

const SEARCH_MATCH_KEY_BASE = 65536;

export type UseDataGridSearchOptions<Row> = {
  columns: MaybeRefOrGetter<readonly string[]>;
  suggestionColumns?: MaybeRefOrGetter<readonly string[]>;
  rows: MaybeRefOrGetter<Iterable<Row>>;
  /** 必须返回小写文本（查询词已小写）。调用方可据此缓存小写副本，
   * 避免每次按键对全部单元格重新分配 toLowerCase 字符串。 */
  getCellSearchText: (row: Row, columnIndex: number) => string;
  getCellRawSearchText?: (row: Row, columnIndex: number) => string;
  caseSensitive?: MaybeRefOrGetter<boolean>;
  literalQuery?: MaybeRefOrGetter<boolean>;
  includeColumnMatches?: MaybeRefOrGetter<boolean>;
  /** 显式搜索目标："data" 仅匹配单元格数据，"columns" 仅匹配列标题；省略时保持既有混合行为。 */
  searchTarget?: Ref<DataGridSearchTarget> | (() => DataGridSearchTarget) | DataGridSearchTarget;
  /** 按当前视觉顺序提供的可见列候选，供字段名查找匹配并排除隐藏列。 */
  columnCandidates?: MaybeRefOrGetter<readonly DataGridColumnSearchCandidate[]>;
  isCellSearchable?: (row: Row, columnIndex: number) => boolean;
  debounceMs?: number;
  onNavigate?: (match: DataGridSearchMatch) => void;
  /** 按标签页键控的持久化键；不传则该宿主不参与搜索状态保留。 */
  persistenceKey?: MaybeRefOrGetter<string | undefined>;
  /** 列签名，用于避免把陈旧搜索恢复到结构不同的结果上。 */
  persistenceScopeKey?: MaybeRefOrGetter<string>;
};

const SEARCH_TOKEN_SEPARATOR = /[\s,()><=!&|]+/;
const SEARCH_TOKEN_SUFFIX = /([^\s,()><=!&|]+)$/;
const SEARCH_PAIRS: Record<string, string> = { "'": "'", '"': '"', "(": ")" };
// limitDataGridCellDisplay appends this marker when it caps a cell's display
// text; a search miss on such a cell can hide a match past the cut (#11956).
const TRUNCATED_CELL_SUFFIX = "...";

export function useDataGridSearch<Row>(options: UseDataGridSearchOptions<Row>) {
  const searchText = ref("");
  const deferredSearchText = ref("");
  const overlayVisible = ref(false);
  const currentMatchIndex = ref(-1);
  const suggestions = ref<string[]>([]);
  const suggestionIndex = ref(-1);
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  // Case-sensitive matching needs the raw (non-lowercased) cell text. Without a
  // raw-text provider only the lowercase cache exists, so degrade to
  // case-insensitive instead of never matching uppercase input. Column names are
  // always available in their original casing.
  const effectiveCaseSensitive = computed(() => !!toValue(options.caseSensitive) && (toValue(options.searchTarget) === "columns" || !!toValue(options.literalQuery) || !!options.getCellRawSearchText));

  const matchKeys = computed(() => {
    const query = deferredSearchText.value;
    const keys: number[] = [];
    if (!query) return keys;

    const addMatch = (displayRow: number, col: number) => {
      const key = dataGridSearchMatchKey(displayRow, col);
      keys.push(key);
    };
    const columns = toValue(options.columns);
    const sensitive = effectiveCaseSensitive.value;
    const target = toValue(options.searchTarget);
    const matchColumnsOnly = target === "columns";
    const includeColumns = matchColumnsOnly || (target === undefined && toValue(options.includeColumnMatches) !== false);
    const includeCells = !matchColumnsOnly;
    const pattern = !matchColumnsOnly && toValue(options.literalQuery) ? dataGridReplacementPattern(query, sensitive) : undefined;
    const includes = (value: string) => {
      if (!pattern) return (sensitive ? value : value.toLowerCase()).includes(query);
      pattern.lastIndex = 0;
      return pattern.test(value);
    };
    if (includeColumns) {
      if (matchColumnsOnly || options.columnCandidates) {
        const candidates = options.columnCandidates ? toValue(options.columnCandidates) : columns.map((name, index) => ({ actualIndex: index, visibleIndex: index, name }));
        for (const match of findMatchingGridColumns(candidates, query, { caseSensitive: sensitive })) {
          addMatch(-1, match.actualIndex);
        }
      } else {
        columns.forEach((column, col) => {
          if (includes(column)) addMatch(-1, col);
        });
      }
    }
    if (includeCells) {
      let displayRow = 0;
      for (const row of toValue(options.rows)) {
        for (let col = 0; col < columns.length; col++) {
          if (options.isCellSearchable && !options.isCellSearchable(row, col)) continue;
          const text = (pattern || sensitive) && options.getCellRawSearchText ? options.getCellRawSearchText(row, col) : options.getCellSearchText(row, col);
          // Ordinary cell search already reads normalized text from the row cache.
          if (pattern || sensitive ? includes(text) : text.includes(query)) {
            addMatch(displayRow, col);
            continue;
          }
          // The cached display text may be truncated (hosts cap cell display
          // length), so a plain miss can hide a match that sits past the cut.
          // Re-check the full raw value of truncated cells — but not in replace
          // mode, whose raw provider and scope stay display-driven.
          if (!pattern && text.endsWith(TRUNCATED_CELL_SUFFIX) && options.getCellRawSearchText && includes(options.getCellRawSearchText(row, col))) {
            addMatch(displayRow, col);
          }
        }
        displayRow++;
      }
    }
    return keys;
  });
  const matchSet = computed(() => new Set(matchKeys.value));
  const matchLookup = computed(() => {
    const keys = matchKeys.value;
    // Column hits follow visual order. Cell-only hits are already sorted by
    // (displayRow, actualColumn), so a second full-size hash table is redundant.
    if (keys.length && keys[0] < SEARCH_MATCH_KEY_BASE) return matchSet.value;
    return {
      size: keys.length,
      has: (key: number) => cellMatchIndex(keys, key) >= 0,
    };
  });
  const matches = computed<DataGridSearchMatch[]>(() => matchKeys.value.map(dataGridSearchMatchFromKey));
  const matchCount = computed(() => matchKeys.value.length);

  function matchAt(index: number): DataGridSearchMatch | null {
    const key = matchKeys.value[index];
    return key === undefined ? null : dataGridSearchMatchFromKey(key);
  }

  const currentMatch = computed(() => matchAt(currentMatchIndex.value));

  function clearTimer() {
    if (searchTimer !== undefined) clearTimeout(searchTimer);
    searchTimer = undefined;
  }

  // A single-use token rather than a boolean flag: it is immune to Vue's async
  // watcher flush and self-invalidates if the user types during the restore window.
  let restoreToken: { searchText: string; matchIndex: number } | null = null;
  let lastMatchKeys: number[] = [];
  let userQueryRevision = 0;
  let lastHandledUserQueryRevision = 0;

  watch([searchText, () => toValue(options.caseSensitive), () => toValue(options.literalQuery), () => toValue(options.searchTarget)], ([value], [prevValue]) => {
    clearTimer();
    const target = toValue(options.searchTarget);
    const isColumnTarget = target === "columns";
    const literal = !isColumnTarget && !!toValue(options.literalQuery);
    const text = literal ? value : value.trim();
    const query = literal || effectiveCaseSensitive.value ? text : text.toLowerCase();
    const restoring = restoreToken !== null && restoreToken.searchText === value;
    if (!restoring) {
      userQueryRevision++;
    }
    const immediateOptionChange = !restoring && value === prevValue;
    if (!query) deferredSearchText.value = "";
    // Restoring is not typing: resolve the query now so the row set (and, in
    // "filter" search mode, the content height) is settled before the grid's
    // scroll restore measures it. Switching scope or case-sensitivity on an
    // existing query also resolves immediately.
    else if (restoring || immediateOptionChange) deferredSearchText.value = query;
    else searchTimer = setTimeout(() => (deferredSearchText.value = query), options.debounceMs ?? 150);

    if (restoring) {
      // Returning to a tab must not reopen the typeahead popup.
      suggestions.value = [];
      suggestionIndex.value = -1;
      return;
    }
    // The user typed before the restore resolved: drop the token so the query they
    // are writing keeps the normal debounce, index reset and auto-navigate.
    restoreToken = null;

    if (literal || isColumnTarget) {
      suggestions.value = [];
      suggestionIndex.value = -1;
      return;
    }

    const lastToken = value.trim().split(SEARCH_TOKEN_SEPARATOR).pop()?.toLowerCase() ?? "";
    suggestions.value = lastToken
      ? toValue(options.suggestionColumns ?? options.columns)
          .filter((column) => column.toLowerCase().startsWith(lastToken) && column.toLowerCase() !== lastToken)
          .slice(0, 8)
      : [];
    suggestionIndex.value = suggestions.value.length ? 0 : -1;
  });

  watch(matchKeys, (value) => {
    const restored = restoreToken;
    restoreToken = null;
    const isUserQuery = userQueryRevision !== lastHandledUserQueryRevision;
    lastHandledUserQueryRevision = userQueryRevision;

    if (!value.length) {
      currentMatchIndex.value = -1;
      lastMatchKeys = [];
      return;
    }
    if (restored) {
      // Re-entering the tab must not scroll to the first match: the grid's own
      // scroll restore owns the viewport (#8524). Clamp because the match list may
      // have shifted while the tab was away.
      currentMatchIndex.value = Math.min(Math.max(restored.matchIndex, 0), value.length - 1);
      lastMatchKeys = value;
      return;
    }
    if (isUserQuery) {
      currentMatchIndex.value = 0;
      lastMatchKeys = value;
      const firstMatch = matchAt(0);
      if (firstMatch) nextTick(() => options.onNavigate?.(firstMatch));
      return;
    }

    // Rows or cell edits changed the underlying data without a search query change:
    // retain the current match position and do not navigate/scroll the viewport (#13241).
    if (lastMatchKeys.length > 0 && currentMatchIndex.value >= 0 && currentMatchIndex.value < lastMatchKeys.length) {
      const prevKey = lastMatchKeys[currentMatchIndex.value];
      const nextIndex = value[0] < SEARCH_MATCH_KEY_BASE ? value.indexOf(prevKey) : cellMatchIndex(value, prevKey);
      if (nextIndex >= 0) {
        currentMatchIndex.value = nextIndex;
        lastMatchKeys = value;
        return;
      }
    }
    currentMatchIndex.value = Math.min(Math.max(currentMatchIndex.value, 0), value.length - 1);
    lastMatchKeys = value;
  });

  function acceptSuggestion(index = suggestionIndex.value) {
    const suggestion = suggestions.value[index];
    if (!suggestion) return false;
    const token = searchText.value.match(SEARCH_TOKEN_SUFFIX)?.[1];
    if (token) searchText.value = searchText.value.slice(0, -token.length) + suggestion;
    suggestions.value = [];
    suggestionIndex.value = -1;
    return true;
  }

  function navigateSuggestion(delta: number) {
    if (!suggestions.value.length) return;
    suggestionIndex.value = Math.min(Math.max(suggestionIndex.value + delta, 0), suggestions.value.length - 1);
  }

  function navigateMatch(delta: number) {
    const count = matchKeys.value.length;
    if (!count) return;
    // Results may change between input and navigation; recover from a stale index in the requested direction.
    const currentIndex = currentMatchIndex.value >= 0 && currentMatchIndex.value < count ? currentMatchIndex.value : delta < 0 ? 0 : -1;
    currentMatchIndex.value = (((currentIndex + delta) % count) + count) % count;
    const match = currentMatch.value;
    if (match) options.onNavigate?.(match);
  }

  function close() {
    clearTimer();
    overlayVisible.value = false;
    searchText.value = "";
    deferredSearchText.value = "";
    suggestions.value = [];
    if (isRef(options.searchTarget)) options.searchTarget.value = "data";
  }

  /**
   * Must be called from onMounted, never from the setup body: watch(matchKeys)
   * eagerly evaluates its source, and seeding a non-empty query would push
   * matchKeys past its empty-query early return into `options.rows`, which the
   * host declares later in its own setup (#8524).
   */
  function restorePersistedState(): boolean {
    const key = toValue(options.persistenceKey);
    if (!key) return false;
    const state = loadDataGridSearchState(key, toValue(options.persistenceScopeKey) ?? "");
    if (!state) return false;
    overlayVisible.value = state.overlayVisible;
    // Arm the restore token before mutating searchTarget / searchText so the
    // batched watcher flush treats both mutations as part of the restore.
    if (state.searchText) {
      restoreToken = { searchText: state.searchText, matchIndex: state.currentMatchIndex };
    }
    if (isRef(options.searchTarget) && (state.searchTarget === "data" || state.searchTarget === "columns")) {
      options.searchTarget.value = state.searchTarget;
    }
    if (!state.searchText) return state.overlayVisible;
    searchText.value = state.searchText;
    return true;
  }

  if (options.persistenceKey) {
    watch(
      [searchText, deferredSearchText, overlayVisible, currentMatchIndex, () => toValue(options.searchTarget)],
      () => {
        const searchTarget = toValue(options.searchTarget);
        saveDataGridSearchState(toValue(options.persistenceKey), {
          scopeKey: toValue(options.persistenceScopeKey) ?? "",
          searchText: searchText.value,
          deferredSearchText: deferredSearchText.value,
          overlayVisible: overlayVisible.value,
          currentMatchIndex: currentMatchIndex.value,
          ...(searchTarget ? { searchTarget } : {}),
        });
      },
      { flush: "post" },
    );
  }

  function onKeydown(event: KeyboardEvent) {
    // Tab/Enter/arrows belong to the IME while a composition is active: the
    // composed text is not in `searchText` yet, so acting on it would resolve
    // suggestions or navigate matches for the *previous* query.
    if (event.isComposing || event.key === "Process" || event.keyCode === 229) return;
    const isColumnTarget = toValue(options.searchTarget) === "columns";
    if (!isColumnTarget) {
      const pair = SEARCH_PAIRS[event.key];
      const input = event.target as HTMLInputElement;
      if (pair && !event.ctrlKey && !event.metaKey && input?.setSelectionRange) {
        const start = input.selectionStart ?? 0;
        const end = input.selectionEnd ?? start;
        event.preventDefault();
        const selected = searchText.value.slice(start, end);
        searchText.value = `${searchText.value.slice(0, start)}${event.key}${selected}${pair}${searchText.value.slice(end)}`;
        nextTick(() => input.setSelectionRange(start + 1 + selected.length, start + 1 + selected.length));
        return;
      }
    }
    if (suggestions.value.length && event.key === "Tab") {
      event.preventDefault();
      acceptSuggestion();
    } else if (suggestions.value.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      navigateSuggestion(event.key === "ArrowDown" ? 1 : -1);
    } else if (isColumnTarget && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      navigateMatch(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      navigateMatch(event.shiftKey ? -1 : 1);
    }
  }

  if (getCurrentScope()) onScopeDispose(clearTimer);

  return { searchText, deferredSearchText, overlayVisible, currentMatchIndex, suggestions, suggestionIndex, matches, matchKeys, matchCount, matchAt, matchSet, matchLookup, currentMatch, acceptSuggestion, navigateSuggestion, navigateMatch, close, onKeydown, restorePersistedState };
}

function cellMatchIndex(keys: readonly number[], key: number) {
  let low = 0;
  let high = keys.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const value = keys[middle];
    if (value === key) return middle;
    if (value < key) low = middle + 1;
    else high = middle - 1;
  }
  return -1;
}

function dataGridSearchMatchFromKey(key: number): DataGridSearchMatch {
  const displayRow = Math.floor(key / SEARCH_MATCH_KEY_BASE) - 1;
  return {
    kind: displayRow === -1 ? "column" : "cell",
    displayRow,
    col: key % SEARCH_MATCH_KEY_BASE,
  };
}
