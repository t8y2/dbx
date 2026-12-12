import { computed, ref, shallowRef, type ShallowRef, type Ref } from "vue";
import { useI18n } from "vue-i18n";
import type { EditorView as EditorViewType } from "@codemirror/view";
import { useToast } from "@/composables/useToast";
import { useConnectionStore } from "@/stores/connectionStore";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import type { useSettingsStore } from "@/stores/settingsStore";
import type { createQueryEditorExecutionViewportOwnership } from "@/lib/editor/queryEditorExecutionViewport";
import { executionCandidateForMode, type SqlExecutionSnapshot, type SqlExecutionOverride, type SqlExecutionCandidate } from "@/lib/sql/sqlExecutionTarget";
import { buildExecutionCandidates, hasMultipleExecutionTargets, supportsExecutionTargetPicker } from "@/lib/sql/sqlStatementRanges";
import type { QueryEditorProps } from "./queryEditorTypes";

interface RequestExecuteOptions {
  ignoreSelection?: boolean;
  bypassPicker?: boolean;
  openInNewResultTab?: boolean;
  forceExecuteAll?: boolean;
  /** This run gets no client-side deadline (long Oracle scripts). */
  noClientTimeout?: boolean;
}

interface EditorExecutionContext {
  editor: EditorViewType;
  document: EditorViewType["state"]["doc"];
  target: string;
}

interface QueryEditorExecutionOptions {
  props: Readonly<QueryEditorProps>;
  view: ShallowRef<EditorViewType | null>;
  editorRef: Ref<HTMLDivElement | undefined>;
  settingsStore: ReturnType<typeof useSettingsStore>;
  executionViewportOwnership: ReturnType<typeof createQueryEditorExecutionViewportOwnership>;
  isSqlScript: () => boolean;
  sqlStatementParameterOptions: () => Parameters<typeof buildExecutionCandidates>[3];
  supportsMultiRangeExecution: () => boolean;
  setPreviewRange: (range: { from: number; to: number } | null) => void;
  emitExecutionRequest: (source: SqlExecutionOverride, openInNewResultTab?: boolean, noClientTimeout?: boolean) => void;
  onExecute: (source: SqlExecutionOverride) => void;
}

export function useQueryEditorExecution(options: QueryEditorExecutionOptions) {
  const { props, view, editorRef, settingsStore, executionViewportOwnership, isSqlScript, sqlStatementParameterOptions, supportsMultiRangeExecution, setPreviewRange, emitExecutionRequest, onExecute } = options;
  const { t } = useI18n();
  const { toast } = useToast();
  const connections = useConnectionStore();

  // Execution target picker state
  const pickerVisible = ref(false);

  const pickerCandidates = ref<SqlExecutionCandidate[]>([]);

  const pickerActiveIndex = ref(0);

  const pickerAnchor = ref<{ left: number; top: number }>();
  let pickerContext: EditorExecutionContext | undefined;
  const pendingScript = shallowRef<EditorExecutionContext & { openInNewResultTab?: boolean }>();
  const scriptConfirmationOpen = computed({
    get: () => pendingScript.value !== undefined,
    set: (open: boolean) => {
      if (!open) pendingScript.value = undefined;
    },
  });

  function captureExecutionContext(editor: EditorViewType): EditorExecutionContext {
    const id = props.connectionId;
    const config = id ? connections.getConfig(id) : undefined;
    const target = JSON.stringify([props.tabId, id, props.catalog, props.database, props.schema, props.clientSessionId, config && connectionConfigFingerprint(config), config?.default_schema, id && connections.connectionStateRevision(id)]);
    return { editor, document: editor.state.doc, target };
  }

  function executionContextIsCurrent(context: EditorExecutionContext): boolean {
    return view.value === context.editor && context.editor.state.doc === context.document && !hasManualExecutionSelection(context.editor) && captureExecutionContext(context.editor).target === context.target;
  }

  function requestFullScriptConfirmation(editor: EditorViewType, openInNewResultTab?: boolean): boolean {
    if (settingsStore.editorSettings.confirmFullScriptExecution === false) return false;
    pendingScript.value = { ...captureExecutionContext(editor), openInNewResultTab };
    return true;
  }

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
    if (props.isExecuting) return false;
    executionViewportOwnership.cancelPendingRequest();
    const currentView = view.value;
    if (!currentView) return false;
    return requestExecuteFromView(currentView, options);
  }

  function requestExecuteInNewResultTab() {
    if (props.isExecuting) return false;
    return requestExecute({ bypassPicker: true, openInNewResultTab: true });
  }

  function requestExecuteAll(options: Omit<RequestExecuteOptions, "forceExecuteAll"> = {}) {
    if (props.isExecuting) return false;
    return requestExecute({ ...options, ignoreSelection: true, forceExecuteAll: true, bypassPicker: true });
  }

  function requestExecuteScript() {
    const editor = view.value;
    if (!editor || props.isExecuting || props.hideExecutionControls) return false;
    executionViewportOwnership.cancelPendingRequest();
    const snapshot = sqlExecutionSnapshotFromView(editor);
    if (hasManualExecutionSelection(editor)) {
      if (snapshot.selectedSql.trim()) emitExecutionRequest(snapshot);
      return true;
    }
    if (!snapshot.fullSql.trim()) return true;
    return requestFullScriptConfirmation(editor) || requestExecuteAll();
  }

  function confirmExecuteScript() {
    const pending = pendingScript.value;
    pendingScript.value = undefined;
    if (!pending || props.isExecuting || props.hideExecutionControls) return;
    if (!executionContextIsCurrent(pending)) {
      toast(t("editor.scriptExecutionTargetChanged"), 3000);
      return;
    }
    requestExecuteAll({ openInNewResultTab: pending.openInNewResultTab });
  }

  function requestExecuteFromView(currentView: EditorViewType, options: RequestExecuteOptions) {
    if (!options.ignoreSelection && !options.forceExecuteAll && hasManualExecutionSelection(currentView)) {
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
            sql: currentView.state.doc.toString(),
            from: 0,
            to: currentView.state.doc.length,
          })
        : sqlExecutionSnapshotFromView(currentView);
      emitExecutionRequest(snapshot, options.openInNewResultTab, options.noClientTimeout);
      return true;
    }
    // No selection → resolve the execution target, optionally via the picker.
    const doc = currentView.state.doc.toString();
    const parameterOptions = sqlStatementParameterOptions();
    const candidates = buildExecutionCandidates(doc, cursorPos, props.databaseType, parameterOptions);
    const executeMode = options.forceExecuteAll ? "all" : settingsStore.editorSettings.executeMode;
    if (candidates.length === 0) {
      if (executeMode === "current") toast(t("editor.noExecutableStatementAtCursor"), 3000);
      else if (doc.trim()) {
        if (isSqlScript() && !options.forceExecuteAll && requestFullScriptConfirmation(currentView, options.openInNewResultTab)) return true;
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
    if (options.bypassPicker || options.forceExecuteAll || !settingsStore.editorSettings.showExecutionTargetPicker || (!hasMultipleExecutionTargets(doc, props.databaseType, parameterOptions) && !hasNestedCandidates)) {
      if (isSqlScript() && !options.forceExecuteAll && (executeMode === "all" || !candidate.supportedKinds.includes("cursor")) && requestFullScriptConfirmation(currentView, options.openInNewResultTab)) return true;
      emitExecutionRequest(sqlExecutionSnapshotForRange(currentView, candidate), options.openInNewResultTab, options.noClientTimeout);
      return true;
    }
    closePicker();
    pickerContext = captureExecutionContext(currentView);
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
    const context = pickerContext;
    closePicker();
    if (!context || props.isExecuting || props.hideExecutionControls) return;
    if (!executionContextIsCurrent(context)) {
      toast(t("editor.scriptExecutionTargetChanged"), 3000);
      return;
    }
    onExecute(sqlExecutionSnapshotForRange(context.editor, candidate));
  }

  function closePicker() {
    pickerVisible.value = false;
    pickerContext = undefined;
    pickerAnchor.value = undefined;
    setPreviewRange(null);
    // Restore focus to the CodeMirror editor.
    view.value?.focus();
  }

  function hasManualExecutionSelection(currentView: EditorViewType) {
    const { selection } = currentView.state;
    return supportsMultiRangeExecution() ? selection.ranges.some((range) => !range.empty) : !selection.main.empty;
  }

  function sqlExecutionSnapshotFromView(currentView: EditorViewType, includeSecondarySelections = true): SqlExecutionSnapshot {
    const { selection } = currentView.state;
    const ranges = includeSecondarySelections && supportsMultiRangeExecution() ? selection.ranges.filter((range) => !range.empty) : [];
    if (ranges.length === 0) ranges.push(selection.main);
    // CodeMirror sorts ranges by document position. Submit their text as one
    // script so statements can share session state (for example, MySQL SET @var).
    return {
      ...sqlExecutionSnapshotForRange(currentView, {
        sql: ranges.map(({ from, to }) => currentView.state.sliceDoc(from, to)).join("\n"),
        from: ranges[0]!.from,
        to: ranges[ranges.length - 1]!.to,
      }),
      ...(ranges.length > 1 ? { disjointSelection: true } : {}),
    };
  }

  function sqlExecutionSnapshotForRange(currentView: EditorViewType, range: Pick<SqlExecutionCandidate, "sql" | "from" | "to">): SqlExecutionSnapshot {
    return {
      fullSql: currentView.state.doc.toString(),
      selectedSql: range.sql,
      cursorPos: currentView.state.selection.main.head,
      selectionFrom: range.from,
      selectionTo: range.to,
      ...(props.databaseType === "jdbc" ? { syntaxDialect: sqlStatementParameterOptions()?.syntaxDialect } : {}),
    };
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
    requestExecuteScript,
    scriptConfirmationOpen,
    confirmExecuteScript,
    requestExecuteInNewResultTab,
    executionPickerAnchor,
    onPickerActiveIndexChange,
    onPickerConfirm,
    closePicker,
    sqlExecutionSnapshotFromView,
    sqlExecutionSnapshotForRange,
  };
}
