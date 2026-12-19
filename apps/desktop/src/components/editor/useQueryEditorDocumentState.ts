import { sqlDocumentText } from "@/lib/editor/sqlDocumentText";
import { computed, watch, nextTick } from "vue";
import { foldEffect, foldedRanges, unfoldEffect } from "@codemirror/language";
import { Transaction, type StateEffect } from "@codemirror/state";
import type { EditorView as EditorViewType } from "@codemirror/view";
import { createDeferredEditorTask } from "@/lib/editor/deferredEditorTask";
import { focusEditorView } from "@/lib/editor/queryEditorFocus";
import { isAutomaticSearchSelection } from "@/lib/editor/queryEditorExecutionViewport";
import { restoreQueryEditorBookmarks, queryEditorBookmarkLines } from "@/lib/editor/codemirrorBookmarks";
import { bookmarkDocumentChange } from "@/lib/editor/workspaceBookmarks";
import type { ShallowRef, Ref } from "vue";
import type { QueryEditorProps } from "./queryEditorTypes";
import type { QueryEditorSelection } from "@/types/database";
import { restoreSavedSqlEditorFoldSnapshot, savedSqlFoldDocument, type SavedSqlEditorFold } from "@/lib/app/savedSqlEditorPosition";

const BEFORE_TAB_SWITCH_EVENT = "dbx:before-tab-switch";

interface QueryEditorDocumentStateRuntime {
  historyResetComp: import("@codemirror/state").Compartment | null;
  codeMirrorHistory: typeof import("@codemirror/commands").history | null;
  codeMirrorEditorSelection: typeof import("@codemirror/state").EditorSelection | null;
  editorIsActive: boolean;
}

interface QueryEditorDocumentStateOptions {
  props: Readonly<QueryEditorProps>;
  view: ShallowRef<EditorViewType | null>;
  previewContextSql: Readonly<Ref<string>>;
  runtime: QueryEditorDocumentStateRuntime;
  emit: {
    (event: "selectionStateChange", selection: QueryEditorSelection, tabId?: string): void;
    (event: "bookmarksChange", lines: number[], tabId?: string): void;
    (event: "foldsChange", folds: SavedSqlEditorFold[], tabId: string, document: string): void;
    (event: "viewportChange", viewport: { scrollTop: number; scrollLeft: number }, tabId?: string): void;
    (event: "editorStateFlushed"): void;
    (event: "editorRevealConsumed"): void;
    (event: "previewChangesAvailable", value: boolean): void;
  };
  scheduleSemanticDiagnostics: (delay?: number, options?: { preserveOutsideRanges?: boolean }) => void;
  clearScheduledPreviewContextRefresh: () => void;
  syncContextMenuState: (view: EditorViewType) => void;
  applyEditorAppearance: () => Promise<void>;
  applyEditorShortcutKeymaps: () => void;
  applyEditorIndentExtension: () => void;
  applyEditorCompletionExtension: () => void;
  invalidateSemanticDiagnosticsForDocumentChange: () => void;
  currentEditorDocText: (view: EditorViewType) => string;
  scheduleDocumentSearchUpdate: () => void;
  isEditorComposing: (view: EditorViewType) => boolean;
}

export function useQueryEditorDocumentState(options: QueryEditorDocumentStateOptions) {
  const { isEditorComposing } = options;
  const {
    props,
    view,
    previewContextSql,
    runtime,
    emit,
    scheduleDocumentSearchUpdate,
    scheduleSemanticDiagnostics,
    clearScheduledPreviewContextRefresh,
    syncContextMenuState,
    applyEditorAppearance,
    applyEditorShortcutKeymaps,
    applyEditorIndentExtension,
    applyEditorCompletionExtension,
    invalidateSemanticDiagnosticsForDocumentChange,
    currentEditorDocText,
  } = options;

  let viewportOwnerTabId = props.tabId;
  let changingDocument = false;
  // CodeMirror normalizes every line separator inside the document to "\n", so
  // the model text can only be compared with — and dispatched into — the
  // document with its "\r" stripped. Which separator style the tab uses is
  // restored on the way out in QueryEditor's emitModelValue (#16230).
  const lfModelValue = computed(() => props.modelValue.replace(/\r\n/g, "\n"));

  function recordBookmarks(currentView: EditorViewType) {
    if (changingDocument || isEditorComposing(currentView)) return;
    emit("bookmarksChange", queryEditorBookmarkLines(currentView), viewportOwnerTabId);
  }

  function recordFolds(currentView: EditorViewType) {
    if (!props.rememberFolds || !viewportOwnerTabId || viewportOwnerTabId !== props.tabId || changingDocument || isEditorComposing(currentView)) return;
    const ranges: SavedSqlEditorFold[] = [];
    foldedRanges(currentView.state).between(0, currentView.state.doc.length, (from, to) => {
      ranges.push({ from, to });
    });
    emit("foldsChange", ranges, viewportOwnerTabId, currentEditorDocText(currentView));
  }

  function restoreFolds() {
    const currentView = view.value;
    if (!currentView) return;
    const length = currentView.state.doc.length;
    const effects: StateEffect<SavedSqlEditorFold>[] = [];
    foldedRanges(currentView.state).between(0, length, (from, to) => {
      effects.push(unfoldEffect.of({ from, to }));
    });
    const snapshot = props.rememberFolds ? restoreSavedSqlEditorFoldSnapshot(props.initialFolds, currentEditorDocText(currentView)) : undefined;
    for (const range of snapshot?.ranges ?? []) {
      effects.push(foldEffect.of(range));
    }
    if (!effects.length) return;
    const previous = changingDocument;
    changingDocument = true;
    try {
      currentView.dispatch({ effects });
    } finally {
      changingDocument = previous;
    }
  }

  function restoreBookmarks(lines = props.bookmarkLines ?? []) {
    if (!view.value) return;
    const previous = changingDocument;
    changingDocument = true;
    try {
      restoreQueryEditorBookmarks(view.value, lines);
    } finally {
      changingDocument = previous;
    }
  }

  watch(
    () => props.bookmarkLines,
    () => restoreBookmarks(),
    { deep: true, flush: "post" },
  );
  const viewportEmitTask = createDeferredEditorTask(() => {
    if (latestViewport) emitEditorViewport(latestViewport);
  }, 150);
  // The tab keeps the selection for restoring it and for persistence, and the
  // tab content area reads it back, so reporting every selection change re-rendered
  // the whole content area on each pointer move of a drag. Like the viewport it is
  // reported once the selection settles, and flushed before anything reads it as
  // the editor's final state (blur, tab switch, deactivation).
  const selectionEmitTask = createDeferredEditorTask(() => {
    if (latestSelection) emitEditorSelection(latestSelection);
  }, 150);
  let viewportRestoreFrame: number | null = null;
  let viewportRestoreGeneration = 0;
  let latestViewport: { scrollTop: number; scrollLeft: number } | undefined = props.initialViewport;
  let lastEmittedViewport: { scrollTop: number; scrollLeft: number } | undefined = props.initialViewport;
  let tabSwitchStateCaptured = false;
  let latestSelection = props.initialSelection;

  // A single editor instance serves every tab, so the document swap on tab
  // switches must not push "previous tab's content → new content" onto a shared
  // undo history (one undo in the new tab restored the old tab's text). Each
  // tab's editor state — including its undo history — is cached per tabId and
  // reinstalled with setState; first-seen tabs get the document swapped in with a
  // transaction excluded from history, and the history extension is dropped and
  // re-added in two separate transactions (a compartment reconfigure alone keeps
  // the old field value) so the previous tab's edits cannot leak in.
  interface CachedTabState {
    state: import("@codemirror/state").EditorState;
    viewport: { scrollTop: number; scrollLeft: number };
  }
  const tabStateCache = new Map<string, CachedTabState>();
  const MAX_CACHED_TAB_STATES = 16;

  function swapEditorDocument(doc: string) {
    const currentView = view.value;
    if (!currentView || !runtime.historyResetComp || !runtime.codeMirrorHistory) return;
    if (doc !== sqlDocumentText(currentView.state.doc)) {
      currentView.dispatch({
        changes: { from: 0, to: currentView.state.doc.length, insert: doc },
        annotations: Transaction.addToHistory.of(false),
      });
    }
    currentView.dispatch({ effects: runtime.historyResetComp.reconfigure([]) });
    currentView.dispatch({ effects: runtime.historyResetComp.reconfigure(runtime.codeMirrorHistory()) });
    scheduleSemanticDiagnostics();
  }

  function initializeDocument() {
    // The loader may finish after the shared editor's active tab has changed.
    viewportOwnerTabId = props.tabId;
    latestSelection = props.initialSelection;
    latestViewport = props.initialViewport;
    lastEmittedViewport = props.initialViewport;
    const currentView = view.value;
    if (currentView && currentEditorDocText(currentView) !== savedSqlFoldDocument(lfModelValue.value)) {
      changingDocument = true;
      try {
        swapEditorDocument(lfModelValue.value);
      } finally {
        changingDocument = false;
      }
    }
  }

  function activateTabDocument(prevTabId: string | undefined, tabId: string | undefined, doc: string) {
    const currentView = view.value;
    if (!currentView) return;
    // Flush the outgoing document before props and restored scroll positions
    // become the new tab's state. The event carries its original owner. A
    // before-tab-switch capture already flushed this editor while it was still
    // visible, so avoid reading the reset scroll position during the transition.
    if (!tabSwitchStateCaptured) {
      flushEditorViewport();
      flushEditorSelection();
    }
    tabSwitchStateCaptured = false;
    viewportOwnerTabId = tabId;
    lastEmittedViewport = undefined;
    clearScheduledPreviewContextRefresh();
    // Take the incoming state out before evicting. The active view owns it
    // now, and its old snapshot must not displace an inactive tab's undo stack.
    const cached = tabId === undefined ? undefined : tabStateCache.get(tabId);
    if (tabId !== undefined) tabStateCache.delete(tabId);
    if (prevTabId !== undefined) {
      tabStateCache.set(prevTabId, {
        state: currentView.state,
        viewport: readEditorViewport(currentView),
      });
      if (tabStateCache.size > MAX_CACHED_TAB_STATES) {
        const oldest = tabStateCache.keys().next();
        if (!oldest.done) tabStateCache.delete(oldest.value);
      }
    }
    if (!cached) {
      swapEditorDocument(lfModelValue.value);
      restoreBookmarks();
      // First activation in this editor instance (or a cache-evicted tab, e.g.
      // beyond MAX_CACHED_TAB_STATES): restore the tab's saved cursor and scroll
      // position exactly like the cached-state branch, otherwise the swapped-in
      // document keeps whatever scroll offset the dispatch left behind (#8374).
      // A brand-new tab has no saved state, so reset it instead of falling back
      // to the previous tab's latest position (#8378).
      const initialSel = props.initialSelection ?? { anchor: 0, head: 0 };
      const initialVp = props.initialViewport ?? { scrollTop: 0, scrollLeft: 0 };
      latestSelection = initialSel;
      latestViewport = initialVp;
      restoreEditorSelection(initialSel, !props.initialViewport);
      restoreFolds();
      restoreEditorViewport(initialVp);
      clearScheduledPreviewContextRefresh();
      syncContextMenuState(currentView);
      emit("previewChangesAvailable", !!previewContextSql.value);
      return;
    }
    // setState swaps doc, selection, undo history and all fields at once, but it
    // is not a transaction, so update-listener side effects are re-run manually.
    currentView.setState(cached.state);
    // Compartments in the restored state may lag behind settings that changed
    // while another tab was active; re-sync them from current values.
    void applyEditorAppearance();
    applyEditorShortcutKeymaps();
    applyEditorIndentExtension();
    applyEditorCompletionExtension();
    const previousDoc = sqlDocumentText(currentView.state.doc);
    const documentChanged = lfModelValue.value !== previousDoc;
    const hydrating = !previousDoc.length && !!props.bookmarkLines?.length;
    if (documentChanged) {
      // Content changed while the tab was inactive (external file change, AI
      // edit, another split group): apply it as a regular undoable edit.
      currentView.dispatch({
        changes: bookmarkDocumentChange(previousDoc, lfModelValue.value),
      });
    }
    // Store-mapped positions take precedence over a cached editor's net diff:
    // several inactive updates may have already deleted/replaced an anchor.
    // Legacy/unhydrated saved lines can still refer to the old document.
    if ((!documentChanged || hydrating || props.bookmarkDocument === doc) && props.bookmarkLines !== undefined) restoreBookmarks();
    scheduleDocumentSearchUpdate();
    invalidateSemanticDiagnosticsForDocumentChange();
    if (props.initialSelection !== undefined) {
      restoreEditorSelection(props.initialSelection, !props.initialViewport);
    }
    if (!previousDoc.length && props.initialFolds) restoreFolds();
    latestSelection = readEditorSelection(currentView);
    const targetViewport = props.initialViewport ?? cached.viewport;
    latestViewport = targetViewport;
    restoreEditorViewport(targetViewport);
    clearScheduledPreviewContextRefresh();
    syncContextMenuState(currentView);
    emit("previewChangesAvailable", !!previewContextSql.value);
    scheduleSemanticDiagnostics();
    return documentChanged;
  }

  watch([() => props.tabId, () => props.modelValue], ([tabId, val], [prevTabId]) => {
    if (!view.value) return;
    if (tabId !== prevTabId) {
      let documentChanged = false;
      changingDocument = true;
      try {
        documentChanged = activateTabDocument(prevTabId, tabId, val) === true;
      } finally {
        changingDocument = false;
      }
      if (documentChanged) {
        recordBookmarks(view.value);
        recordFolds(view.value);
      }
      if (props.autoFocus) restoreEditorFocus();
      return;
    }
    if (lfModelValue.value !== currentEditorDocText(view.value)) {
      if (isEditorComposing(view.value)) return;
      const wasEmpty = !view.value.state.doc.length;
      const hydrating = wasEmpty && !!props.bookmarkLines?.length;
      changingDocument = true;
      try {
        view.value.dispatch({ changes: bookmarkDocumentChange(currentEditorDocText(view.value), lfModelValue.value) });
        if (hydrating || props.bookmarkDocument === val) restoreBookmarks();
        if (wasEmpty && props.initialFolds) restoreFolds();
      } finally {
        changingDocument = false;
      }
      recordBookmarks(view.value);
      recordFolds(view.value);
      scheduleSemanticDiagnostics();
    }
  });

  watch(
    () => props.initialViewport,
    (viewport, previousViewport) => {
      if (!view.value || !viewport || previousViewport) return;
      // Saved SQL content can hydrate after the editor has already mounted. In
      // that case the initial prop was undefined and the mount-time restore had
      // nothing to apply.
      latestViewport = { ...viewport };
      lastEmittedViewport = { ...viewport };
      restoreEditorViewport(viewport);
    },
    { deep: true },
  );

  watch(
    () => props.initialSelection,
    (selection, previousSelection) => {
      if (!view.value || !selection || previousSelection) return;
      // Keep the cursor and viewport in sync when a saved SQL tab hydrates after
      // the editor component has already been mounted.
      restoreEditorSelection(selection, !props.initialViewport);
    },
    { deep: true },
  );

  function captureEditorStateBeforeTabSwitch(event: Event) {
    const fromTabId = (event as CustomEvent<{ fromTabId?: string }>).detail?.fromTabId;
    if (!view.value || !fromTabId || fromTabId !== props.tabId) return;
    // Capture while the outgoing editor is still visible. Once KeepAlive starts
    // deactivating the surface, WebKit can report a reset scrollTop of zero.
    flushEditorViewport();
    flushEditorSelection();
    emit("editorStateFlushed");
    tabSwitchStateCaptured = true;
  }

  function readEditorViewport(currentView: EditorViewType) {
    return {
      scrollTop: Math.max(0, currentView.scrollDOM.scrollTop),
      scrollLeft: Math.max(0, currentView.scrollDOM.scrollLeft),
    };
  }

  function sameEditorViewport(a: { scrollTop: number; scrollLeft: number } | undefined, b: { scrollTop: number; scrollLeft: number }) {
    return a?.scrollTop === b.scrollTop && a.scrollLeft === b.scrollLeft;
  }

  function normalizedEditorSelection(selection: QueryEditorSelection | undefined, docLength = lfModelValue.value.length) {
    if (!selection) return undefined;
    const clamp = (offset: number) => Math.min(Math.max(0, offset), docLength);
    const EditorSelection = runtime.codeMirrorEditorSelection;
    if (!EditorSelection || !selection.ranges?.length) return { anchor: clamp(selection.anchor), head: clamp(selection.head) };
    const ranges = selection.ranges.map(({ anchor, head }) => EditorSelection.range(clamp(anchor), clamp(head)));
    const mainIndex = Math.min(Math.max(0, selection.mainIndex ?? 0), ranges.length - 1);
    return EditorSelection.create(ranges, mainIndex);
  }

  function readEditorSelection(currentView: EditorViewType): QueryEditorSelection {
    const { main, mainIndex, ranges } = currentView.state.selection;
    const selection: QueryEditorSelection = { anchor: main.anchor, head: main.head };
    if (ranges.length > 1) {
      selection.ranges = ranges.map(({ anchor, head }) => ({ anchor, head }));
      selection.mainIndex = mainIndex;
    }
    if (isAutomaticSearchSelection(currentView)) selection.automaticSearch = true;
    return selection;
  }

  function emitEditorSelection(selection: QueryEditorSelection) {
    emit("selectionStateChange", selection, viewportOwnerTabId);
  }

  function flushEditorSelection() {
    selectionEmitTask.cancel();
    if (view.value) latestSelection = readEditorSelection(view.value);
    if (latestSelection) emitEditorSelection(latestSelection);
  }

  function restoreEditorSelection(selection = props.initialSelection ?? latestSelection, scrollIntoView = false) {
    if (!view.value || !selection) return;
    // Restoring a Find match must not turn navigation into a manual SQL selection.
    view.value.dispatch({
      selection: normalizedEditorSelection(selection, view.value.state.doc.length),
      userEvent: selection.automaticSearch ? "select.search" : undefined,
      scrollIntoView,
    });
  }

  /** Move cursor/scroll to a 1-based line/column, e.g. from a global content-search match. */
  function revealEditorSelection(line: number, column?: number) {
    const currentView = view.value;
    const EditorSelection = runtime.codeMirrorEditorSelection;
    if (!currentView || !EditorSelection) return;
    const doc = currentView.state.doc;
    const targetLine = Math.max(1, Math.min(line ?? 1, doc.lines));
    const lineOffset = doc.line(targetLine).from;
    const charColumn = Math.max(1, column ?? 1);
    const offset = Math.min(lineOffset + charColumn - 1, doc.length);
    currentView.dispatch({ selection: EditorSelection.cursor(offset), scrollIntoView: true });
    focusEditorView(currentView);
  }

  /** Consume a pending reveal request (fires once per new id / on mount). */
  function performEditorReveal() {
    const request = props.revealRequest;
    if (!request || !view.value) return;
    cancelEditorViewportRestore();
    revealEditorSelection(request.line, request.column);
    emit("editorRevealConsumed");
  }

  function restoreEditorFocus() {
    const focusEditorAcrossFrames = () => {
      focusEditorView(view.value);
    };
    focusEditorAcrossFrames();
    nextTick(() => {
      focusEditorAcrossFrames();
      requestAnimationFrame(focusEditorAcrossFrames);
    });
  }

  function emitEditorViewport(viewport: { scrollTop: number; scrollLeft: number }) {
    if (sameEditorViewport(lastEmittedViewport, viewport)) return;
    lastEmittedViewport = { ...viewport };
    emit("viewportChange", viewport, viewportOwnerTabId);
  }

  function scheduleEditorViewportEmit() {
    if (!view.value || !runtime.editorIsActive) return;
    latestViewport = readEditorViewport(view.value);
    scheduleSemanticDiagnostics(700, { preserveOutsideRanges: true });
    viewportEmitTask.schedule();
  }

  function flushEditorViewport() {
    if (view.value) latestViewport = readEditorViewport(view.value);
    viewportEmitTask.flush();
    if (latestViewport) emitEditorViewport(latestViewport);
  }

  function cancelEditorViewportRestore() {
    viewportRestoreGeneration++;
    if (viewportRestoreFrame !== null) {
      cancelAnimationFrame(viewportRestoreFrame);
      viewportRestoreFrame = null;
    }
  }

  function restoreEditorViewport(viewport = props.initialViewport ?? latestViewport) {
    if (!view.value || !viewport) return;
    cancelEditorViewportRestore();
    const generation = viewportRestoreGeneration;
    const restoreScroll = () => {
      if (!view.value || generation !== viewportRestoreGeneration) return;
      view.value.scrollDOM.scrollTo({
        top: viewport.scrollTop,
        left: viewport.scrollLeft,
      });
      view.value.scrollDOM.scrollTop = viewport.scrollTop;
      view.value.scrollDOM.scrollLeft = viewport.scrollLeft;
    };

    restoreScroll();
    nextTick(() => {
      if (generation !== viewportRestoreGeneration) return;
      restoreScroll();
      let attempts = 0;
      const restoreNextFrame = () => {
        if (generation !== viewportRestoreGeneration) return;
        restoreScroll();
        attempts += 1;
        if (attempts >= 32) {
          viewportRestoreFrame = null;
          return;
        }
        viewportRestoreFrame = requestAnimationFrame(restoreNextFrame);
      };
      viewportRestoreFrame = requestAnimationFrame(restoreNextFrame);
    });
  }

  function recordSelection(currentView: EditorViewType) {
    latestSelection = readEditorSelection(currentView);
    if (runtime.editorIsActive) selectionEmitTask.schedule();
  }

  /** Reports the selection right away, for a moment when something else is about to read it. */
  function commitSelection(currentView: EditorViewType) {
    selectionEmitTask.cancel();
    latestSelection = readEditorSelection(currentView);
    if (runtime.editorIsActive) emitEditorSelection(latestSelection);
  }

  function flushBeforeDeactivation() {
    const stateWasCapturedBeforeTabSwitch = tabSwitchStateCaptured;
    tabSwitchStateCaptured = false;
    // A KeepAlive-evicted editor can be unmounted after it was already
    // deactivated. Its DOM scroll position has been reset by then, so flushing
    // that inactive view would overwrite the saved viewport with zero.
    if (runtime.editorIsActive && !stateWasCapturedBeforeTabSwitch) {
      flushEditorViewport();
      flushEditorSelection();
      emit("editorStateFlushed");
    }
  }

  function attach() {
    window.addEventListener(BEFORE_TAB_SWITCH_EVENT, captureEditorStateBeforeTabSwitch);
  }

  function dispose() {
    viewportEmitTask.cancel();
    selectionEmitTask.cancel();
    cancelEditorViewportRestore();
    view.value?.scrollDOM.removeEventListener("scroll", scheduleEditorViewportEmit);
    window.removeEventListener(BEFORE_TAB_SWITCH_EVENT, captureEditorStateBeforeTabSwitch);
  }

  return {
    initializeDocument,
    isSyncingDocument: () => changingDocument,
    normalizedEditorSelection,
    restoreEditorSelection,
    performEditorReveal,
    restoreEditorFocus,
    scheduleEditorViewportEmit,
    restoreEditorViewport,
    cancelEditorViewportRestore,
    recordSelection,
    commitSelection,
    recordBookmarks,
    restoreBookmarks,
    recordFolds,
    restoreFolds,
    flushBeforeDeactivation,
    attach,
    dispose,
  };
}
