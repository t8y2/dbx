import { sqlDocumentText } from "@/lib/editor/sqlDocumentText";
import { ref, type ShallowRef, type Ref } from "vue";
import { useI18n } from "vue-i18n";
import type { EditorView as EditorViewType } from "@codemirror/view";
import { useToast } from "@/composables/useToast";
import type { useSettingsStore } from "@/stores/settingsStore";
import { isAutomaticSearchSelection, type createQueryEditorExecutionViewportOwnership } from "@/lib/editor/queryEditorExecutionViewport";
import { executeModeForDatabase, executionCandidateForMode, resolveSelectionExecutionSql, type SqlExecutionSnapshot, type SqlExecutionOverride, type SqlExecutionCandidate } from "@/lib/sql/sqlExecutionTarget";
import { matchingStatementCache, type ExecutableStatementRangeCache } from "@/lib/sql/executableStatementRangeCache";
import { buildExecutionCandidates, fullSqlRange, splitSqlStatementRanges, hasMultipleExecutionTargets, supportsExecutionTargetPicker } from "@/lib/sql/sqlStatementRanges";
import type { QueryEditorProps } from "./queryEditorTypes";

interface RequestExecuteOptions {
  bypassPicker?: boolean;
  openInNewResultTab?: boolean;
  forceExecuteAll?: boolean;
  /** This run gets no client-side deadline (long Oracle scripts). */
  noClientTimeout?: boolean;
}

interface QueryEditorExecutionOptions {
  props: Readonly<QueryEditorProps>;
  view: ShallowRef<EditorViewType | null>;
  editorRef: Ref<HTMLDivElement | undefined>;
  settingsStore: ReturnType<typeof useSettingsStore>;
  executionViewportOwnership: ReturnType<typeof createQueryEditorExecutionViewportOwnership>;
  sqlStatementParameterOptions: () => Parameters<typeof buildExecutionCandidates>[3];
  statementCache: () => ExecutableStatementRangeCache | null;
  supportsMultiRangeExecution: () => boolean;
  setPreviewRange: (range: { from: number; to: number } | null) => void;
  emitExecutionRequest: (source: SqlExecutionOverride, openInNewResultTab?: boolean, noClientTimeout?: boolean) => void;
  onExecute: (source: SqlExecutionOverride) => void;
}

export function useQueryEditorExecution(options: QueryEditorExecutionOptions) {
  const { props, view, editorRef, settingsStore, executionViewportOwnership, sqlStatementParameterOptions, statementCache, supportsMultiRangeExecution, setPreviewRange, emitExecutionRequest, onExecute } = options;
  const { t } = useI18n();
  const { toast } = useToast();

  // Execution target picker state
  const pickerVisible = ref(false);

  const pickerCandidates = ref<SqlExecutionCandidate[]>([]);

  const pickerActiveIndex = ref(0);

  const pickerAnchor = ref<{ left: number; top: number }>();

  /**
   * Captures a manual selection before a toolbar click can cause a platform
   * focus transition. The snapshot is immutable, so downstream execution keeps
   * the exact SQL and source offsets that were visible when the button was
   * pressed.
   */
  function captureExecutionSnapshot(): SqlExecutionSnapshot | undefined {
    const currentView = view.value;
    if (!currentView || !hasManualExecutionSelection(currentView)) return undefined;
    return sqlExecutionSnapshotFromView(currentView);
  }

  function requestExecute(options: RequestExecuteOptions = {}) {
    if (props.isExecuting && !options.openInNewResultTab) return false;
    executionViewportOwnership.cancelPendingRequest();
    const currentView = view.value;
    if (!currentView) return false;
    return requestExecuteFromView(currentView, options);
  }

  function requestExecuteInNewResultTab() {
    return requestExecute({ bypassPicker: true, openInNewResultTab: true });
  }

  function requestExecuteAll(options: Omit<RequestExecuteOptions, "forceExecuteAll"> = {}) {
    if (props.isExecuting) return false;
    return requestExecute({ ...options, forceExecuteAll: true, bypassPicker: true });
  }

  function requestExecuteFromView(currentView: EditorViewType, options: RequestExecuteOptions) {
    // A manual selection wins for every entry, "execute all" included: that
    // entry means the whole document only when nothing is selected (#17415).
    if (hasManualExecutionSelection(currentView)) {
      // Capture every range before focus can resync the native selection.
      const snapshot = sqlExecutionSnapshotFromView(currentView);
      currentView.focus();
      emitExecutionRequest(snapshot, options.openInNewResultTab, options.noClientTimeout);
      return true;
    }
    currentView.focus();
    const cursorPos = currentView.state.selection.main.head;
    if (!supportsExecutionTargetPicker(props.databaseType)) {
      const snapshot = options.forceExecuteAll
        ? sqlExecutionSnapshotForRange(currentView, {
            sql: sqlDocumentText(currentView.state.doc),
            from: 0,
            to: currentView.state.doc.length,
          })
        : sqlExecutionSnapshotForRange(currentView, { sql: "", from: cursorPos, to: cursorPos });
      emitExecutionRequest(snapshot, options.openInNewResultTab, options.noClientTimeout);
      return true;
    }
    // No selection → resolve the execution target, optionally via the picker.
    const doc = sqlDocumentText(currentView.state.doc);
    const parameterOptions = sqlStatementParameterOptions();
    const executeMode = options.forceExecuteAll ? "all" : executeModeForDatabase(settingsStore.editorSettings, props.databaseType);
    const usePicker = !options.bypassPicker && !options.forceExecuteAll && settingsStore.editorSettings.showExecutionTargetPicker;
    if (!usePicker && executeMode === "all") {
      const full = fullSqlRange(doc);
      if (full) emitExecutionRequest(sqlExecutionSnapshotForRange(currentView, full), options.openInNewResultTab, options.noClientTimeout);
      return true;
    }
    const cached = matchingStatementCache(statementCache(), currentView.state.doc, props.databaseType, parameterOptions);
    const parsed = props.databaseType === "redis" ? undefined : (cached?.statements ?? splitSqlStatementRanges(doc, props.databaseType, parameterOptions));
    const candidates = buildExecutionCandidates(doc, cursorPos, props.databaseType, parameterOptions, parsed, usePicker, cached?.softRanges);
    if (candidates.length === 0) {
      if (executeMode === "current") toast(t("editor.noExecutableStatementAtCursor"), 3000);
      else if (doc.trim()) {
        emitExecutionRequest(sqlExecutionSnapshotForRange(currentView, { sql: doc, from: 0, to: doc.length }), options.openInNewResultTab, options.noClientTimeout);
      }
      return true;
    }
    const candidate =
      executionCandidateForMode(candidates, executeMode, {
        executeAllOnBlankLine: settingsStore.editorSettings.executeAllOnBlankLine,
      }) ??
      (options.forceExecuteAll
        ? {
            kind: "all" as const,
            supportedKinds: ["all" as const],
            label: "allStatements",
            sql: doc,
            from: 0,
            to: doc.length,
          }
        : null);
    if (!candidate) {
      toast(t("editor.noExecutableStatementAtCursor"), 3000);
      return true;
    }
    // The execution shortcut keeps executing the configured target (cursor/all) directly:
    // it stays keyboard-driven and never pops the picker, which is reserved for click entry points.
    // A nested query at the cursor (#15213) also opens the picker when it is
    // enabled: one statement can now mean several executable depths, and the
    // configured "current" target alone no longer describes them all.
    const hasNestedCandidates = candidates.some((item) => item.kind === "nested");
    if (!usePicker || (candidates.length === 1 && candidates[0].supportedKinds.includes("cursor")) || (!hasNestedCandidates && !(parsed ? parsed.length > 1 : hasMultipleExecutionTargets(doc, props.databaseType, parameterOptions)))) {
      emitExecutionRequest(sqlExecutionSnapshotForRange(currentView, candidate), options.openInNewResultTab, options.noClientTimeout);
      return true;
    }
    closePicker();
    pickerCandidates.value = candidates;
    // Keep the configured execution target selected when nested fragments are
    // offered. A nested query may depend on the enclosing statement's scope.
    const defaultIndex = hasNestedCandidates ? Math.max(0, candidates.indexOf(candidate)) : 0;
    pickerActiveIndex.value = defaultIndex;
    pickerAnchor.value = executionPickerAnchor(currentView, cursorPos, candidates.length);
    pickerVisible.value = true;
    setPreviewRange({ from: candidates[defaultIndex].from, to: candidates[defaultIndex].to });
    return true;
  }

  function executionPickerAnchor(currentView: EditorViewType, cursorPos: number, candidateCount: number): { left: number; top: number } | undefined {
    const cursorRect = currentView.coordsAtPos(cursorPos);
    const rootRect = editorRef.value?.getBoundingClientRect();
    if (!cursorRect || !rootRect) return undefined;

    const verticalGap = 8;
    const pickerHeight = 40 + Math.max(1, candidateCount) * 36;
    const verticalMargin = 12;
    const left = rootRect.width / 2;
    const cursorBottom = cursorRect.bottom - rootRect.top;
    const maxTop = Math.max(verticalMargin, rootRect.height - pickerHeight - verticalMargin);
    const top = Math.min(cursorBottom + verticalGap, maxTop);

    return { left, top };
  }

  function onPickerActiveIndexChange(index: number) {
    pickerActiveIndex.value = index;
    const candidate = pickerCandidates.value[index];
    if (candidate) {
      setPreviewRange({ from: candidate.from, to: candidate.to });
    }
  }

  function onPickerConfirm(candidate: SqlExecutionCandidate) {
    const currentView = view.value;
    closePicker();
    onExecute(currentView ? sqlExecutionSnapshotForRange(currentView, candidate) : candidate.sql);
  }

  function closePicker() {
    pickerVisible.value = false;
    pickerAnchor.value = undefined;
    setPreviewRange(null);
    // Restore focus to the CodeMirror editor.
    view.value?.focus();
  }

  function hasManualExecutionSelection(currentView: EditorViewType) {
    const { selection } = currentView.state;
    if (isAutomaticSearchSelection(currentView)) return false;
    const ranges = supportsMultiRangeExecution() ? selection.ranges : [selection.main];
    // A whitespace-only selection is not a scope: downstream resolution trims
    // it away anyway, so the entry must keep its own target instead of
    // submitting SQL that trims to nothing.
    return ranges.some((range) => currentView.state.sliceDoc(range.from, range.to).trim() !== "");
  }

  function sqlExecutionSnapshotForSelection(currentView: EditorViewType, includeSecondarySelections = true): SqlExecutionSnapshot {
    const { selection } = currentView.state;
    const ranges = includeSecondarySelections && supportsMultiRangeExecution() ? selection.ranges : [selection.main];
    const resolved = resolveSelectionExecutionSql(sqlDocumentText(currentView.state.doc), ranges);
    return {
      ...sqlExecutionSnapshotForRange(currentView, resolved ?? { sql: "", from: selection.main.from, to: selection.main.to }),
      ...(resolved?.disjointSelection ? { disjointSelection: true as const } : {}),
    };
  }

  function sqlExecutionSnapshotForRange(currentView: EditorViewType, range: Pick<SqlExecutionCandidate, "sql" | "from" | "to">): SqlExecutionSnapshot {
    return {
      fullSql: sqlDocumentText(currentView.state.doc),
      selectedSql: range.sql,
      cursorPos: currentView.state.selection.main.head,
      selectionFrom: range.from,
      selectionTo: range.to,
      ...(props.databaseType === "jdbc" ? { syntaxDialect: sqlStatementParameterOptions()?.syntaxDialect } : {}),
    };
  }

  function sqlExecutionSnapshotFromView(currentView: EditorViewType, includeSecondarySelections = true): SqlExecutionSnapshot {
    const snapshot = sqlExecutionSnapshotForSelection(currentView, includeSecondarySelections);
    // An explicit selection owns its comment preamble (#17237).
    return hasManualExecutionSelection(currentView) && snapshot.selectedSql.trim() ? { ...snapshot, manualSelection: true } : snapshot;
  }

  return {
    pickerVisible,
    pickerCandidates,
    pickerActiveIndex,
    pickerAnchor,
    captureExecutionSnapshot,
    hasManualExecutionSelection,
    requestExecute,
    requestExecuteAll,
    requestExecuteInNewResultTab,
    executionPickerAnchor,
    onPickerActiveIndexChange,
    onPickerConfirm,
    closePicker,
    sqlExecutionSnapshotFromView,
    sqlExecutionSnapshotForRange,
  };
}
