<script setup lang="ts">
import { ref, nextTick, onBeforeUnmount, watch } from "vue";
import { useI18n } from "vue-i18n";
import { EditorView } from "@codemirror/view";
import { EditorSelection } from "@codemirror/state";
import { setSearchQuery, openSearchPanel as cmOpenSearchPanel, findNext as cmFindNext, findPrevious as cmFindPrevious, replaceNext as cmReplaceNext, replaceAll as cmReplaceAll } from "@codemirror/search";
import { ChevronUp, ChevronDown, ChevronRight, TextSelect, X } from "@lucide/vue";
import { collectEditorSearchMatches, createEditorSearchMatchCounter, createEditorSearchQuery, replaceEditorSearchMatches, type EditorSearchMatch } from "@/lib/editor/editorSearchQuery";
import { appendSearchMatchSelection, findSearchMatch, isSearchAddSelectionModifier, selectionRangesForSearchMatches, type EditorSearchSelectionDirection } from "@/lib/editor/editorSearchSelection";
import { isReplaceAllShortcut } from "@/lib/editor/replaceAllShortcut";
import { formatShortcutDisplay } from "@/lib/editor/shortcutDisplay";
import ObjectSearchHistory from "@/components/ui/ObjectSearchHistory.vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { vNamingStyleSupport } from "@/directives/vNamingStyleSupport";

const props = defineProps<{
  view: EditorView | null;
  tone?: "app" | "editor";
  docked?: boolean;
  findHistory?: boolean;
  switchToResults?: (text: string) => boolean;
}>();

const emit = defineEmits<{
  open: [];
  close: [];
}>();

const { t } = useI18n();
const settingsStore = useSettingsStore();

const searchVisible = ref(false);
const searchText = ref("");
const replaceText = ref("");
const showReplace = ref(false);
const caseSensitive = ref(false);
const useRegex = ref(false);
const wholeWord = ref(false);
const matchCount = ref(0);
const currentMatchIndex = ref(0);
const searchHistory = ref<InstanceType<typeof ObjectSearchHistory>>();
const searchInputRef = ref<HTMLInputElement>();
const replaceInputRef = ref<HTMLInputElement>();
const caseButtonRef = ref<HTMLButtonElement>();
const selectionLimitReached = ref(false);

// Scoped search: restrict find/replace to the original selection range
let searchScopeFrom: number | null = null;
let searchScopeTo: number | null = null;
const inSelectionScope = ref(false);

const SEARCH_UPDATE_DELAY_MS = 120;
// When the panel is opening, push the first match-count pass past the enter
// transition (150ms) so the O(document) count does not contend with the
// animation's first frames and cause dropped frames on large documents.
const SEARCH_OPEN_DELAY_MS = 200;
const DOCUMENT_SEARCH_UPDATE_DELAY_MS = 500;
let searchUpdateTimer: ReturnType<typeof setTimeout> | null = null;
let documentSearchUpdateTimer: ReturnType<typeof setTimeout> | null = null;
let pendingIdleHandle: number | null = null;

// requestIdleCallback lets the match-count pass yield to the animation frame
// budget; fall back to setTimeout where the API is unavailable (older webviews).
const requestIdle = typeof window !== "undefined" && typeof window.requestIdleCallback === "function" ? (cb: () => void) => window.requestIdleCallback(cb, { timeout: 500 }) : (cb: () => void) => window.setTimeout(cb, 0) as unknown as number;
const cancelIdle = typeof window !== "undefined" && typeof window.cancelIdleCallback === "function" ? (handle: number) => window.cancelIdleCallback(handle) : (handle: number) => window.clearTimeout(handle);

function clearPendingIdle() {
  if (pendingIdleHandle == null) return;
  cancelIdle(pendingIdleHandle);
  pendingIdleHandle = null;
}

function searchMatchLimit(): number {
  return settingsStore.editorSettings.regexMaxMatchCount;
}

function clearDocumentSearchUpdate() {
  if (!documentSearchUpdateTimer) return;
  clearTimeout(documentSearchUpdateTimer);
  documentSearchUpdateTimer = null;
}

function dispatchSearchQuery() {
  const v = props.view;
  if (!v) return;
  const q = createEditorSearchQuery({
    search: searchText.value,
    caseSensitive: caseSensitive.value,
    useRegex: useRegex.value,
    wholeWord: wholeWord.value,
    replace: replaceText.value,
  });
  v.dispatch({ effects: setSearchQuery.of(q) });
}

function clearSearchQuery() {
  const v = props.view;
  if (!v) return;
  const selection = v.state.selection.main;
  v.dispatch({
    selection: EditorSelection.single(selection.head),
    effects: setSearchQuery.of(
      createEditorSearchQuery({
        search: "",
        caseSensitive: false,
        useRegex: false,
      }),
    ),
  });
  matchCount.value = 0;
  currentMatchIndex.value = 0;
  selectionLimitReached.value = false;
}

/**
 * Get replacement text for a regex match, supporting capture groups.
 */
function computeReplacementForMatch(v: EditorView, matchFrom: number, matchTo: number): string {
  if (!useRegex.value) return replaceText.value;
  const matchedText = v.state.sliceDoc(matchFrom, matchTo);
  try {
    const re = new RegExp(searchText.value, caseSensitive.value ? "" : "i");
    const m = re.exec(matchedText);
    if (!m) return replaceText.value;
    return replaceText.value.replace(/\$(\d+|&)/g, (_, ref) => {
      if (ref === "&") return m[0];
      const idx = parseInt(ref, 10);
      return idx < m.length ? (m[idx] ?? "") : `$${ref}`;
    });
  } catch {
    return replaceText.value;
  }
}

/**
 * Collect all search matches within the scoped range.
 */
function collectScopedMatches(v: EditorView, limit = Number.POSITIVE_INFINITY) {
  if (searchScopeFrom == null || searchScopeTo == null) return null;
  const q = createEditorSearchQuery({
    search: searchText.value,
    caseSensitive: caseSensitive.value,
    useRegex: useRegex.value,
    wholeWord: wholeWord.value,
  });
  if (!q.valid) return null;
  return collectEditorSearchMatches(q, v.state, searchScopeFrom, searchScopeTo, limit);
}

function collectAllMatches(v: EditorView, limit = Number.POSITIVE_INFINITY) {
  if (!searchText.value) return [];
  const query = createEditorSearchQuery({
    search: searchText.value,
    caseSensitive: caseSensitive.value,
    useRegex: useRegex.value,
    wholeWord: wholeWord.value,
  });
  if (!query.valid) return [];
  return collectEditorSearchMatches(query, v.state, searchScopeFrom ?? 0, searchScopeTo ?? v.state.doc.length, limit);
}

function* iterateAllMatches(v: EditorView): Generator<EditorSearchMatch> {
  if (!searchText.value) return;
  const query = createEditorSearchQuery({
    search: searchText.value,
    caseSensitive: caseSensitive.value,
    useRegex: useRegex.value,
    wholeWord: wholeWord.value,
  });
  if (!query.valid) return;
  const from = searchScopeFrom ?? 0;
  const to = searchScopeTo ?? v.state.doc.length;
  const cursor = query.getCursor(v.state);
  for (let result = cursor.next(); !result.done; result = cursor.next()) {
    if (result.value.from >= from && result.value.to <= to) yield { from: result.value.from, to: result.value.to };
  }
}

/**
 * Find next/previous match within the scoped range.
 * Returns true if a match was found.
 */
function findInScope(direction: "next" | "prev"): boolean {
  const v = props.view;
  if (!v || !searchText.value || searchScopeFrom == null || searchScopeTo == null) return false;
  const selection = v.state.selection.main;
  const cursor = direction === "next" ? selection.head : selection.from;
  const target = findSearchMatch(iterateAllMatches(v), cursor, direction);

  if (target) {
    v.dispatch({
      userEvent: "select.search",
      selection: EditorSelection.range(target.from, target.to),
      // Center the match instead of the default "nearest" alignment, which
      // often lands the match flush against the viewport edge and makes an
      // immediate drag-select there trigger CodeMirror's edge autoscroll.
      effects: EditorView.scrollIntoView(target.from, { y: "center" }),
    });
    return true;
  }
  return false;
}

function updateMatchInfo(autoSelect = false) {
  clearPendingIdle();
  const v = props.view;
  const resetCount = () => {
    matchCount.value = 0;
    currentMatchIndex.value = 0;
  };
  if (!v || !searchText.value) return resetCount();
  if (selectionLimitReached.value && v.state.selection.ranges.length !== searchMatchLimit()) selectionLimitReached.value = false;
  try {
    const q = createEditorSearchQuery({
      search: searchText.value,
      caseSensitive: caseSensitive.value,
      useRegex: useRegex.value,
      wholeWord: wholeWord.value,
    });
    if (!q.valid) return resetCount();
    if (autoSelect) {
      if (searchScopeFrom != null && searchScopeTo != null) findInScope("next");
      else cmFindNext(v);
    }
    const state = v.state;
    const countNext = createEditorSearchMatchCounter(q, state, searchScopeFrom ?? 0, searchScopeTo ?? state.doc.length, state.selection.main);
    const countSlice = () => {
      pendingIdleHandle = null;
      if (props.view !== v || v.state.doc !== state.doc) return;
      try {
        const result = countNext(4);
        if (!result) {
          pendingIdleHandle = requestIdle(countSlice);
          return;
        }
        matchCount.value = result.count;
        currentMatchIndex.value = result.currentIndex || (result.count > 0 ? 1 : 0);
      } catch {
        resetCount();
      }
    };
    countSlice();
  } catch {
    resetCount();
  }
}

function scheduleSearchUpdate(autoSelect = false, delay = SEARCH_UPDATE_DELAY_MS) {
  clearDocumentSearchUpdate();
  clearPendingIdle();
  if (searchUpdateTimer) {
    clearTimeout(searchUpdateTimer);
    searchUpdateTimer = null;
  }
  if (!searchText.value) {
    clearSearchQuery();
    return;
  }
  selectionLimitReached.value = false;
  dispatchSearchQuery();
  searchUpdateTimer = setTimeout(() => {
    searchUpdateTimer = null;
    // Run the O(document) match count on an idle tick so it does not block
    // the enter transition's animation frames or typing responsiveness.
    pendingIdleHandle = requestIdle(() => {
      pendingIdleHandle = null;
      updateMatchInfo(autoSelect);
    });
  }, delay);
}

function scheduleDocumentSearchUpdate() {
  if (!searchVisible.value || !searchText.value) return;
  clearDocumentSearchUpdate();
  clearPendingIdle();
  documentSearchUpdateTimer = setTimeout(() => {
    documentSearchUpdateTimer = null;
    pendingIdleHandle = requestIdle(() => {
      pendingIdleHandle = null;
      updateMatchInfo();
    });
  }, DOCUMENT_SEARCH_UPDATE_DELAY_MS);
}

function openSearch(text?: string): boolean {
  if (text !== undefined) searchText.value = text;
  searchVisible.value = true;
  emit("open");
  const v = props.view;
  if (v) {
    cmOpenSearchPanel(v);
    const sel = v.state.selection.main;
    const selText = v.state.sliceDoc(sel.from, sel.to);
    if (text === undefined && selText) {
      searchText.value = selText;
    }
    // Set scope when there's a multi-line selection
    if (text === undefined && !sel.empty && selText.includes("\n")) {
      searchScopeFrom = sel.from;
      searchScopeTo = sel.to;
      inSelectionScope.value = true;
    } else {
      searchScopeFrom = null;
      searchScopeTo = null;
      inSelectionScope.value = false;
    }
  }
  nextTick(() => {
    searchInputRef.value?.focus();
    searchInputRef.value?.select();
  });
  if (searchText.value) scheduleSearchUpdate(true, SEARCH_OPEN_DELAY_MS);
  return true;
}

function switchSearchToResults() {
  if (props.switchToResults?.(searchText.value)) closeSearch(false);
}

function openReplace(): boolean {
  openSearch();
  showReplace.value = true;
  return true;
}

function closeSearch(restoreFocus = true) {
  const wasVisible = searchVisible.value;
  // Escape also reaches this command while editing. A hidden panel must not
  // dispatch a selection reset, which would dismiss completion before its
  // Escape handler can consume the key and preserve snippet navigation.
  if (!wasVisible) return false;
  searchVisible.value = false;
  showReplace.value = false;
  clearDocumentSearchUpdate();
  clearPendingIdle();
  searchScopeFrom = null;
  searchScopeTo = null;
  inSelectionScope.value = false;
  const v = props.view;
  if (v) {
    clearSearchQuery();
    if (restoreFocus) v.focus();
  }
  if (wasVisible) emit("close");
  return wasVisible;
}

function selectAllMatches() {
  const v = props.view;
  if (!v) return false;
  const limit = searchMatchLimit();
  const matches = collectAllMatches(v, limit + 1);
  selectionLimitReached.value = matches.length > limit;
  const ranges = selectionRangesForSearchMatches(matches.slice(0, limit));
  if (ranges.length === 0) return false;
  v.dispatch({ selection: EditorSelection.create(ranges), scrollIntoView: true });
  updateMatchInfo();
  v.focus();
  return true;
}

function appendMatch(direction: EditorSearchSelectionDirection) {
  const v = props.view;
  if (!v) return false;
  const selection = appendSearchMatchSelection(v.state.selection, iterateAllMatches(v), direction);
  if (!selection) return false;
  v.dispatch({ selection, scrollIntoView: true });
  updateMatchInfo();
  v.focus();
  return true;
}

function recordSearch() {
  if (props.findHistory && searchVisible.value) searchHistory.value?.record(searchText.value);
}

function nextMatch(event?: MouseEvent) {
  if (event && isSearchAddSelectionModifier(event)) {
    event.preventDefault();
    appendMatch("next");
    return;
  }
  const v = props.view;
  if (!v || !searchText.value) return;
  recordSearch();
  if (searchScopeFrom != null) {
    findInScope("next");
  } else {
    cmFindNext(v);
  }
  updateMatchInfo();
}

function prevMatch(event?: MouseEvent) {
  if (event && isSearchAddSelectionModifier(event)) {
    event.preventDefault();
    appendMatch("prev");
    return;
  }
  const v = props.view;
  if (!v || !searchText.value) return;
  recordSearch();
  if (searchScopeFrom != null) {
    findInScope("prev");
  } else {
    cmFindPrevious(v);
  }
  updateMatchInfo();
}

function doReplace() {
  const v = props.view;
  if (!v || !searchText.value) return;

  if (searchScopeFrom != null && searchScopeTo != null) {
    // Scoped replace: find and replace next match within scope
    const sel = v.state.selection.main;
    const q = createEditorSearchQuery({
      search: searchText.value,
      caseSensitive: caseSensitive.value,
      useRegex: useRegex.value,
      wholeWord: wholeWord.value,
    });
    if (!q.valid) return;
    const iter = q.getCursor(v.state);
    let r = iter.next();
    let target: { from: number; to: number } | null = null;
    while (!r.done) {
      if (r.value.from >= searchScopeFrom && r.value.to <= searchScopeTo && r.value.from >= sel.from) {
        target = { from: r.value.from, to: r.value.to };
        break;
      }
      r = iter.next();
    }
    if (target) {
      if (sel.from === target.from && sel.to === target.to) {
        const insertText = computeReplacementForMatch(v, target.from, target.to);
        const tr = v.state.update({
          changes: { from: target.from, to: target.to, insert: insertText },
        });
        v.dispatch(tr);
        searchScopeFrom = tr.changes.mapPos(searchScopeFrom);
        searchScopeTo = tr.changes.mapPos(searchScopeTo);
        const nextCursor = target.from + insertText.length;
        const nextTarget = findSearchMatch(iterateAllMatches(v), nextCursor, "next");
        if (nextTarget) {
          v.dispatch({
            userEvent: "select.search",
            selection: EditorSelection.range(nextTarget.from, nextTarget.to),
            effects: EditorView.scrollIntoView(nextTarget.from, { y: "center" }),
          });
        }
      } else {
        v.dispatch({
          userEvent: "select.search",
          selection: EditorSelection.range(target.from, target.to),
          effects: EditorView.scrollIntoView(target.from, { y: "center" }),
        });
      }
    } else {
      // Wrap around to start of scope
      findInScope("next");
    }
  } else {
    cmReplaceNext(v);
  }
  updateMatchInfo();
}

function doReplaceAll() {
  const v = props.view;
  if (!v || !searchText.value) return;

  if (searchScopeFrom != null && searchScopeTo != null) {
    // Scoped replace all: collect matches and replace
    const matches = collectScopedMatches(v, Number.POSITIVE_INFINITY);
    if (!matches || matches.length === 0) return;
    replaceEditorSearchMatches(v, matches, (match) => computeReplacementForMatch(v, match.from, match.to));
  } else {
    cmReplaceAll(v);
  }
  updateMatchInfo();
}

// Visit the second-row input before the search options, skipping it later in DOM order.
function focusReplaceInput(e: KeyboardEvent) {
  if (!replaceInputRef.value) return;
  e.preventDefault();
  replaceInputRef.value.focus();
  replaceInputRef.value.select();
}

function onSearchKeydown(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing) return;
  if (e.key === "Escape") {
    e.preventDefault();
    closeSearch();
  } else if (isReplaceAllShortcut(e)) {
    // Replace All instead of find-next, but only with the replace row
    // expanded — a collapsed panel must not replace with hidden (possibly
    // stale) replace text. The combo is swallowed either way so it never
    // falls into the Enter = find-next branches below.
    e.preventDefault();
    if (showReplace.value) doReplaceAll();
  } else if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    nextMatch();
  } else if (e.key === "Enter" && e.shiftKey) {
    e.preventDefault();
    prevMatch();
  }
}

function onReplaceKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.preventDefault();
    closeSearch();
  } else if (isReplaceAllShortcut(e)) {
    e.preventDefault();
    doReplaceAll();
  } else if (e.key === "Enter") {
    e.preventDefault();
    doReplace();
  }
}

watch([searchText, caseSensitive, useRegex, wholeWord], () => {
  if (searchVisible.value) scheduleSearchUpdate(true);
});

watch(replaceText, () => {
  if (searchVisible.value) dispatchSearchQuery();
});

onBeforeUnmount(() => {
  clearDocumentSearchUpdate();
  clearPendingIdle();
  if (searchUpdateTimer) {
    clearTimeout(searchUpdateTimer);
    searchUpdateTimer = null;
  }
});

defineExpose({
  openSearch,
  openReplace,
  closeSearch,
  recordSearch,
  scheduleDocumentSearchUpdate,
});
</script>

<template>
  <Transition enter-active-class="transition-[transform,opacity] duration-150 will-change-[transform,opacity]" leave-active-class="transition-[transform,opacity] duration-100 will-change-[transform,opacity]" enter-from-class="opacity-0 -translate-y-1" leave-to-class="opacity-0 -translate-y-1">
    <div
      v-if="searchVisible"
      class="editor-search-panel isolate flex flex-col gap-1 border-border bg-popover p-1.5 text-popover-foreground"
      :class="docked ? 'editor-search-panel--docked w-full shrink-0 border-b' : ['absolute right-4 top-3 z-[9999] rounded-lg border shadow-xl ring-1 ring-border/60', { 'editor-search-panel--editor': tone === 'editor' }]"
    >
      <div class="editor-search-controls flex items-center gap-1">
        <button class="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" :title="showReplace ? t('editor.search.collapseReplace') : t('editor.search.expandReplace')" @click="showReplace = !showReplace">
          <ChevronRight class="h-4 w-4 transition-transform" :class="showReplace && 'rotate-90'" />
        </button>
        <div class="flex h-8 w-64 items-center rounded-md border border-input bg-background focus-within:bg-background-solid focus-within:border-ring focus-within:ring-1 focus-within:ring-ring">
          <ObjectSearchHistory ref="searchHistory" scope="editor" :disabled="!findHistory" @select="searchText = $event" v-slot="{ inputProps }">
            <input
              ref="searchInputRef"
              v-bind="inputProps"
              v-model="searchText"
              v-naming-style-support
              autocapitalize="off"
              autocorrect="off"
              spellcheck="false"
              class="h-full min-w-0 flex-1 bg-transparent px-2 text-sm text-foreground outline-none placeholder:text-muted-foreground"
              :placeholder="t('editor.search.find')"
              @keydown="onSearchKeydown"
              @keydown.tab.exact="focusReplaceInput"
            />
          </ObjectSearchHistory>
          <button
            class="flex h-6 min-w-7 items-center justify-center rounded px-1.5 text-xs font-medium transition-colors hover:bg-accent hover:text-foreground"
            :class="caseSensitive ? 'bg-accent text-foreground' : 'text-muted-foreground'"
            :title="t('editor.search.caseSensitive')"
            ref="caseButtonRef"
            @keydown.shift.tab.exact="focusReplaceInput"
            @click="caseSensitive = !caseSensitive"
          >
            Aa
          </button>
          <button
            class="flex h-6 min-w-7 items-center justify-center rounded px-1.5 text-xs font-medium transition-colors hover:bg-accent hover:text-foreground"
            :class="wholeWord ? 'bg-accent text-foreground' : 'text-muted-foreground'"
            :title="t('editor.search.wholeWord')"
            @click="wholeWord = !wholeWord"
          >
            W
          </button>
          <button
            class="mr-1 flex h-6 min-w-7 items-center justify-center rounded px-1.5 font-mono text-xs transition-colors hover:bg-accent hover:text-foreground"
            :class="useRegex ? 'bg-accent text-foreground' : 'text-muted-foreground'"
            :title="t('editor.search.regex')"
            @click="useRegex = !useRegex"
          >
            .*
          </button>
        </div>
        <span class="min-w-[3.4rem] shrink-0 text-center text-xs" :class="searchText && matchCount === 0 ? 'text-destructive' : 'text-muted-foreground'" aria-live="polite">
          {{ selectionLimitReached ? t("editor.search.selectionLimitSummary", { limit: searchMatchLimit(), total: matchCount }) : searchText && matchCount > 0 ? `${currentMatchIndex}/${matchCount}` : t("editor.search.noResults") }}
        </span>
        <button
          class="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
          :disabled="!searchText || matchCount === 0"
          :title="selectionLimitReached ? t('editor.search.selectionTruncated', { limit: searchMatchLimit(), total: matchCount }) : t('editor.search.selectAllLimit', { limit: searchMatchLimit() })"
          :aria-label="selectionLimitReached ? t('editor.search.selectionTruncated', { limit: searchMatchLimit(), total: matchCount }) : t('editor.search.selectAllLimit', { limit: searchMatchLimit() })"
          @click="selectAllMatches"
        >
          <TextSelect class="h-4 w-4" />
        </button>
        <span v-if="inSelectionScope" class="shrink-0 rounded bg-accent px-1 py-0.5 text-[10px] font-medium text-muted-foreground" :title="t('editor.search.inSelection')">
          {{ t("editor.search.inSelection") }}
        </span>
        <button class="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" :title="t('editor.search.prevMatch')" @click="prevMatch">
          <ChevronUp class="h-4 w-4" />
        </button>
        <button class="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" :title="t('editor.search.nextMatch')" @click="nextMatch">
          <ChevronDown class="h-4 w-4" />
        </button>
        <button v-if="switchToResults" type="button" class="h-7 shrink-0 rounded-md border border-border px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground" @click="switchSearchToResults">
          {{ t("editor.search.switchToResults") }}
        </button>
        <button class="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" :title="t('editor.search.close')" @click="closeSearch()">
          <X class="h-4 w-4" />
        </button>
      </div>
      <div v-if="showReplace" class="editor-search-controls flex items-center gap-1">
        <div class="h-7 w-7 shrink-0" />
        <div class="flex h-8 w-64 items-center rounded-md border border-input bg-background focus-within:bg-background-solid focus-within:border-ring focus-within:ring-1 focus-within:ring-ring">
          <input
            ref="replaceInputRef"
            tabindex="-1"
            v-model="replaceText"
            v-naming-style-support
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            class="h-full min-w-0 flex-1 bg-transparent px-2 text-sm text-foreground outline-none placeholder:text-muted-foreground"
            :placeholder="t('editor.search.replace')"
            @keydown="onReplaceKeydown"
            @keydown.tab.exact.prevent="caseButtonRef?.focus()"
            @keydown.shift.tab.exact.prevent="
              searchInputRef?.focus();
              searchInputRef?.select();
            "
          />
        </div>
        <button class="flex h-7 items-center justify-center rounded-md border border-border px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" :title="t('editor.search.replace')" @click="doReplace">
          {{ t("editor.search.replace") }}
        </button>
        <button class="flex h-7 items-center justify-center rounded-md border border-border px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" :title="`${t('editor.search.replaceAll')} (${formatShortcutDisplay('Mod+Alt+Enter')})`" @click="doReplaceAll">
          {{ t("editor.search.replaceAll") }}
        </button>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.editor-search-panel {
  max-width: min(calc(100vw - 2rem), 620px);
}

.editor-search-panel--docked {
  max-height: 50%;
  max-width: none;
  overflow: auto;
}

.editor-search-panel--docked .editor-search-controls {
  flex-wrap: wrap;
}

.editor-search-panel--docked .editor-search-controls > .w-64 {
  flex: 1 1 12rem;
  min-width: min(12rem, 100%);
  max-width: 32rem;
}

.editor-search-panel--editor {
  background: var(--popover);
  border-color: var(--border);
  border-radius: var(--dbx-radius-fixed-6);
  box-shadow:
    0 8px 22px color-mix(in srgb, var(--foreground) 14%, transparent),
    0 1px 0 color-mix(in srgb, var(--background) 78%, transparent) inset;
  color: var(--foreground);
  gap: 3px;
  max-width: min(calc(100vw - 2rem), 500px);
  padding: 4px 6px;
  right: 0.75rem;
  top: 0.75rem;
}

.editor-search-panel--editor :deep(.h-8) {
  height: 27px;
}

.editor-search-panel--editor :deep(.h-7) {
  height: 27px;
}

.editor-search-panel--editor :deep(.w-7) {
  width: 27px;
}

.editor-search-panel--editor :deep(.w-64) {
  width: 230px;
}

.editor-search-panel--editor :deep(button) {
  font-size: 12px;
}

.editor-search-panel--editor :deep(button.px-2) {
  padding-left: 7px;
  padding-right: 7px;
}

.editor-search-panel--editor :deep(.min-w-\[3\.4rem\]) {
  min-width: 3.25rem;
}

.editor-search-panel--editor :deep(.border-input) {
  background: var(--background);
  border-color: var(--input);
  border-radius: var(--dbx-radius-fixed-5);
  box-shadow: 0 1px 0 color-mix(in srgb, var(--foreground) 3%, transparent) inset;
}

.editor-search-panel--editor :deep(.border-input:focus-within) {
  background: var(--background-solid, var(--background));
}

.editor-search-panel--editor :deep(.focus-within\:border-ring:focus-within) {
  border-color: var(--ring);
  box-shadow: 0 0 0 1px var(--ring);
}

.editor-search-panel--editor :deep(input) {
  color: var(--foreground);
  font-size: 12px;
}

.editor-search-panel--editor :deep(input::placeholder) {
  color: var(--muted-foreground);
}

.editor-search-panel--editor :deep(.text-muted-foreground) {
  color: var(--muted-foreground);
}

.editor-search-panel--editor :deep(.text-destructive) {
  color: var(--destructive);
}

.editor-search-panel--editor :deep(.hover\:bg-accent:hover),
.editor-search-panel--editor :deep(.bg-accent) {
  background: var(--accent);
}

.editor-search-panel--editor :deep(.hover\:text-foreground:hover),
.editor-search-panel--editor :deep(.text-foreground) {
  color: var(--foreground);
}

.editor-search-panel--editor :deep(button.border-border) {
  border-color: var(--border);
}

@media (max-width: 720px) {
  .editor-search-panel:not(.editor-search-panel--docked) {
    left: 0.75rem;
    right: 0.75rem;
  }
}
</style>
