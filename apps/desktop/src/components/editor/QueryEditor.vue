<script lang="ts">
// Replay guard for the toolbar format/compress requests. The ids are global
// monotonic counters shared by every tab, and ContentArea delivers them by
// gating the inactive tab's prop back to `undefined`; returning to the tab
// re-arms the same stale id on the reused editor instance (a replay, not a new
// command). The cursors live at module scope — not in `<script setup>` — so
// they also survive an editor unmount/remount (data-page switches), letting a
// freshly mounted editor consume the stale id instead of replaying it. The
// check is strictly monotonic (`>`), not `!==`: because ids are shared across
// tabs, a lower id is always an already-handled request from an active tab
// (delivery is same-tick), never a pending undelivered one.
let lastHandledFormatRequestId = 0;
let lastHandledCompressRequestId = 0;
let lastHandledKeywordCaseRequestId = 0;
let vimMappingsApplied = false;
let vimClipboardConfigured = false;
</script>

<script setup lang="ts">
import { localFormatSourceCurrent, localFormatterOptions, localFormatRange, localFormatChange } from "@/lib/sql/localSqlFormatter";
import { resolveWindowContext } from "@/lib/app/windowContext";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { tableReads } from "@/lib/metadata/tableMetadataReads";
import { recordSqlDocumentChange } from "@/lib/sql/sqlWorkerDocument";
import { recordSqlRegionDocumentChange } from "@/lib/editor/sqlRegionFoldRanges";
import { selectedCharacterCount, sqlDocumentText } from "@/lib/editor/sqlDocumentText";
import { keywordRecasedOnSpace, useQueryEditorCompletionKeys } from "./useQueryEditorCompletionKeys";
import { useQueryEditorPointer } from "./useQueryEditorPointer";
import { useQueryEditorTableDrop } from "./useQueryEditorTableDrop";
import { createQueryEditorHoverContent } from "./queryEditorHoverContent";
import { useQueryEditorHover } from "./useQueryEditorHover";
import { useQueryEditorObjectNavigation } from "./useQueryEditorObjectNavigation";

import { useQueryEditorCodeMirror } from "./useQueryEditorCodeMirror";
import { configureQueryEditorSqlExtensions } from "./queryEditorSqlExtensions";
import { useQueryEditorStatementBoundaries } from "./useQueryEditorStatementBoundaries";
import { createQueryEditorCodeMirrorRuntime } from "./queryEditorCodeMirrorRuntime";
import { useQueryEditorCompletion } from "./useQueryEditorCompletion";

import { useQueryEditorCompletionMetadata } from "./useQueryEditorCompletionMetadata";
import { ref, onMounted, onBeforeUnmount, onActivated, onDeactivated, watch, shallowRef, computed, nextTick } from "vue";
import { useI18n } from "vue-i18n";

import { EditorState as CodeMirrorEditorState, Transaction } from "@codemirror/state";
import type { Text } from "@codemirror/state";
import { sameStatementExecutionMarkers, type StatementExecutionMarker } from "@/lib/tabs/tabPresentation";
import type { EditorView as EditorViewType } from "@codemirror/view";
import { search as cmSearch } from "@codemirror/search";
import { useQueryEditorBatchSelection } from "./useQueryEditorBatchSelection";
import { useQueryEditorDiagnostics } from "./useQueryEditorDiagnostics";
import { useQueryEditorDocumentState } from "./useQueryEditorDocumentState";
import type { QueryEditorProps } from "./queryEditorTypes";
import { useQueryEditorLayout } from "./useQueryEditorLayout";
import { useQueryEditorExecution } from "./useQueryEditorExecution";
import { useQueryEditorTextActions } from "./useQueryEditorTextActions";
import { useQueryEditorIntentions } from "./useQueryEditorIntentions";
import QueryEditorIntentionPopup from "./QueryEditorIntentionPopup.vue";
import EditorSearchPanel from "./EditorSearchPanel.vue";
import { useQuerySearchScope } from "@/composables/useQuerySearchScope";
import EditorGotoLinePanel from "./EditorGotoLinePanel.vue";
import EditorRenameAliasPanel from "./EditorRenameAliasPanel.vue";
import { resolveSqlAliasRenameSession, type SqlAliasRenameSession } from "@/lib/editor/codemirrorSqlAliasRename";
import SqlExecutionTargetPicker from "./SqlExecutionTargetPicker.vue";
import DelimitedListDialog from "./DelimitedListDialog.vue";
import TableStructurePeekDialog from "./TableStructurePeekDialog.vue";
import type { TableStructurePeekInsertKind } from "./TableStructurePeekDialog.vue";
import type { ColumnInfo } from "@/types/database";
import { createColumnReferencePayload, tableReferenceInsertText } from "@/lib/editor/queryEditorTableDrop";
import { cutQueryEditorLine } from "@/lib/editor/queryEditorCutLine";
import { clearRememberedFocusedQueryEditorView, focusedQueryEditorView, queryEditorInsertContext, registerQueryEditorInsertContext, rememberFocusedQueryEditorView, rememberedQueryEditorView, unregisterQueryEditorInsertContext } from "@/lib/editor/focusedQueryEditorView";
import { loadObjectMetadataFacet } from "@/lib/metadata/objectMetadataCache";
import { structurePeekPanelId, structurePeekZIndexesByOrder } from "@/lib/editor/structurePeekPanel";
import { createQueryEditorNativeSelectionGuard, parkEditorNativeSelection, type EditorNativeSelectionPark } from "@/lib/editor/queryEditorNativeSelection";
import { createQueryEditorMultilineImeExtension } from "@/lib/editor/queryEditorMultilineIme";
import SnippetQuickAddDialog from "./SnippetQuickAddDialog.vue";
import CodeSnapshotDialog from "@/components/codeSnapshot/CodeSnapshotDialog.vue";
import ClipboardCompareDialog from "./ClipboardCompareDialog.vue";
import QueryEditorContextMenu, { type QueryEditorContextMenuState, type QueryEditorContextMenuActions } from "./QueryEditorContextMenu.vue";

import { clipboardLineEndings, copyToClipboard, readTextFromClipboard } from "@/lib/common/clipboard";

import { isSqlExecutionSnapshot, resolveExecutableSql, type SqlExecutionOverride } from "@/lib/sql/sqlExecutionTarget";
import { resolveContextMenuExportSql, splitContextMenuExportStatements } from "@/lib/sql/contextMenuExportSql";
import { splitSqlStatementRanges, supportsExecutionTargetPicker, type SqlTextRange } from "@/lib/sql/sqlStatementRanges";
import { classifySqlRisk } from "@/lib/sql/sqlRisk";
import { extractSqlParameters } from "@/lib/sql/sqlParameters";
import { qualifiedTableName } from "@/lib/table/tableSelectSql";
import {
  executableCodeBlockRangeStartingAt as executableCodeBlockRangeStartingAtLine,
  executableScriptFromStatement,
  executableStatementRangeAtCursor,
  executableStatementRangeCacheForDoc,
  executableStatementRangeStartingAt as executableStatementRangeStartingAtLine,
  type ExecutableStatementRangeCache,
} from "@/lib/sql/executableStatementRangeCache";
import { sqlRegionDialect } from "@/lib/editor/sqlRegionFoldRanges";
import { buildUnwrapCodeBlockEdit, executableCodeBlockRange, findEnclosingCodeBlock, nextDefaultCodeBlockName, parseSqlCodeBlocksInDoc, supportsSqlCodeBlocks, validatedWrapCodeBlockEdit } from "@/lib/sql/sqlCodeBlocks";
import { statementNavigationTarget, type StatementNavigationDirection } from "@/lib/sql/statementNavigation";

import { looksLikeDmlStatement } from "@/lib/sql/dmlChangePreview";

import { canFormatSqlForDatabaseType, formatSqlText, compressSqlText, type SqlFormatterDiagnostic } from "@/lib/sql/sqlFormatter";
import { parseSqlFormatError, type SqlFormatErrorDetail } from "@/lib/sql/sqlFormatError";
import { applySqlKeywordCase, loadSqlKeywordSpans } from "@/lib/sql/sqlKeywordCase";
import { detectAndFormatStructured } from "@/lib/sql/autoFormat";
import { restoreSqlFromSourcePaste } from "@/lib/sql/sqlSourcePaste";
import { enabledSqlParameterSyntaxes, resolveSqlVariableSyntaxToggles } from "@/lib/sql/sqlVariableSyntax";

import { createQueryEditorExecutionViewportOwnership, isQueryEditorPositionVisible, locateCursorForGutterExecution, searchMatchSelection } from "@/lib/editor/queryEditorExecutionViewport";
import { mapQueryEditorFormatSelection } from "@/lib/editor/queryEditorFormatSelection";
import { mapDataGripSelectionUsingWorker } from "@/lib/sql/sqlFormatterWorker";
import { joinQueryEditorLines } from "@/lib/editor/queryEditorJoinLines";

import { resolveSqlSingleQuoteKeyAction } from "@/lib/sql/sqlQuoteCaret";

import { formatMongoShellText } from "@/lib/mongo/mongoFormatter";
import { detectAndFormatElasticsearchRequests } from "@/lib/elasticsearch/elasticsearchFormatter";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { DEFAULT_EDITOR_SETTINGS, useSettingsStore } from "@/stores/settingsStore";
import { useTheme } from "@/composables/useTheme";
import { useToast } from "@/composables/useToast";
import { buildSelectStarExpansion, selectStarResultColumnsMatch } from "@/lib/sql/sqlCompletion";

import { sqlCompletionContextFromSemantic, sqlSemanticSelectStarIsOnlyProjection, sqlSemanticSelectStarQualifierSql, sqlSemanticSelectStarTableSources } from "@/lib/sql/semantic/completion";
import { buildSqlSemanticModel } from "@/lib/sql/semantic/model";

import { isSqlRoutineCallNavigationCandidate, sqlObjectNavigationSourceKind, type SqlObjectNavigationTarget } from "@/lib/sql/sqlNavigation";

import { resolveEditorThemeColors } from "@/lib/editor/editorThemeSettings";
import { EDITOR_FONT_FAMILY_CSS_VAR, EDITOR_FONT_SIZE_CSS_VAR, editorDiagnosticColors, editorThemeAppearanceFor, loadSqlEditorTheme, editorFontTheme, sqlCompletionTheme } from "@/lib/editor/editorThemes";
import { shouldShowStatementGutter } from "@/lib/editor/codemirrorStatementGutter";

import { createQueryEditorSqlShortcutDomHandler, isCharacterProducingShortcut } from "@/lib/editor/queryEditorSqlShortcut";
import { createQueryEditorReplaceShortcutBindings, createQueryEditorReplaceShortcutHandler, createQueryEditorSearchKeymap } from "@/lib/editor/queryEditorSearchKeymap";
import { createQueryEditorEscapeHandler } from "@/lib/editor/queryEditorEscape";
import { buildQueryEditorLineNumbersExtension, createQueryEditorLineNumberAlignmentExtension } from "@/lib/editor/queryEditorLineNumbers";
import { createQueryEditorBookmarks, type QueryEditorBookmarks } from "@/lib/editor/codemirrorBookmarks";
import { createObjectSourceDiffExtension, type ObjectSourceDiffExtensionHandle } from "@/lib/editor/codemirrorObjectSourceDiff";
import { computeObjectSourceLineDiff } from "@/lib/editor/objectSourceDiff";
import { createQueryEditorLastEditLocations, type QueryEditorLastEditLocations } from "@/lib/editor/codemirrorLastEditLocation";
import { keepGuttersAttachedDuringSync } from "@/lib/editor/codemirrorGutterSync";
import { searchKeymapWithoutModD } from "@/lib/editor/codemirrorSearchKeymap";
import { defaultKeymapForGlobalShortcuts } from "@/lib/editor/codemirrorDefaultKeymap";
import { createQueryEditorFoldShortcutBindings, foldKeymapWithoutAllBindings } from "@/lib/editor/queryEditorFoldKeymap";
import { createShowWhitespaceExtension } from "@/lib/editor/codemirrorShowWhitespace";

import { clampEditorFontSize, createEditorWheelZoomController, createEditorZoomCommitScheduler, fontSizeFromGestureScale } from "@/lib/editor/editorZoom";
import { SQL_EDITOR_LINE_HEIGHT_CSS_VAR } from "@/lib/editor/sqlEditorLineHeight";
import { buildSqlShortcutExecutionSql, enabledSqlShortcutActions, resolveSqlShortcutForDatabase, uniqueSqlShortcutBindings } from "@/lib/sql/sqlShortcutActions";
import { resolveSqlShortcutTableToken } from "@/lib/sql/sqlShortcutTableTarget";
import { normalizeShortcutSettings, shortcutToCodeMirrorKey } from "@/lib/editor/shortcutRegistry";
import { isExecuteSqlInNewResultTabShortcut, matchesShortcut } from "@/lib/editor/keyboardShortcuts";
import { createCapsLockShiftShortcutHandler, needsCapsLockGuard, type CapsLockShiftShortcutBinding } from "@/lib/editor/capsLockShiftShortcut";
import { trimmedSelectionLayer } from "@/lib/editor/codemirrorTrimmedSelectionLayer";
import { highlightActiveCursorLineGutter } from "@/lib/editor/codemirrorActiveLineGutter";
import { compilerErrorGutter, setCompilerErrorLines } from "@/lib/editor/codemirrorCompilerErrors";
import { editorClipboardLineEndingsExtension } from "@/lib/editor/editorClipboardLineEndings";
import { applyVimConfig, isVimMappingCommand, loadVimConfig } from "@/lib/editor/vimConfig";
import { createVimImeGuard } from "@/lib/editor/vimImeGuard";
import { configureVimSystemClipboard } from "@/lib/editor/vimSystemClipboard";
import { configureVimDbxActions, DBX_VIM_ACTION_EVENT, type DbxVimActionEvent } from "@/lib/editor/vimDbxActions";
import type { ShortcutActionId } from "@/lib/editor/shortcutRegistry";

import { selectionMatchOccurrences } from "@/lib/editor/codemirrorSelectionMatches";

import { createInsertValueHintsExtension, refreshInsertValueHintsEffect, requestInsertValueHintsRefresh, supportsInsertValueHints } from "@/lib/editor/codemirrorInsertValueHints";
import { foldedRanges } from "@codemirror/language";
import type { SavedSqlEditorFold } from "@/lib/app/savedSqlEditorPosition";
import { createConsistentFoldGutter } from "@/lib/editor/codemirrorFoldGutter";
import { createSqlBlockFoldService, sqlBeginEndMatching } from "@/lib/editor/codemirrorSqlBlockFolding";
import { focusEditorView, shouldFocusQueryEditorOnMount } from "@/lib/editor/queryEditorFocus";
import { createSqlUnknownObjectHighlights, refreshSqlUnknownObjectHighlights } from "@/lib/editor/codemirrorSqlUnknownObjectHighlights";
import { shouldAnalyzeSqlInBackground, QUERY_EDITOR_DEFERRED_COMPLETION_MAX_EDIT_CHARS, shouldParseQueryEditorSyntax, shouldUseQueryEditorLargeDocumentMode, shouldUseQueryEditorLargeDocumentModeForSize } from "@/lib/editor/queryEditorLargeDocument";
import { startsQueryEditorRectangularSelection } from "@/lib/editor/queryEditorPointerSelection";
import { createQueryEditorMultiCursorMouseSelection } from "@/lib/editor/queryEditorMultiCursorMouseSelection";
import { LARGE_PASTE_HISTORY_USER_EVENT, normalizeQueryEditorPasteText, recoverableNativePasteSuffix, shouldRecoverLargeTauriPaste } from "@/lib/editor/queryEditorLargePaste";

import { keepQueryEditorPasteCaretOnLastContentLine } from "@/lib/editor/queryEditorClipboardPaste";
import { computePasteCaretResyncTarget } from "@/lib/editor/queryEditorPasteCaretResync";

import { extendQueryEditorSelection, runQueryEditorAltExtendSelection } from "@/lib/editor/queryEditorExtendSelection";
import { addNextQueryEditorSelectionOccurrence, selectAllQueryEditorSelectionOccurrences } from "@/lib/editor/queryEditorOccurrenceSelection";
import { selectLineEnds } from "@/lib/editor/selectLineEnds";
import { scrollEditorLine } from "@/lib/editor/scrollEditorLine";
import { createQueryEditorStringMouseSelection } from "@/lib/editor/queryEditorStringMouseSelection";
import { createQueryEditorParenthesisMouseSelection } from "@/lib/editor/queryEditorParenthesisMouseSelection";
import { createQueryEditorCompletionShortcutBindings } from "@/lib/editor/queryEditorCompletionShortcut";
import { handleQueryEditorCompletionNavigation } from "@/lib/editor/queryEditorCompletionNavigation";
import { createQueryEditorLineCommentShortcutBindings } from "@/lib/editor/queryEditorLineComment";
import { createQueryEditorSelectionCaseShortcutBindings } from "@/lib/editor/queryEditorSelectionCaseShortcut";
import { createQueryEditorExecutionShortcutBindings, createQueryEditorExecutionShortcutHandler, createQueryEditorPostCompositionKeyGuard } from "@/lib/editor/queryEditorExecutionShortcut";
import { createQueryEditorImeSyllableSpaceGuard } from "@/lib/editor/queryEditorImeSyllableSpaceGuard";
import { isSchemaAware, isSingleDatabase, supportsPlDebugRoutine, supportsQueryEditorBlockComments, supportsSqlInListPaste, supportsTableImport } from "@/lib/database/databaseFeatureSupport";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { effectiveDatabaseTypeForConnection, jdbcStatementRangeDialect } from "@/lib/database/jdbcDialect";
import { launchPlDebugFromEditor } from "@/components/debug/plDebugLaunch";
import {
  extractQualifiedIdentifierPartsAt,
  normalizeLocateCandidate,
  queryContextObjectRoute,
  queryTableCandidateAtSqlPosition,
  queryColumnDdlTarget,
  resolveQueryContextCandidateDatabase,
  resolveQueryContextObjectTarget,
  type QueryContextObjectAction,
  type QueryContextObjectTarget,
} from "@/lib/sql/queryCursorTableTarget";
import type { SqlImportTableOriginContext } from "@/lib/import/verifyEditorTableImportTarget";
import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { isMacOS } from "@/lib/backend/platform";
import { foldsUnquotedIdentifiers, resolveSqlDialectId, sqlSemanticDialectFor } from "@/lib/sql/semantic/dialect";
import { queryEditorStatementDatabaseType } from "@/lib/mongo/mongoSql";
import { kingbaseSqlDatabaseType } from "@/lib/database/jdbcDialect";
import type { SqlCompletionColumn, SqlCompletionContext, SqlCompletionReferencedTable } from "@/lib/sql/sqlCompletion";

const props = defineProps<QueryEditorProps>();

function sqlBehaviorDialect(): "mysql" | "postgres" | "sqlserver" | undefined {
  const mode = kingbaseSqlType.value;
  if (props.databaseType === "kingbase") return mode === "oracle" ? undefined : (mode ?? "postgres");
  // clickhouse and soql ride the SQL editor but have no matching behavior dialect;
  // fall back to the connection's dialect (undefined for Salesforce).
  if (props.syntaxDialect === "oracle") return undefined;
  return props.syntaxDialect === "clickhouse" || props.syntaxDialect === "soql" ? props.dialect : (props.syntaxDialect ?? props.dialect);
}

function sqlSyntaxDialect() {
  if (props.databaseType === "kingbase") return kingbaseSqlType.value ?? "postgres";
  return props.syntaxDialect ?? props.dialect;
}

function queryEditorSelectionLanguage(): "sql" | "text" {
  const databaseType = props.databaseType;
  if (databaseType === "mongodb" && props.mongoQueryLanguage === "sql") return "sql";
  return databaseType === "redis" || databaseType === "mongodb" || databaseType === "elasticsearch" || databaseType === "easysearch" || databaseType === "meilisearch" || databaseType === "solr" || databaseType === "victoriametrics" ? "text" : "sql";
}

function statementDatabaseType() {
  return queryEditorStatementDatabaseType(props.databaseType, props.mongoQueryLanguage);
}

const COMPLETION_REMOTE_LATENCY_BUDGET_MS = 120;
const COMPLETION_DEBOUNCE_DELAY_MS = 150;
const COMPLETION_TRIGGER_DEFER_DELAY_MS = 50;
const COMPLETION_TAB_RETRY_DELAY_MS = 16;
const COMPLETION_TAB_MAX_WAIT_MS = COMPLETION_DEBOUNCE_DELAY_MS + COMPLETION_REMOTE_LATENCY_BUDGET_MS + 100;
// Enter waits for an in-flight completion re-query on the same budget as Tab. A
// shorter window accepted only some of the pending queries: the rest expired and
// turned the user's Enter into a newline while the popup was still showing the
// highlighted option (#16218).
const COMPLETION_ENTER_MAX_WAIT_MS = COMPLETION_TAB_MAX_WAIT_MS;
// Signature-help only ever looks backward from the cursor; past this distance
// no human-authored call site is worth the scan on huge documents.
const SQL_SIGNATURE_HELP_WINDOW_CHARS = 10_000;
// Internal rollback switch: flip to false to route completion, diagnostics, and navigation through the legacy SQL context path.
const SEMANTIC_SQL_COMPLETION_ENABLED = true;
// Master switch for colouring table/column names that the connected database does not have.
// There is no settings entry yet: flip this to false to turn the whole feature off.
const SQL_UNKNOWN_OBJECT_HIGHLIGHT_ENABLED = true;

const emit = defineEmits<{
  "update:modelValue": [value: string];
  selectionChange: [value: string];
  cursorChange: [pos: number];
  previewChangesAvailable: [value: boolean];
  formatError: [message: string, detail?: SqlFormatErrorDetail];
  execute: [source: SqlExecutionOverride];
  executeInNewResultTab: [source: SqlExecutionOverride];
  explain: [];
  exportQuery: [payload: { sql: string; format: "csv" | "xlsx" | "txt"; columnComments?: (string | null)[]; statements?: string[] }];
  save: [];
  clickTable: [target: SqlObjectNavigationTarget];
  viewTableData: [target: SqlObjectNavigationTarget];
  viewTableDdl: [target: SqlObjectNavigationTarget];
  editTableStructure: [target: SqlObjectNavigationTarget];
  importTableData: [target: SqlObjectNavigationTarget, origin?: SqlImportTableOriginContext];
  openObjectSource: [target: SqlObjectNavigationTarget, initialEditing: boolean];
  clickColumn: [columns: Array<{ name: string; table: string; schema?: string }>, error?: string | undefined];
  closeColumnPanel: [];
  viewportChange: [viewport: { scrollTop: number; scrollLeft: number }, tabId?: string];
  selectionStateChange: [selection: { anchor: number; head: number }];
  bookmarksChange: [lines: number[], tabId?: string];
  foldsChange: [ranges: SavedSqlEditorFold[], tabId: string, document: string];
  editorStateFlushed: [];
  editorRevealConsumed: [];
  sendSelectionToAi: [sql: string];
}>();

const editorRef = ref<HTMLDivElement>();

useQueryEditorLayout(editorRef);

const view = shallowRef<EditorViewType | null>(null);
watch(
  [view, () => props.compilerErrorLines],
  ([editor, lines], [, previous]) => {
    if (editor && (lines?.length || previous?.length)) editor.dispatch({ effects: setCompilerErrorLines.of(lines ?? []) });
  },
  { flush: "post" },
);
const contextMenuOpen = ref(false);
let contextMenuPointerCleanup: (() => void) | null = null;

// The editor's own context menu is a DOM overlay, so a long selection stays
// live underneath it and macOS keeps asking the web view to serialize that
// selection while the pointer moves over the menu. Parking the browser
// selection for as long as the menu is up is what keeps right click usable on
// a few hundred selected lines; see queryEditorNativeSelection.ts.
let parkedNativeSelection: EditorNativeSelectionPark | null = null;

function parkNativeSelectionUnderContextMenu() {
  const currentView = view.value;
  if (!currentView) return;
  parkedNativeSelection?.release();
  // `clipboardLineEndings` is what the editor registers as its
  // `clipboardOutputFilter`; passing it here keeps Cmd+C working while the
  // selection is parked and leaves the copied bytes unchanged.
  parkedNativeSelection = parkEditorNativeSelection(currentView, { finalizeClipboardText: clipboardLineEndings });
}

function releaseParkedNativeSelection() {
  parkedNativeSelection?.release();
  parkedNativeSelection = null;
}

watch(
  contextMenuOpen,
  (open) => {
    if (open) parkNativeSelectionUnderContextMenu();
    else releaseParkedNativeSelection();
  },
  { flush: "sync" },
);

const executionViewportOwnership = createQueryEditorExecutionViewportOwnership();

const connectionStore = useConnectionStore();
const settingsStore = useSettingsStore();
const kingbaseConfig = computed(() => (props.databaseType === "kingbase" && props.connectionId ? connectionStore.getConfig(props.connectionId) : undefined));
const kingbaseSqlType = computed(() => kingbaseSqlDatabaseType(kingbaseConfig.value));

function sqlStatementParameterOptions() {
  const compatibilityMode = props.databaseType === "opengauss" ? connectionStore.databaseCompatibilityMode(props.connectionId, props.database) : kingbaseConfig.value?.database_info?.compatibilityMode;
  const toggles = resolveSqlVariableSyntaxToggles(settingsStore.editorSettings.sqlVariableSyntaxOverrides, props.databaseType, settingsStore.editorSettings.sqlVariableSubstitutionEnabled, compatibilityMode);
  return {
    databaseType: kingbaseSqlType.value ?? props.databaseType,
    compatibilityMode,
    syntaxDialect: props.databaseType === "jdbc" ? sqlSyntaxDialect() : undefined,
    rangeDialect: props.connectionId ? jdbcStatementRangeDialect(connectionStore.getConfig(props.connectionId)) : undefined,
    enabledSyntaxes: enabledSqlParameterSyntaxes(toggles),
  };
}
const { isDark, themePalette, activeCustomUiColors } = useTheme();
const { t } = useI18n();
const { toast } = useToast();
const sqlDriverProfile = computed(() => (props.connectionId ? connectionStore.getConfig(props.connectionId)?.driver_profile : undefined));
const MAX_COMPLETION_TABLES = 200;
const PRESTO_ON_DEMAND_TABLE_COMPLETION_MIN_PREFIX = 2;
const PRESTO_ON_DEMAND_TABLE_COMPLETION_LIMIT = 20;
const SQL_UNKNOWN_OBJECT_INITIAL_DELAY_MS = 900;
const SQL_UNKNOWN_OBJECT_DEBOUNCE_MS = 600;
const liveFontSize = ref(settingsStore.editorSettings.fontSize);
const gestureStartFontSize = ref(settingsStore.editorSettings.fontSize);
const isGestureZooming = ref(false);

const {
  pickerVisible,
  pickerCandidates,
  pickerActiveIndex,
  pickerAnchor,
  captureExecutionSnapshot,
  hasManualExecutionSelection,
  requestExecute,
  requestExecuteAll,
  requestExecuteInNewResultTab,
  onPickerActiveIndexChange,
  onPickerConfirm,
  closePicker,
  sqlExecutionSnapshotFromView,
  sqlExecutionSnapshotForRange,
} = useQueryEditorExecution({
  props,
  view,
  editorRef,
  settingsStore,
  executionViewportOwnership,
  sqlStatementParameterOptions,
  statementCache: () => executableStatementRangeCache,
  supportsMultiRangeExecution: () => queryEditorSelectionLanguage() === "sql" && (!props.databaseType || supportsExecutionTargetPicker(props.databaseType) || props.databaseType === "mongodb"),
  setPreviewRange,
  emitExecutionRequest,
  onExecute: (source) => emit("execute", source),
});

const searchPanelRef = ref<InstanceType<typeof EditorSearchPanel>>();
const resultSearchPeer = useQuerySearchScope(
  "sql",
  () => props.tabId,
  (text) => searchPanelRef.value?.openSearch(text) ?? false,
);
const gotoLinePanelRef = ref<InstanceType<typeof EditorGotoLinePanel>>();
const renameAliasPanelRef = ref<InstanceType<typeof EditorRenameAliasPanel>>();
const { intentionPopup, closeIntentionPopup, executeIntentionAction, handleSqlIntentionActions } = useQueryEditorIntentions({ props, view, sqlBehaviorDialect, focusEditor });

const selectedSql = ref("");
const selectedCharacters = ref(0);
// 右键菜单打开处的文档位置：导出只取该处的单条语句，避免把多语句整篇文档交给后端。
const contextMenuPosition = ref<number | null>(null);
const {
  delimitedListOpen,
  delimitedListSelectedText,
  codeSnapshotOpen,
  codeSnapshotSource,
  clipboardCompareOpen,
  clipboardCompareSnapshot,
  openClipboardCompare,
  openCodeSnapshot,
  openDelimitedListDialog,
  applyDelimitedListResult,
  copySelectedSqlFromContextMenu,
  copySelectedSqlAsRichTextFromContextMenu,
  cutSelectedSqlFromContextMenu,
  pasteClipboardSqlFromContextMenu,
  pasteClipboardSqlRestoringSource,
  toggleCommentFromContextMenu,
  toggleBlockCommentFromContextMenu,
  selectAllSqlFromContextMenu,
  convertSelectedSqlCase,
  convertSelectedNamingStyle,
  pasteClipboardAsSqlInCondition,
  deleteEmptyLines,
} = useQueryEditorTextActions({
  props,
  view,
  selectedSql,
  settingsStore,
  sqlBehaviorDialect,
  focusEditor,
  getEditorSelection: () => codeMirrorRuntime.codeMirrorEditorSelection,
  toggleLineComment: (currentView) => {
    codeMirrorRuntime.codeMirrorToggleLineComment?.(currentView);
  },
  toggleBlockComment: (currentView) => {
    codeMirrorRuntime.codeMirrorToggleBlockComment?.(currentView);
  },
});
const executableSql = ref("");
const previewContextSql = ref("");
interface StructurePeekPanelState {
  id: string;
  tableId: string;
  target: QueryContextObjectTarget;
  columns: ColumnInfo[];
  ddl?: string;
  minimized?: boolean;
  loading: boolean;
  error: string;
  zIndex: number;
  cascadeIndex: number;
  requestId: number;
}

const structurePeekPanels = ref<StructurePeekPanelState[]>([]);
const exactContextIdentifiers = computed(() => foldsUnquotedIdentifiers(sqlSemanticDialectFor({ databaseType: props.databaseType })));
let structurePeekRequestSeq = 0;
let structurePeekCascadeSeq = 0;

/**
 * Peek panels are kept in activation order (back to front) and their z-index is
 * derived from that order, so any number of activations keeps a strict order and
 * the stack never leaves the band below modal dialogs.
 */
function restackStructurePeekPanels() {
  const zIndexes = structurePeekZIndexesByOrder(structurePeekPanels.value.length);
  structurePeekPanels.value.forEach((panel, index) => {
    panel.zIndex = zIndexes[index] ?? panel.zIndex;
  });
}

function bringStructurePeekToFront(panelId: string) {
  const index = structurePeekPanels.value.findIndex((item) => item.id === panelId);
  if (index < 0) return;
  const [panel] = structurePeekPanels.value.splice(index, 1);
  if (!panel) return;
  structurePeekPanels.value.push(panel);
  restackStructurePeekPanels();
}

function closeStructurePeekPanel(panelId: string) {
  structurePeekPanels.value = structurePeekPanels.value.filter((item) => item.id !== panelId);
  restackStructurePeekPanels();
}

async function loadStructurePeekColumns(panelId: string, requestId: number, target: SqlObjectNavigationTarget, database: string, schema: string) {
  if (!props.connectionId) return;
  try {
    const objectMetadataRequest = {
      connectionId: props.connectionId,
      queryTimeoutSecs: connectionStore.getConfig(props.connectionId)?.query_timeout_secs,
      database,
      schema,
      tableName: target.name,
      catalog: props.catalog,
      clientSessionId: props.clientSessionId,
      objectType: sqlObjectNavigationSourceKind(target),
    };
    const { value } = await loadObjectMetadataFacet(objectMetadataRequest, "columns", () => tableReads.getColumns(props.connectionId!, database, schema, target.name, props.catalog, props.clientSessionId));
    const current = structurePeekPanels.value.find((item) => item.id === panelId && item.requestId === requestId);
    if (!current) return;
    current.columns = value;
    current.error = "";
    current.loading = false;
  } catch (error: unknown) {
    const current = structurePeekPanels.value.find((item) => item.id === panelId && item.requestId === requestId);
    if (!current) return;
    current.error = error instanceof Error ? error.message : String(error);
    current.columns = [];
    current.loading = false;
  }
}

async function openTableStructurePeek(target: QueryContextObjectTarget, preview?: { ddl: string; catalog?: string }) {
  if (!props.connectionId) return;
  const database = target.database || props.database || "";
  const schema = target.schema ?? props.schema ?? "";
  const catalog = preview ? preview.catalog : props.catalog;
  const tableIdFor = (name: string, owner: string) => JSON.stringify([props.connectionId, catalog ?? "", database, owner, name]);
  const tableId = tableIdFor(target.name, schema);
  const id = preview ? `ddl:${tableId}` : exactContextIdentifiers.value ? tableId : structurePeekPanelId(props.connectionId, database, schema, target.name, catalog);
  const existing = structurePeekPanels.value.find((item) => item.id === id);
  if (existing) {
    bringStructurePeekToFront(existing.id);
    // A cold panel uses the SQL spelling until metadata supplies the stored casing.
    // Never transfer a comment between two differently resolved tables.
    if (target.comment?.trim()) {
      const reference = target.commentReference;
      if (existing.tableId === tableId || (reference && existing.tableId === tableIdFor(reference.name, reference.schema ?? schema))) {
        existing.tableId = tableId;
        existing.target.comment = target.comment;
      }
    }
    if (preview) {
      existing.ddl = preview.ddl;
      existing.minimized = false;
      return;
    }
    // Retry when a previous open left the panel in an error state.
    if (existing.error && !existing.loading) {
      const requestId = ++structurePeekRequestSeq;
      existing.requestId = requestId;
      existing.loading = true;
      existing.error = "";
      existing.columns = [];
      await loadStructurePeekColumns(existing.id, requestId, existing.target, database, schema);
    }
    return;
  }

  const requestId = ++structurePeekRequestSeq;
  const cascadeIndex = structurePeekCascadeSeq++;
  const panel: StructurePeekPanelState = {
    id,
    tableId,
    target: { ...target, database, schema: schema || target.schema },
    columns: [],
    ddl: preview?.ddl,
    loading: !preview,
    error: "",
    zIndex: 0,
    cascadeIndex,
    requestId,
  };
  structurePeekPanels.value = [...structurePeekPanels.value, panel];
  restackStructurePeekPanels();
  if (!preview) await loadStructurePeekColumns(id, requestId, panel.target, database, schema);
}

function syncQueryEditorInsertContext(currentView: EditorViewType | null = view.value) {
  if (!currentView) return;
  registerQueryEditorInsertContext(currentView, {
    connectionId: props.connectionId,
    database: props.database,
    schema: props.schema,
    databaseType: props.databaseType,
  });
}

// Snippet quick-add dialog state
const snippetQuickAddOpen = ref(false);
const snippetQuickAddPrefillBody = ref("");

function openSnippetQuickAddDialog() {
  // Seed the body from the selection the context menu was opened on, if any;
  // with nothing selected the dialog starts with an empty body.
  snippetQuickAddPrefillBody.value = selectedSql.value.trim() ? selectedSql.value : "";
  snippetQuickAddOpen.value = true;
}

function insertStructurePeekValue(panel: StructurePeekPanelState, value: string, kind: TableStructurePeekInsertKind) {
  if (!value) return;
  // Insert into the focused query editor, or — when the click landed on peek
  // chrome — the editor that held the caret last. Selecting peek cell text moves
  // focus to the document body, so the remembered view is the caret to insert at.
  // With no editor ever focused the insert stays a no-op.
  const targetView = focusedQueryEditorView() ?? rememberedQueryEditorView();
  if (!targetView || targetView.state.readOnly) return;

  const targetCtx = queryEditorInsertContext(targetView);
  const connectionId = targetCtx?.connectionId ?? props.connectionId;
  const databaseType = targetCtx?.databaseType ?? props.databaseType;
  const database = panel.target.database || targetCtx?.database || props.database || "";

  let insertText = value;
  if (kind === "identifier" && connectionId && database != null) {
    const payload = createColumnReferencePayload({
      connectionId,
      database,
      schema: panel.target.schema ?? targetCtx?.schema ?? props.schema,
      columnNames: [value],
      databaseType,
      columnNameSeparator: settingsStore.editorSettings.sidebarCopyTableNameSeparator,
    });
    if (payload) {
      insertText = tableReferenceInsertText(payload, databaseType, {
        columnNameSeparator: settingsStore.editorSettings.sidebarCopyTableNameSeparator,
      });
    }
  }

  // Peek inserts at the caret (or replaces a non-empty selection). Do not use
  // replaceSelectedEditorText — that helper requires a selection and no-ops on caret.
  const selection = targetView.state.selection.main;
  const from = selection.from;
  const to = selection.empty ? from : selection.to;
  targetView.dispatch({
    changes: { from, to, insert: insertText },
    selection: { anchor: from + insertText.length },
    scrollIntoView: true,
    userEvent: "input.type",
  });
  focusEditorView(targetView);
  rememberFocusedQueryEditorView(targetView);
}

const contextObjectTarget = ref<QueryContextObjectTarget | null>(null);
const contextObjectOrigin = ref<SqlImportTableOriginContext | null>(null);
const contextObjectIsRoutineCall = ref(false);

interface SelectStarExpansionTarget {
  from: number;
  to: number;
  references: SqlCompletionReferencedTable[];
  context: SqlCompletionContext;
  qualifierSql?: string;
  statementSql: string;
  allowResultColumnsFallback: boolean;
}

const selectStarExpansionTarget = ref<SelectStarExpansionTarget | null>(null);
const renameAliasTarget = ref<SqlAliasRenameSession | null>(null);

const canExecuteContextSql = computed(() => executableSql.value.trim().length > 0);

interface EditorGestureEvent extends Event {
  scale?: number;
}

const codeMirrorRuntime = createQueryEditorCodeMirrorRuntime();
const largeDocumentMode = ref(shouldUseQueryEditorLargeDocumentMode(props.modelValue));
const boundedEditorAnalysisEnabled = () => {
  const doc = view.value?.state.doc;
  return doc ? shouldAnalyzeSqlInBackground(doc.length, doc.lines) : largeDocumentMode.value || shouldAnalyzeSqlInBackground(props.modelValue.length, 1);
};
const syntaxParsingEnabled = ref(shouldParseQueryEditorSyntax(props.modelValue.length));

let previewContextRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let editorIsActive = true;

let imeCompositionActive = false;
let imeCompositionRecovered = false;
let pendingImeModelEmit = false;
const postCompositionKeyGuard = createQueryEditorPostCompositionKeyGuard();
let postCompositionKeyGuardCleanup: (() => void) | null = null;

function runStatementGutterExtension(): import("@codemirror/state").Extension {
  const showRunButtons = !props.hideExecutionControls && settingsStore.editorSettings.showStatementRunButtons;
  return shouldShowStatementGutter(showRunButtons) ? (codeMirrorRuntime.buildRunStatementGutterExtension?.() ?? []) : [];
}

let executableStatementRangeCache: ExecutableStatementRangeCache | null = null;
const codeBlockMenuStateRevision = ref(0);

const statementBoundaries = useQueryEditorStatementBoundaries({
  props,
  view,
  sqlStatementParameterOptions,
  syntaxDialect: sqlSyntaxDialect,
  runtime: codeMirrorRuntime,
  driverProfile: () => sqlDriverProfile.value,
  onAnalysisInstalled: () => {
    codeBlockMenuStateRevision.value += 1;
  },
  cache: {
    get value() {
      return executableStatementRangeCache;
    },
    set value(value) {
      executableStatementRangeCache = value;
    },
  },
});

const DBX_VIM_SAVE_EVENT = "dbx-vim-save";

function editorThemeAppearance() {
  return editorThemeAppearanceFor(isDark.value ? "dark" : "light", themePalette.value, themePalette.value === "custom" ? activeCustomUiColors.value : undefined);
}

const completionMetadata = useQueryEditorCompletionMetadata({
  props,
  view,
  connectionStore,
  sqlBehaviorDialect,
  syntaxDialect: sqlSyntaxDialect,
  parameterOptions: sqlStatementParameterOptions,
  remoteLatencyBudgetMs: COMPLETION_REMOTE_LATENCY_BUDGET_MS,
  maxCompletionTables: MAX_COMPLETION_TABLES,
  onDemandMinPrefix: PRESTO_ON_DEMAND_TABLE_COMPLETION_MIN_PREFIX,
  semanticCompletionEnabled: SEMANTIC_SQL_COMPLETION_ENABLED,
});
const {
  sqlCompletionDialectOptions,
  getEditorSqlCompletionContext,
  getEditorSemanticModel,
  ensureColumnsForTable,
  completionCacheKey,
  usesOracleSessionCompletionColumns,
  findExactSemanticDiagnosticTable,
  isMissingTableMetadataError,
  getInsertValueHintTableColumns,
  requestInsertValueHintTableColumns,
  refreshCompletionCache,
} = completionMetadata;
const hoverContent = createQueryEditorHoverContent({ isDark, t, toast, editorFontSize: liveFontSize });
const { resolveSqlHoverTooltip } = useQueryEditorHover({
  props,
  contextMenuOpen,
  settingsStore,
  connectionStore,
  metadata: completionMetadata,
  createHoverDom: hoverContent.createHoverDom,
  pinTablePreview: (target, preview) => {
    void openTableStructurePeek(target, preview);
    dismissHoverTooltip();
  },
  semanticCompletionEnabled: SEMANTIC_SQL_COMPLETION_ENABLED,
  maxCompletionTables: MAX_COMPLETION_TABLES,
});
const pointerInteractions = useQueryEditorPointer({ props, getInputHandler: () => codeMirrorRuntime.editorViewModule?.EditorView.inputHandler, clearTableNavigationHover: () => clearTableNavigationHover(), emit });
const { registerEditorScrollbarPointerGuard, registerEditorNativeSelectionDragGuard, registerEditorNativeSelectionScrollGuard, startEditorSelectionDrag, endNativeSelectionDrag } = pointerInteractions;
const tableDrop = useQueryEditorTableDrop({ props, view, editorRef, settingsStore });
const { hasDroppedTableReference, insertDroppedTableReference, queryEditorDropCaret, queryEditorDropCaretStyle, showQueryEditorDropCaretAt, hideQueryEditorDropCaret, registerTableReferenceDropListener, unregisterTableReferenceDropListener } = tableDrop;
const objectNavigation = useQueryEditorObjectNavigation({
  props,
  view,
  settingsStore,
  connectionStore,
  metadata: completionMetadata,
  runtime: codeMirrorRuntime,
  semanticCompletionEnabled: SEMANTIC_SQL_COMPLETION_ENABLED,
  maxCompletionTables: MAX_COMPLETION_TABLES,
  dismissHoverTooltip,
  startEditorSelectionDrag,
  endNativeSelectionDrag,
  emit,
});
const { clearTableNavigationHover, updateTableNavigationHover, isObjectNavigationContextMenu, onEditorMouseDown, goToObjectDefinition } = objectNavigation;

const zoomCommitScheduler = createEditorZoomCommitScheduler((fontSize) => {
  if (settingsStore.editorSettings.fontSize === fontSize) return;
  settingsStore.updateEditorSettings({ fontSize });
});
const wheelZoom = createEditorWheelZoomController();
const EDITOR_ZOOM_TOAST_MS = 1500;

const queryEditorAppearanceSettings = computed(() => {
  const settings = settingsStore.editorSettings;
  return {
    fontFamily: settings.fontFamily,
    fontSize: settings.fontSize,
    theme: settings.theme,
    customThemeColors: settings.customThemeColors,
    customThemes: settings.customThemes,
    activeCustomThemeId: settings.activeCustomThemeId,
    wordWrap: settings.wordWrap,
    showWhitespace: settings.showWhitespace,
    vimModeEnabled: settings.vimModeEnabled,
    autoCloseBrackets: settings.autoCloseBrackets,
    showLineNumbers: settings.showLineNumbers,
    shortcuts: settings.shortcuts,
    showStatementRunButtons: settings.showStatementRunButtons,
  };
});

function syncEditorFontCssVars(fontSize = liveFontSize.value, fontFamily = settingsStore.editorSettings.fontFamily) {
  if (!editorRef.value) return;
  editorRef.value.style.setProperty(EDITOR_FONT_SIZE_CSS_VAR, `${clampEditorFontSize(fontSize)}px`);
  editorRef.value.style.setProperty(EDITOR_FONT_FAMILY_CSS_VAR, fontFamily);
}

// Diagnostics render on the editor surface, so their marker colors follow the
// resolved editor appearance (which already adapts to custom backgrounds) via
// editor-scoped variables instead of the app-level warning/destructive tokens.
function syncEditorDiagnosticCssVars() {
  if (!editorRef.value) return;
  const colors = editorDiagnosticColors(editorThemeAppearance());
  editorRef.value.style.setProperty("--dbx-editor-diagnostic-error", colors.error);
  editorRef.value.style.setProperty("--dbx-editor-diagnostic-warning", colors.warning);
}

let pendingFontReconfig: { size: number; family: string } | null = null;
let fontReconfigScheduled = false;

function reconfigureFontTheme(size: number, family: string) {
  if (!codeMirrorRuntime.fontThemeComp || !codeMirrorRuntime.editorViewModule || !view.value) return;
  view.value.dispatch({
    effects: codeMirrorRuntime.fontThemeComp.reconfigure(
      editorFontTheme(codeMirrorRuntime.editorViewModule.EditorView, size, family, {
        fixedHeight: true,
        scrollable: true,
      }),
    ),
  });
}

function scheduleFontThemeReconfig(size: number, family: string) {
  pendingFontReconfig = { size, family };
  if (fontReconfigScheduled) return;
  fontReconfigScheduled = true;
  requestAnimationFrame(() => {
    fontReconfigScheduled = false;
    const p = pendingFontReconfig;
    if (p) {
      pendingFontReconfig = null;
      reconfigureFontTheme(p.size, p.family);
    }
  });
}

function applyLiveFontSize(size: number) {
  const next = clampEditorFontSize(size);
  if (liveFontSize.value === next) return;
  liveFontSize.value = next;
  syncEditorFontCssVars(next);
  // Throttle compartment reconfiguration to at most once per animation
  // frame so that CSS variable changes remain smooth on every wheel tick,
  // while the CodeMirror measure → syncGutters path keeps gutters aligned.
  scheduleFontThemeReconfig(next, settingsStore.editorSettings.fontFamily);
  toast(`${Math.round((next / DEFAULT_EDITOR_SETTINGS.fontSize) * 100)}%`, EDITOR_ZOOM_TOAST_MS);
}

function scheduleFontSizeCommit(size: number) {
  zoomCommitScheduler.schedule(size);
}

function onEditorGestureStart(event: EditorGestureEvent) {
  event.preventDefault();
  isGestureZooming.value = true;
  gestureStartFontSize.value = liveFontSize.value;
}

function onEditorGestureChange(event: EditorGestureEvent) {
  if (typeof event.scale !== "number") return;
  event.preventDefault();
  applyLiveFontSize(fontSizeFromGestureScale(gestureStartFontSize.value, event.scale));
}

function onEditorGestureEnd(event: Event) {
  event.preventDefault();
  isGestureZooming.value = false;
  wheelZoom.holdScrollGesture(event.timeStamp);
  zoomCommitScheduler.flush(liveFontSize.value);
}

function emitExecutionRequest(source: SqlExecutionOverride, openInNewResultTab = false, noClientTimeout = false) {
  if (typeof source === "string" || source.editorViewportRequestId === undefined) {
    executionViewportOwnership.cancelPendingRequest();
  }
  if (noClientTimeout && isSqlExecutionSnapshot(source)) {
    emit("execute", { ...source, noClientTimeout: true });
  } else if (openInNewResultTab) {
    emit("executeInNewResultTab", source);
  } else {
    emit("execute", source);
  }
}

function sqlSingleQuoteKeyActionAt(state: EditorViewType["state"], position: number) {
  return resolveSqlSingleQuoteKeyAction({
    previousChar: position > 0 ? state.doc.sliceString(position - 1, position) : "",
    nextChar: position < state.doc.length ? state.doc.sliceString(position, position + 1) : "",
    autoCloseBrackets: settingsStore.editorSettings.autoCloseBrackets,
  });
}

function handleSqlSingleQuote(view: EditorViewType): boolean {
  const { state } = view;
  const EditorSelection = codeMirrorRuntime.codeMirrorEditorSelection;
  if (state.readOnly || !EditorSelection) return false;
  if (state.selection.ranges.some((range) => !range.empty)) return false;
  if (state.selection.ranges.some((range) => sqlSingleQuoteKeyActionAt(state, range.from) === "pass")) return false;
  const transaction = state.changeByRange((range) => {
    const nextRange = EditorSelection.cursor(range.from + 1);
    if (sqlSingleQuoteKeyActionAt(state, range.from) !== "insertEscapedQuote") return { range: nextRange };
    return {
      changes: { from: range.from, insert: "'" },
      range: nextRange,
    };
  });
  view.dispatch(transaction, { userEvent: "input.type" });
  return true;
}

function setPreviewRange(range: { from: number; to: number } | null) {
  if (!view.value || !codeMirrorRuntime.setPreviewRangeEffect) return;
  view.value.dispatch({
    effects: codeMirrorRuntime.setPreviewRangeEffect.of(range),
  });
}

function setResultSourceRange(range: { from: number; to: number } | null) {
  if (!view.value || !codeMirrorRuntime.setResultSourceRangeEffect) return;
  view.value.dispatch({
    effects: codeMirrorRuntime.setResultSourceRangeEffect.of(range),
  });
}

function previewStatementRange(range: { from: number; to: number } | null) {
  const currentView = view.value;
  if (!range || !currentView || !codeMirrorRuntime.editorViewModule || !codeMirrorRuntime.setResultSourceRangeEffect) {
    setResultSourceRange(null);
    return;
  }

  const from = Math.max(0, Math.min(range.from, currentView.state.doc.length));
  const to = Math.max(from, Math.min(range.to, currentView.state.doc.length));
  if (from === to) {
    setResultSourceRange(null);
    return;
  }

  currentView.dispatch({
    selection: { anchor: from },
    effects: [codeMirrorRuntime.setResultSourceRangeEffect.of({ from, to }), codeMirrorRuntime.editorViewModule.EditorView.scrollIntoView(from, { y: "center" })],
  });
}

function focusStatementRange(range: { from: number; to: number } | null) {
  const currentView = view.value;
  if (!range || !currentView || !codeMirrorRuntime.editorViewModule || !codeMirrorRuntime.setResultSourceRangeEffect) {
    setResultSourceRange(null);
    return;
  }
  const from = Math.max(0, Math.min(range.from, currentView.state.doc.length));
  const to = Math.max(from, Math.min(range.to, currentView.state.doc.length));
  if (from === to) return;
  currentView.dispatch({
    selection: { anchor: from, head: to },
    effects: [codeMirrorRuntime.setResultSourceRangeEffect.of({ from, to }), codeMirrorRuntime.editorViewModule.EditorView.scrollIntoView(from, { y: "center" })],
  });
  currentView.focus();
}

function focusErrorPosition(offset: number) {
  const currentView = view.value;
  if (!currentView || !codeMirrorRuntime.editorViewModule) return;
  const errorPos = Math.max(0, Math.min(offset, currentView.state.doc.length));
  currentView.dispatch({
    selection: { anchor: errorPos },
    effects: [codeMirrorRuntime.editorViewModule.EditorView.scrollIntoView(errorPos, { y: "center" })],
  });
  currentView.focus();
}

function focusPackageMember(offset: number) {
  documentState.cancelEditorViewportRestore();
  focusErrorPosition(offset);
}

function insertLineBelow(currentView: EditorViewType): boolean {
  if (props.readOnly) return false;
  const line = currentView.state.doc.lineAt(currentView.state.selection.main.head);
  const indentation = line.text.match(/^\s*/)?.[0] ?? "";
  const insertion = `\n${indentation}`;
  const cursor = line.to + insertion.length;
  currentView.dispatch({
    changes: { from: line.to, to: line.to, insert: insertion },
    selection: { anchor: cursor },
    userEvent: "input.insertLineBelow",
  });
  return true;
}

function currentEditorDocText(currentView: EditorViewType): string {
  return sqlDocumentText(currentView.state.doc);
}

function syncEditorSelectionState(currentView: EditorViewType) {
  selectedSql.value = selectedSqlFromView(currentView);
  const sql = currentEditorDocText(currentView);
  selectedCharacters.value = selectedCharacterCount(sql, currentView.state.selection);
  executableSql.value = resolveExecutableSql(sql, selectedSql.value);
}

function syncContextMenuState(currentView: EditorViewType, starPosition?: number, previewPosition?: number) {
  syncEditorSelectionState(currentView);
  previewContextSql.value = resolvePreviewDmlCandidate(previewPosition);
  selectStarExpansionTarget.value = selectStarExpansionTargetForView(currentView, starPosition);
  renameAliasTarget.value = renameAliasSessionForView(currentView, starPosition);
}

function renameAliasSessionForView(currentView: EditorViewType, position?: number): SqlAliasRenameSession | null {
  if (props.readOnly || queryEditorSelectionLanguage() !== "sql") return null;
  const dialectOptions = sqlCompletionDialectOptions();
  return resolveSqlAliasRenameSession(currentView.state, position, {
    databaseType: dialectOptions.databaseType,
    dialect: dialectOptions.dialect,
    parameterOptions: dialectOptions.parameterOptions,
  });
}

function clearScheduledPreviewContextRefresh() {
  if (previewContextRefreshTimer === null) return;
  clearTimeout(previewContextRefreshTimer);
  previewContextRefreshTimer = null;
}

function schedulePreviewContextRefresh(currentView: EditorViewType) {
  clearScheduledPreviewContextRefresh();
  const expectedDoc = currentView.state.doc;
  const expectedSelection = currentView.state.selection.main;
  previewContextRefreshTimer = setTimeout(async () => {
    previewContextRefreshTimer = null;
    const currentSelection = currentView.state.selection.main;
    if (view.value !== currentView || currentView.state.doc !== expectedDoc || currentSelection.from !== expectedSelection.from || currentSelection.to !== expectedSelection.to || !editorIsActive) return;
    if (boundedEditorAnalysisEnabled()) {
      const result = await statementBoundaries.ensureStatementCache(currentView.state);
      if (!result || !editorIsActive || view.value !== currentView || currentView.state.doc !== expectedDoc || currentView.state.selection.main !== currentSelection) return;
    }
    previewContextSql.value = resolvePreviewDmlCandidate();
    emit("previewChangesAvailable", !!previewContextSql.value);
  }, 120);
}

function selectStarExpansionTargetForView(currentView: EditorViewType, position?: number): SelectStarExpansionTarget | null {
  if (!props.connectionId || props.database == null || props.readOnly || !SEMANTIC_SQL_COMPLETION_ENABLED) return null;

  const sql = currentEditorDocText(currentView);
  const selection = currentView.state.selection.main;
  let cursor: number;
  if (position != null) {
    if (sql[position] === "*") {
      cursor = position + 1;
    } else if (sql[position - 1] === "*") {
      cursor = position;
    } else {
      return null;
    }
  } else if (!selection.empty) {
    if (currentView.state.sliceDoc(selection.from, selection.to) !== "*") return null;
    cursor = selection.to;
  } else if (sql[selection.head] === "*") {
    cursor = selection.head + 1;
  } else if (sql[selection.head - 1] === "*") {
    cursor = selection.head;
  } else {
    return null;
  }

  const model = buildSqlSemanticModel(sql, cursor, sqlCompletionDialectOptions());
  const intent = model.cursorIntent;
  if (intent.kind !== "star" || intent.confidence !== "high" || intent.replacementRange.end - intent.replacementRange.start !== 1 || sql.slice(intent.replacementRange.start, intent.replacementRange.end) !== "*") return null;
  if (position == null && !selection.empty && (selection.from !== intent.replacementRange.start || selection.to !== intent.replacementRange.end)) return null;

  const starToken = model.tokens.find((token) => token.span.start === intent.replacementRange.start && token.span.end === intent.replacementRange.end && token.text === "*");
  if (!starToken) return null;
  let isSelectProjection = false;
  for (let index = model.tokens.length - 1; index >= 0; index -= 1) {
    const token = model.tokens[index];
    if (!token || token.span.end > starToken.span.start || token.depth !== starToken.depth || token.kind !== "word") continue;
    if (token.normalized === "from") return null;
    if (token.normalized === "select") {
      isSelectProjection = true;
      break;
    }
  }
  if (!isSelectProjection) return null;

  const sources = sqlSemanticSelectStarTableSources(model);
  if (sources.length === 0) return null;

  const references = sources.map((source): SqlCompletionReferencedTable => {
    const identifierParts = source.qualifiedName?.parts ?? [];
    return {
      // Use the semantic metadata target instead of reparsing the table token at
      // its source span. The latter can resolve the alias token in aliased
      // sources, causing column metadata requests for `tv` instead of
      // `tVillage`.
      name: source.metadataTarget?.table ?? source.name,
      nameQuoted: !!identifierParts[identifierParts.length - 1]?.quote,
      database: source.metadataTarget?.database,
      schema: source.metadataTarget?.schema ?? source.qualifierParts[source.qualifierParts.length - 1],
      schemaQuoted: source.qualifierParts.length > 0 ? !!identifierParts[identifierParts.length - 2]?.quote : undefined,
      alias: source.alias,
      aliasSql: source.aliasSpan ? sql.slice(source.aliasSpan.start, source.aliasSpan.end) : source.alias,
    };
  });
  const legacyContext = getEditorSqlCompletionContext(sql, cursor);
  const context = sqlCompletionContextFromSemantic(model, legacyContext);
  if (context.statementKind !== "select" || !context.onStar) return null;

  return {
    from: intent.replacementRange.start,
    to: intent.replacementRange.end,
    references,
    context: { ...context, referencedTables: references },
    qualifierSql: sqlSemanticSelectStarQualifierSql(model),
    statementSql: model.statement.text,
    allowResultColumnsFallback: references.length === 1 && model.rowSources.length === 1 && sqlSemanticSelectStarIsOnlyProjection(model),
  };
}

function resolveContextColumnDdlTarget(currentView: EditorViewType, sql: string, position: number): SqlObjectNavigationTarget | null {
  if (!props.connectionId || props.database == null || queryEditorSelectionLanguage() !== "sql" || contextObjectIsRoutineCall.value) return null;
  const model = getEditorSemanticModel(sql, position, currentView.state);
  return model ? queryColumnDdlTarget({ connectionId: props.connectionId, database: props.database, schema: props.schema, databaseType: props.databaseType }, model) : null;
}

function syncContextMenuStateAtEvent(currentView: EditorViewType, event: MouseEvent) {
  const pos = currentView.posAtCoords({ x: event.clientX, y: event.clientY });
  contextMenuPosition.value = pos ?? currentView.state.selection.main.head;
  clearScheduledPreviewContextRefresh();
  // 预览按“右键点击处”解析当前语句（执行按光标处），右键处与光标一致时才直觉一致。
  syncContextMenuState(currentView, pos ?? undefined, pos ?? undefined);
  contextObjectOrigin.value = null;
  contextObjectIsRoutineCall.value = false;
  if (pos == null) {
    contextObjectTarget.value = null;
    return;
  }

  const sql = currentEditorDocText(currentView);
  if (!props.connectionId || props.database == null) {
    const candidate = queryTableCandidateAtSqlPosition({
      connectionId: "",
      database: props.database ?? "",
      schema: props.schema,
      databaseType: props.databaseType,
      sql,
      position: pos,
    });
    contextObjectTarget.value = candidate
      ? {
          name: candidate.tableName,
          database: candidate.database,
          schema: candidate.schema,
        }
      : null;
    return;
  }

  const parsedCandidate = queryTableCandidateAtSqlPosition({
    connectionId: props.connectionId,
    database: props.database,
    schema: props.schema,
    databaseType: props.databaseType,
    sql,
    position: pos,
  });
  if (!parsedCandidate) {
    contextObjectTarget.value = null;
    return;
  }

  // Bound the slice so right-clicking in large SQL documents stays O(1) while still distinguishing routine calls from `INSERT INTO t(...)`.
  const routineWindowFrom = Math.max(0, pos - 512);
  const routineWindowTo = Math.min(sql.length, pos + 512);
  contextObjectIsRoutineCall.value = isSqlRoutineCallNavigationCandidate(sql.slice(routineWindowFrom, routineWindowTo), pos - routineWindowFrom, resolveSqlDialectId(sqlCompletionDialectOptions()));

  const rawParts = extractQualifiedIdentifierPartsAt(sql, pos);
  const nameQuoted = rawParts[rawParts.length - 1]?.quoted === true;
  const schemaQuoted = rawParts.length >= 3 || (rawParts.length === 2 && (!props.databaseType || isSchemaAware(props.databaseType) || isSingleDatabase(props.databaseType))) ? rawParts[rawParts.length - 2]?.quoted === true : false;

  // Right-click must stay instant: resolve from completion/tree caches and keep the legacy table fallback when metadata is unavailable.
  // Connection-root-schema engines (Oracle) key those caches by schema while the tab carries the
  // service name as its database, so align the candidate first or views resolve as tables (#15752).
  const databaseCandidate = exactContextIdentifiers.value || parsedCandidate.catalogFromQualifier ? parsedCandidate : resolveQueryContextCandidateDatabase(parsedCandidate, connectionStore.lookupLocalCompletionDatabases(parsedCandidate.connectionId, parsedCandidate.database, MAX_COMPLETION_TABLES));
  const candidate = normalizeLocateCandidate(databaseCandidate, connectionStore.treeNodes, connectionStore.getConfig(props.connectionId));
  const tables = connectionStore.lookupLocalCompletionTables(candidate.connectionId, candidate.database, candidate.tableName, MAX_COMPLETION_TABLES, candidate.schema, candidate.catalogFromQualifier ? candidate.catalog : props.catalog);
  const preferredSchema = props.schema ?? connectionStore.getConfig(props.connectionId)?.default_schema;
  const resolved = resolveQueryContextObjectTarget(candidate, tables, preferredSchema, exactContextIdentifiers.value);
  contextObjectTarget.value = {
    ...resolved,
    ...(nameQuoted ? { nameQuoted: true } : {}),
    ...(schemaQuoted ? { schemaQuoted: true } : {}),
  };
  contextObjectOrigin.value = {
    tabId: props.tabId,
    connectionId: props.connectionId,
    database: props.database,
    schema: props.schema,
    catalog: props.catalog,
  };
}

function focusEditor() {
  view.value?.focus();
  rememberFocusedQueryEditorView(view.value);
  return !!view.value;
}

function executeFromContextMenu() {
  if (!canExecuteContextSql.value) return;
  requestExecute();
  focusEditor();
}

function executeAllFromContextMenu() {
  if (!canExecuteContextSql.value) return;
  requestExecuteAll();
  focusEditor();
}

function executeAllWithoutClientTimeout() {
  if (!canExecuteContextSql.value) return;
  requestExecuteAll({ noClientTimeout: true });
  focusEditor();
}

function executeScriptFromContextPosition() {
  const currentView = view.value;
  if (!currentView || props.isExecuting) return;
  const doc = currentView.state.doc;
  const position = contextMenuPosition.value ?? currentView.state.selection.main.head;
  const cache = executableStatementRangeCacheForDoc(executableStatementRangeCache, doc, statementDatabaseType(), sqlStatementParameterOptions(), undefined, currentView.state.facet(sqlRegionDialect));
  executableStatementRangeCache = cache;
  const currentStatement = executableStatementRangeAtCursor(cache, position);
  const start = currentStatement ? cache.ranges.indexOf(currentStatement) : cache.ranges.findIndex((range) => range.to >= position);
  if (start < 0) {
    toast(t("editor.noExecutableStatementAtCursor"), 3000);
    return;
  }
  const range = executableScriptFromStatement(cache, start, position);
  if (!range) {
    toast(t("editor.executeScriptBoundaryMismatch"), 5000);
    return;
  }
  emitExecutionRequest(sqlExecutionSnapshotForRange(currentView, range));
  focusEditor();
}

function executeInNewResultTabFromContextMenu() {
  if (!canExecuteContextSql.value) return;
  requestExecuteInNewResultTab();
  focusEditor();
}

function explainFromContextMenu() {
  if (!canExecuteContextSql.value) return;
  emit("explain");
  focusEditor();
}

// 右键导出与「执行」「预览变更」保持同一语句范围：选区优先，否则只导出右键处的单条语句。
// 把整篇多语句文档交给导出后端会被判定为不可流式导出（#1894）。
async function contextMenuExportSql(): Promise<string> {
  const currentView = view.value;
  const position = contextMenuPosition.value ?? currentView?.state.selection.main.head ?? null;
  return resolveContextMenuExportSql({
    selectedSql: selectedSql.value,
    position,
    documentSql: currentView ? currentEditorDocText(currentView) : executableSql.value,
    databaseType: props.databaseType,
    findStatementAtPosition: (sql, cursorPos, databaseType) => api.findStatementAtCursor(sql, cursorPos, databaseType),
    statementAtPosition: (cursorPos) => (currentView ? (executableStatementRangeAtPosition(currentView, cursorPos)?.sql ?? null) : null),
  });
}

async function exportQueryFromContextMenu(format: "csv" | "xlsx" | "txt") {
  const sql = await contextMenuExportSql();
  if (!sql.trim()) return;
  // A selection holding several statements exports each one to its own file.
  const statements = splitContextMenuExportStatements(selectedSql.value, statementDatabaseType(), sqlStatementParameterOptions());
  emit("exportQuery", { sql, format, columnComments: undefined, statements: statements.length ? statements : undefined });
}

// 与「执行」使用同一套候选解析：选区优先，否则取 position（右键点击处）/ 光标处的单条语句。
// 注意：不跟随 executeAllOnBlankLine 回退到“整篇文档”（那会包含多条语句）。
function resolvePreviewDmlCandidate(position?: number): string {
  const currentView = view.value;
  if (!currentView) return "";
  const selection = currentView.state.selection.main;
  if (!selection.empty) {
    const text = currentView.state.sliceDoc(selection.from, selection.to);
    return looksLikeDmlStatement(text) ? text : "";
  }
  const cursorPos = position ?? selection.head;
  const cursorRange = executableStatementRangeAtPosition(currentView, cursorPos);
  return cursorRange && looksLikeDmlStatement(cursorRange.sql) ? cursorRange.sql : "";
}

function emitModelValue(currentView: EditorViewType): string {
  const docText = currentEditorDocText(currentView);
  // CodeMirror keeps every line separator as "\n" inside the document, so a tab
  // whose text uses CRLF (SQL Server module sources, for example) would lose
  // those endings on the first edit and store a rewritten definition (#16230).
  // Give the model back the tab's separator style; the document itself stays LF.
  const sql = props.modelValue.includes("\r\n") ? docText.replace(/\n/g, "\r\n") : docText;
  emit("update:modelValue", sql);
  documentState.recordBookmarks(currentView);
  documentState.recordFolds(currentView);
  return sql;
}

// 「预览变更」：把当前 DML 语句改写为只读 SELECT，作为新结果标签执行（干跑，不写库）。
async function requestPreviewChanges(stackSql?: string) {
  let sql = (stackSql ?? "").trim();
  // 永远只预览“单条语句”：禁用整篇文档回退（那会包含多条语句）。
  if (!sql) sql = resolvePreviewDmlCandidate();
  if (!sql) {
    toast(t("editor.previewChangesNoStatement"), 3000);
    return false;
  }
  try {
    const identifierQuote = props.connectionId ? connectionStore.connectionIdentifierQuote?.(props.connectionId) : undefined;
    // 第一次：生成基础预览 SELECT，并拿到目标表引用。
    let preview = await api.buildDmlChangePreviewSql({ sql, databaseType: props.databaseType, identifierQuote });
    // 单表 UPDATE：拉取目标表列元数据，让「新值」列紧跟其原值列（交错展开）。
    if (preview.tables.length === 1 && props.connectionId && props.database) {
      const tableRef = preview.tables[0];
      if (tableRef.table) {
        const columns = await api
          .getColumns(props.connectionId, props.database, tableRef.schema ?? "", tableRef.table, tableRef.catalog)
          .then((infos) => infos.map((column) => column.name))
          .catch(() => undefined);
        if (columns?.length) {
          preview = await api.buildDmlChangePreviewSql({ sql, databaseType: props.databaseType, identifierQuote, columns });
        }
      }
    }
    // 前置注释标注干跑预览（引擎会忽略注释），并在新结果标签中展示受影响行 + 新值列。
    emit("executeInNewResultTab", `/* ${t("editor.previewChangesComment", { operation: preview.operation })} */\n${preview.sql}`);
    return true;
  } catch (error: any) {
    // http 层抛 BackendErrorException（Error），tauri 层拒绝时是 String。
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : t("editor.previewChangesFailed");
    toast(message, 4000);
    return false;
  }
}

function revealShortPastedDocument(editor: EditorViewType) {
  documentState.cancelEditorViewportRestore();
  const { doc, selection } = editor.state;
  editor.requestMeasure({
    key: revealShortPastedDocument,
    read: (current) => {
      if (view.value !== current || current.state.doc !== doc || !current.state.selection.eq(selection)) return false;
      // scrollPastEnd leaves enough bottom padding to hide the first rows even when all the SQL fits.
      const documentHeight = current.contentHeight - current.documentPadding.bottom;
      return documentHeight <= current.scrollDOM.clientHeight * current.scaleY;
    },
    write: (fits, current) => {
      if (fits) current.scrollDOM.scrollTop = 0;
    },
  });
}

// See queryEditorPasteCaretResync.ts for why this nudge is needed (WebKit-only caret bug).
function resyncCaretAfterPaste(view: EditorViewType) {
  const EditorSelection = codeMirrorRuntime.codeMirrorEditorSelection;
  if (!EditorSelection) return;
  const selection = view.state.selection;
  const pos = selection.main.head;
  const nudged = computePasteCaretResyncTarget(selection, view.state.doc.length);
  if (nudged === null) return;
  requestAnimationFrame(() => {
    if (!view.dom.isConnected || view.state.selection.ranges.length !== 1 || view.state.selection.main.head !== pos || !view.state.selection.main.empty) return;
    view.dispatch({ selection: EditorSelection.cursor(nudged) });
    view.dispatch({ selection: EditorSelection.cursor(pos) });
  });
}

/**
 * 粘贴时尝试把「源码里的字符串拼接 SQL」（Java/JS/Python 等）还原为普通 SQL。
 * 命中后自行插入并阻止默认粘贴；未命中返回 false，交给原有粘贴流程处理。
 */
function tryRestoreSqlFromSourcePaste(event: ClipboardEvent, currentView: EditorViewType): boolean {
  if (props.readOnly || !settingsStore.editorSettings.restoreSqlFromSourcePasteEnabled) return false;
  if (currentView.state.selection.ranges.length !== 1) return false;
  const eventText = event.clipboardData?.getData("text/plain") ?? "";
  if (!eventText) return false;
  // Tauri 下超长文本会被 WebView 截断、之后异步补写后半段，这里不参与还原以免破坏片段边界
  if (shouldRecoverLargeTauriPaste(eventText, isTauriRuntime())) return false;

  const restored = restoreSqlFromSourcePaste(eventText);
  if (!restored.changed) return false;

  event.preventDefault();
  const selection = currentView.state.selection.main;
  const insertedText = normalizeQueryEditorPasteText(restored.sql);
  currentView.dispatch({
    changes: { from: selection.from, to: selection.to, insert: insertedText },
    selection: { anchor: selection.from + insertedText.length },
    scrollIntoView: true,
    userEvent: "input.paste",
  });
  toast(t("editor.sqlSourcePasteRestored"), 2000);
  return true;
}

function recoverLargeTauriPaste(event: ClipboardEvent, currentView: EditorViewType): boolean {
  const eventText = event.clipboardData?.getData("text/plain") ?? "";
  if (props.readOnly || currentView.state.selection.ranges.length !== 1 || !shouldRecoverLargeTauriPaste(eventText, isTauriRuntime())) return false;

  event.preventDefault();
  const selection = currentView.state.selection.main;
  const insertedText = normalizeQueryEditorPasteText(eventText);
  const insertedFrom = selection.from;
  const insertedTo = insertedFrom + insertedText.length;
  const replacedDocument = insertedFrom === 0 && selection.to === currentView.state.doc.length;
  const pasteStartedAt = Date.now();
  currentView.dispatch({
    changes: { from: selection.from, to: selection.to, insert: insertedText },
    selection: { anchor: insertedTo },
    scrollIntoView: true,
    // CodeMirror only joins input.type history events; keep one timestamp so delayed recovery is one undo step.
    annotations: Transaction.time.of(pasteStartedAt),
    userEvent: LARGE_PASTE_HISTORY_USER_EVENT,
  });
  const { doc: pastedDoc, selection: pastedSelection } = currentView.state;
  if (replacedDocument) revealShortPastedDocument(currentView);

  void readTextFromClipboard()
    .then((nativeText) => {
      const suffix = recoverableNativePasteSuffix(eventText, nativeText);
      if (!suffix || props.readOnly || view.value !== currentView) return;
      if (currentView.state.doc.sliceString(insertedFrom, insertedTo) !== insertedText) return;
      const currentSelection = currentView.state.selection.main;
      const selectionRemainedAtPasteEnd = currentSelection.empty && currentSelection.head === insertedTo;
      // A fast suffix invalidates the pending measurement of the prefix. Respect intervening edits and cursor movement.
      const remeasure = replacedDocument && currentView.state.doc === pastedDoc && currentView.state.selection.eq(pastedSelection);
      currentView.dispatch({
        changes: { from: insertedTo, insert: suffix },
        ...(selectionRemainedAtPasteEnd ? { selection: { anchor: insertedTo + suffix.length } } : {}),
        scrollIntoView: selectionRemainedAtPasteEnd,
        annotations: Transaction.time.of(pasteStartedAt),
        userEvent: LARGE_PASTE_HISTORY_USER_EVENT,
      });
      if (remeasure) revealShortPastedDocument(currentView);
    })
    .catch(() => {});
  return true;
}

function openFindReplaceFromContextMenu() {
  openSearch();
}

function canImportTableDataForContextMenu(): boolean {
  if (props.readOnly || props.hideExecutionControls || contextObjectIsRoutineCall.value || !props.connectionId || (!props.database && !contextObjectTarget.value?.database)) return false;
  const connection = connectionStore.getConfig(props.connectionId);
  const databaseType = effectiveDatabaseTypeForConnection(connection) ?? props.databaseType;
  return supportsTableImport(databaseType) && !connectionIsEffectivelyReadOnly(connection);
}

function emitContextObjectAction(action: QueryContextObjectAction) {
  if (!contextObjectTarget.value) return;
  const route = queryContextObjectRoute(action, contextObjectTarget.value);
  switch (route.event) {
    case "viewTableData":
      emit("viewTableData", route.payload[0]);
      break;
    case "peekTableStructure":
      void openTableStructurePeek(route.payload[0]);
      focusEditor();
      return;
    case "editTableStructure":
      emit("editTableStructure", route.payload[0]);
      break;
    case "importTableData": {
      const target = route.payload[0];
      if (contextObjectIsRoutineCall.value || (target.type != null && target.type !== "table")) return;
      const origin =
        contextObjectOrigin.value ??
        (props.connectionId && props.database != null
          ? {
              tabId: props.tabId,
              connectionId: props.connectionId,
              database: props.database,
              schema: props.schema,
              catalog: props.catalog,
            }
          : undefined);
      if (!origin) return;
      emit("importTableData", target, origin);
      return;
    }
    case "openObjectSource":
      emit("openObjectSource", route.payload[0], route.payload[1]);
      break;
    case "viewTableDdl": {
      const currentView = view.value;
      const position = contextMenuPosition.value;
      const column = currentView && position !== null ? resolveContextColumnDdlTarget(currentView, currentEditorDocText(currentView), position) : null;
      emit("viewTableDdl", column ?? route.payload[0]);
      break;
    }
  }
  focusEditor();
}

function ensureExecutableStatementRangeCache(currentView: EditorViewType): ExecutableStatementRangeCache {
  executableStatementRangeCache = executableStatementRangeCacheForDoc(executableStatementRangeCache, currentView.state.doc, statementDatabaseType(), sqlStatementParameterOptions(), undefined, currentView.state.facet(sqlRegionDialect));
  return executableStatementRangeCache;
}

function executableStatementRangeStartingAt(currentView: EditorViewType, lineFrom: number) {
  return executableStatementRangeStartingAtLine(ensureExecutableStatementRangeCache(currentView), lineFrom);
}

function executableCodeBlockRangeStartingAt(currentView: EditorViewType, lineFrom: number) {
  return executableCodeBlockRangeStartingAtLine(ensureExecutableStatementRangeCache(currentView), lineFrom);
}

function executableStatementRangeAtPosition(currentView: EditorViewType, position: number): SqlTextRange | null {
  return executableStatementRangeAtCursor(ensureExecutableStatementRangeCache(currentView), position);
}

function currentExecutableStatementRange(currentView: EditorViewType): SqlTextRange | null {
  if (!supportsExecutionTargetPicker(props.databaseType) && props.databaseType !== "mongodb") return null;
  if (boundedEditorAnalysisEnabled() && executableStatementRangeCache?.doc !== currentView.state.doc) return null;
  return executableStatementRangeAtPosition(currentView, currentView.state.selection.main.head);
}

function executeSqlStatementFromGutter(currentView: EditorViewType, line: { from: number; to: number }, event: Event): boolean {
  if (!(event instanceof MouseEvent) || event.button !== 0) return false;
  const codeBlockExecution = executableCodeBlockRangeStartingAt(currentView, line.from);
  if (codeBlockExecution) {
    event.preventDefault();
    event.stopPropagation();
    if (props.isExecuting) return true;
    const editorViewportRequestId = executionViewportOwnership.beginRequest();
    if (settingsStore.editorSettings.locateCursorOnGutterExecute) {
      currentView.dispatch({
        selection: { anchor: codeBlockExecution.cursorFrom, head: codeBlockExecution.cursorFrom },
        scrollIntoView: false,
        userEvent: "select.pointer",
      });
      currentView.focus();
    }
    const executionSnapshot = sqlExecutionSnapshotForRange(currentView, codeBlockExecution.range);
    emitExecutionRequest({ ...executionSnapshot, editorViewportRequestId });
    return true;
  }
  const statementRange = executableStatementRangeStartingAt(currentView, line.from);
  if (!statementRange) return false;
  event.preventDefault();
  event.stopPropagation();
  // Gutter play is always scoped to the statement/command for that line, even
  // when the main editor execute action would run the full document. An explicit
  // selection overlapping that statement is more specific, so preserve it; a
  // selection elsewhere in the document must not hijack the click.
  const editorViewportRequestId = executionViewportOwnership.beginRequest();
  const { selectionOverlapsStatement } = locateCursorForGutterExecution(currentView, statementRange, settingsStore.editorSettings.locateCursorOnGutterExecute);
  const executionSnapshot = selectionOverlapsStatement ? sqlExecutionSnapshotFromView(currentView, false) : sqlExecutionSnapshotForRange(currentView, statementRange);
  emitExecutionRequest({ ...executionSnapshot, editorViewportRequestId });
  return true;
}

function defineCodeBlockFromContextMenu() {
  const currentView = view.value;
  if (!currentView || props.readOnly || !supportsSqlCodeBlocks(statementDatabaseType())) return;
  const selection = currentView.state.selection.main;
  const position = contextMenuPosition.value ?? selection.head;
  const targetRange = !selection.empty ? { from: selection.from, to: selection.to } : executableStatementRangeAtPosition(currentView, position);
  if (!targetRange) return;
  const cache = ensureExecutableStatementRangeCache(currentView);
  const name = nextDefaultCodeBlockName(cache.codeBlocks, t("editor.codeBlock.defaultName"));
  const edit = validatedWrapCodeBlockEdit(currentView.state, targetRange, {
    databaseType: statementDatabaseType(),
    name,
  });
  if (!edit) {
    toast(t("editor.codeBlock.invalidSelection"), 3000);
    return;
  }
  currentView.dispatch({
    changes: edit.changes,
    selection: edit.selection,
    scrollIntoView: true,
    userEvent: "input",
  });
  statementBoundaries.refreshNow(currentView);
  focusEditor();
}

function executeCodeBlockFromContextMenu(headerFrom: number) {
  const currentView = view.value;
  if (!currentView || props.isExecuting) return;
  const cache = ensureExecutableStatementRangeCache(currentView);
  const block = cache.codeBlockByHeaderFrom.get(headerFrom) ?? findEnclosingCodeBlock(cache.codeBlocks, contextMenuPosition.value ?? currentView.state.selection.main.head);
  if (!block) return;
  const execution = executableCodeBlockRange(cache.doc, block, cache.ranges, cache.mysqlDelimiterCommands, cache.databaseType);
  if (!execution) {
    toast(t("editor.noExecutableStatementAtCursor"), 3000);
    return;
  }
  emitExecutionRequest(sqlExecutionSnapshotForRange(currentView, execution.range));
  focusEditor();
}

function removeCodeBlockFromContextMenu(headerFrom: number) {
  const currentView = view.value;
  if (!currentView || props.readOnly) return;
  const cache = ensureExecutableStatementRangeCache(currentView);
  const block = cache.codeBlockByHeaderFrom.get(headerFrom) ?? findEnclosingCodeBlock(cache.codeBlocks, contextMenuPosition.value ?? currentView.state.selection.main.head);
  if (!block) return;
  const edit = buildUnwrapCodeBlockEdit(currentView.state.doc, block);
  currentView.dispatch({
    changes: edit.changes,
    selection: edit.selection,
    scrollIntoView: true,
    userEvent: "delete",
  });
  statementBoundaries.refreshNow(currentView);
  focusEditor();
}

function resolveContextMenuCodeBlockState(currentView: EditorViewType | null) {
  if (!currentView) return { canDefineCodeBlock: false, activeCodeBlock: null };
  // Worker results are stored outside Vue's reactive state. Keep an explicit
  // dependency so an already-open context menu refreshes after analysis lands.
  void codeBlockMenuStateRevision.value;
  const selection = currentView.state.selection.main;
  const position = contextMenuPosition.value ?? selection.head;
  const hasFreshCache = !boundedEditorAnalysisEnabled() || executableStatementRangeCache?.doc === currentView.state.doc;
  const cache = hasFreshCache ? ensureExecutableStatementRangeCache(currentView) : null;
  const canDefineCodeBlock = !props.readOnly && supportsSqlCodeBlocks(statementDatabaseType()) && (!selection.empty || !!(cache ? executableStatementRangeAtCursor(cache, position) : null));
  const blocks = cache ? cache.codeBlocks : supportsSqlCodeBlocks(statementDatabaseType()) ? parseSqlCodeBlocksInDoc(currentView.state.doc, currentView.state.facet(sqlRegionDialect)) : [];
  const enclosing = findEnclosingCodeBlock(blocks, position);
  if (!enclosing) return { canDefineCodeBlock, activeCodeBlock: null };
  const executable = cache ? cache.executableCodeBlockByHeaderFrom.has(enclosing.headerFrom) : false;
  return {
    canDefineCodeBlock,
    activeCodeBlock: {
      name: enclosing.name,
      executable,
      headerFrom: enclosing.headerFrom,
    },
  };
}

function selectSqlLineFromGutter(currentView: EditorViewType, line: { from: number; to: number }, event: Event): boolean {
  if (!(event instanceof MouseEvent) || event.button !== 0) return false;
  event.preventDefault();
  // The clicked gutter line is already visible; scrolling to the selection head
  // (line.to) jumps long or soft-wrapped lines to their far end (#18346).
  currentView.dispatch({
    selection: { anchor: line.from, head: line.to },
    scrollIntoView: false,
    userEvent: "select.pointer",
  });
  currentView.focus();
  return true;
}

/**
 * 选中光标所在的当前可执行语句（与「执行当前语句」共用同一套范围计算，
 * 边界行为保持一致）；属于纯选区操作，不改文档，因此只读编辑器同样可用。
 */
function selectCurrentStatementFromView(currentView: EditorViewType): boolean {
  const range = executableStatementRangeAtPosition(currentView, currentView.state.selection.main.head);
  if (!range || range.from === range.to) return false;
  currentView.dispatch({
    selection: { anchor: range.from, head: range.to },
    scrollIntoView: true,
    userEvent: "select.keyboard",
  });
  currentView.focus();
  return true;
}

function selectCurrentStatementFromContextMenu(): void {
  const currentView = view.value;
  if (!currentView) return;
  selectCurrentStatementFromView(currentView);
}

/**
 * 复制光标所在的当前可执行语句（与「选中当前语句」共用同一套范围计算），
 * 方便在不选中、不执行的前提下把当前语句带走（issue #13261）。
 */
async function copyCurrentStatementFromContextMenu(): Promise<void> {
  const currentView = view.value;
  if (!currentView) return;
  const range = executableStatementRangeAtPosition(currentView, currentView.state.selection.main.head);
  if (!range || range.from === range.to) return;
  try {
    await copyToClipboard(currentView.state.sliceDoc(range.from, range.to));
    toast(t("grid.copied"));
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}

/**
 * Move the caret between executable statements without changing the document.
 * Reuses the same statement ranges as 「执行当前语句」/「选中当前语句」 so the
 * navigation boundaries always match what execution would run.
 */
function navigateStatementFromView(currentView: EditorViewType, direction: StatementNavigationDirection): boolean {
  executableStatementRangeCache = executableStatementRangeCacheForDoc(executableStatementRangeCache, currentView.state.doc, statementDatabaseType(), sqlStatementParameterOptions(), undefined, currentView.state.facet(sqlRegionDialect));
  const target = statementNavigationTarget(executableStatementRangeCache.ranges, currentView.state.selection.main.head, direction);
  if (target === null) return false;
  currentView.dispatch({
    selection: { anchor: target },
    scrollIntoView: true,
    userEvent: "select.keyboard",
  });
  currentView.focus();
  return true;
}

function contextMenuViewDraftSql(): string | undefined {
  const currentView = view.value;
  if (!currentView || !props.tabId || !props.connectionId || !props.database || props.readOnly || props.hideExecutionControls) return;
  const connection = connectionStore.getConfig(props.connectionId);
  if (!connection || connectionIsEffectivelyReadOnly(connection)) return;
  const dialect = connection.db_type;
  if (dialect !== "sqlite" && dialect !== "mysql" && dialect !== "postgres") return;
  const position = contextMenuPosition.value ?? currentView.state.selection.main.head;
  const source = selectedSql.value.trim() || executableStatementRangeAtPosition(currentView, position)?.sql;
  if (!source) return;
  const parameters = sqlStatementParameterOptions();
  const statements = splitSqlStatementRanges(source, dialect, parameters);
  if (statements.length !== 1) return;
  const sql = statements[0]!.sql.trim().replace(/;$/, "");
  const [assessment] = classifySqlRisk(sql, { dialect }).statements;
  if (assessment?.risk !== "read" || (assessment.firstKeyword !== "select" && assessment.firstKeyword !== "with") || extractSqlParameters(sql, parameters).length) return;
  const name = props.schema
    ? qualifiedTableName({
        databaseType: dialect,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
        schema: props.schema,
        tableName: "new_view",
        includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
        quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
      })
    : "new_view";
  return `CREATE VIEW ${name} AS
${sql}
;`;
}

const contextMenuActions: QueryEditorContextMenuActions = {
  debugPlSqlFromContextMenu: () => {
    const currentView = view.value;
    if (!currentView || !props.connectionId || !props.database) return;
    const selection = currentView.state.selection.main;
    void launchPlDebugFromEditor({
      connectionId: props.connectionId,
      database: props.database,
      databaseType: effectiveDatabaseTypeForConnection(connectionStore.getConfig(props.connectionId)) ?? props.databaseType,
      schema: props.schema,
      tabId: props.tabId,
      selection,
      documentText: sqlDocumentText(currentView.state.doc),
    });
  },
  executeFromContextMenu,
  executeAllFromContextMenu,
  executeAllWithoutClientTimeout,
  executeScriptFromContextPosition,
  executeCodeBlockFromContextMenu,
  defineCodeBlockFromContextMenu,
  removeCodeBlockFromContextMenu,
  executeInNewResultTabFromContextMenu,
  explainFromContextMenu,
  requestPreviewChanges,
  exportQueryFromContextMenu,
  createViewDraft: (sql) => {
    if (!props.connectionId || !props.database) return;
    const id = useQueryStore().createTab(props.connectionId, props.database, t("editor.contextMenu.createViewDraft"), "query", props.schema, sql, props.catalog, {
      forceNew: true,
      insertAfterActive: true,
    });
    console.debug("[DBX][query:view-draft]", { connectionId: props.connectionId, tabId: id });
  },
  toggleCommentFromContextMenu,
  toggleBlockCommentFromContextMenu,
  formatCurrentSql,
  openLocalFormatter: isTauriRuntime() && resolveWindowContext().kind === "main" ? openLocalFormatter : undefined,
  compressCurrentSql,
  copySelectedSqlFromContextMenu,
  copySelectedSqlAsRichTextFromContextMenu,
  cutSelectedSqlFromContextMenu,
  pasteClipboardSqlFromContextMenu,
  pasteClipboardSqlRestoringSource,
  convertSelectedSqlCase,
  convertSelectedNamingStyle,
  openDelimitedListDialog,
  addNextSelectionOccurrenceFromContextMenu,
  selectAllSelectionOccurrencesFromContextMenu,
  openFindReplaceFromContextMenu,
  deleteEmptyLines,
  selectCurrentStatementFromContextMenu,
  copyCurrentStatementFromContextMenu,
  selectAllSqlFromContextMenu,
  emitContextObjectAction,
  openCodeSnapshot,
  openClipboardCompare,
  openSnippetQuickAddDialog,
  sendSelectionToAi: () => {
    if (selectedSql.value.trim()) emit("sendSelectionToAi", selectedSql.value);
  },
  toggleFoldFromContextMenu: () => {
    toggleFold();
  },
  foldAllFromContextMenu: () => {
    foldAll();
  },
  unfoldAllFromContextMenu: () => {
    unfoldAll();
  },
  undoFromContextMenu: () => {
    undo();
  },
  redoFromContextMenu: () => {
    redo();
  },
};
function getContextMenuState(): QueryEditorContextMenuState {
  const target = selectStarExpansionTarget.value;
  const codeBlockState = resolveContextMenuCodeBlockState(view.value);
  const renameTarget = renameAliasTarget.value;
  return {
    readOnly: props.readOnly,
    hideExecutionControls: props.hideExecutionControls,
    databaseType: props.databaseType,
    canDebugPlSql: !!props.connectionId && !!props.database && supportsPlDebugRoutine(effectiveDatabaseTypeForConnection(connectionStore.getConfig(props.connectionId || "")) ?? props.databaseType),
    selectedSql: selectedSql.value,
    executableSql: executableSql.value,
    hasExecutionSelection: !!view.value && hasManualExecutionSelection(view.value),
    previewContextSql: previewContextSql.value,
    viewDraftSql: contextMenuViewDraftSql(),
    contextObjectTarget: contextObjectTarget.value,
    canImportTableData: canImportTableDataForContextMenu(),
    shortcuts: settingsStore.editorSettings.shortcuts,
    expandSelectStar: target ? () => void expandSelectStar(target) : undefined,
    renameAlias: renameTarget ? () => void openRenameAlias(renameTarget) : undefined,
    canExplain: props.canExplain ?? (canExecuteContextSql.value && !props.readOnly && !props.hideExecutionControls),
    hasContent: (view.value?.state.doc.length ?? 0) > 0,
    canUndo: !props.readOnly && !!view.value && (codeMirrorRuntime.codeMirrorUndoDepth?.(view.value.state) ?? 0) > 0,
    canRedo: !props.readOnly && !!view.value && (codeMirrorRuntime.codeMirrorRedoDepth?.(view.value.state) ?? 0) > 0,
    showExecuteScriptFromHere: queryEditorSelectionLanguage() === "sql" && supportsExecutionTargetPicker(statementDatabaseType()),
    canExecuteScriptFromHere: !props.isExecuting && (view.value?.state.doc.length ?? 0) > 0,
    canDefineCodeBlock: codeBlockState.canDefineCodeBlock,
    activeCodeBlock: codeBlockState.activeCodeBlock,
  };
}

function runSqlShortcutAction(action: ReturnType<typeof enabledSqlShortcutActions>[number], currentView: EditorViewType, event?: KeyboardEvent): boolean {
  // Non-SQL editors (Redis / Mongo / ES / …) keep their own command languages; do not inject SELECT templates.
  if (queryEditorSelectionLanguage() !== "sql") return false;
  if (shouldBlockExecutionShortcut(event, currentView)) return true;
  if (props.readOnly) return true;
  const { from, to, empty, head } = currentView.state.selection.main;
  let selected: string | null = null;
  if (!empty) {
    selected = currentView.state.sliceDoc(from, to).trim() || null;
  } else {
    const line = currentView.state.doc.lineAt(head);
    const localHead = Math.min(Math.max(0, head - line.from), line.text.length);
    selected = resolveSqlShortcutTableToken(line.text, { from: localHead, to: localHead, empty: true, head: localHead }, resolveSqlDialectId(sqlCompletionDialectOptions()));
  }
  if (!selected) return false;
  // Generated keywords must agree with the formatter's keyword case (#17301).
  const sql = buildSqlShortcutExecutionSql(action, selected, props.databaseType, settingsStore.editorSettings.sqlFormatter.keywordCase);
  emitExecutionRequest(sql);
  return true;
}

let bookmarkShortcuts: QueryEditorBookmarks | null = null;
let lastEditLocations: QueryEditorLastEditLocations | null = null;
let objectSourceDiffHandle: ObjectSourceDiffExtensionHandle | null = null;
let objectSourceDiffTimer: ReturnType<typeof setTimeout> | undefined;

function clearObjectSourceDiffTimer() {
  if (objectSourceDiffTimer) {
    clearTimeout(objectSourceDiffTimer);
    objectSourceDiffTimer = undefined;
  }
}

function applyObjectSourceDiffMarkersNow() {
  clearObjectSourceDiffTimer();
  const currentView = view.value;
  if (!currentView || !objectSourceDiffHandle) return;
  if (props.diffBaseline === undefined) {
    objectSourceDiffHandle.setMarkers(currentView, undefined);
    return;
  }
  const result = computeObjectSourceLineDiff(props.diffBaseline, sqlDocumentText(currentView.state.doc));
  objectSourceDiffHandle.setMarkers(currentView, result.skipped ? new Map() : result.markers);
}

function scheduleObjectSourceDiffMarkers() {
  clearObjectSourceDiffTimer();
  if (props.diffBaseline === undefined) {
    applyObjectSourceDiffMarkersNow();
    return;
  }
  objectSourceDiffTimer = setTimeout(() => {
    objectSourceDiffTimer = undefined;
    applyObjectSourceDiffMarkersNow();
  }, 120);
}

function runKeymapExtension(codeMirrorKeymap: (typeof import("@codemirror/view"))["keymap"]) {
  const shortcuts = normalizeShortcutSettings(settingsStore.editorSettings.shortcuts);
  const Prec = codeMirrorRuntime.codeMirrorPrec;
  // Shift+字母绑定在 Caps Lock 下会被 CodeMirror 的 keymap 解析成无 Shift 的同名键（#16559），
  // 这里留一份副本交给下面的 DOM 处理器按键位语义先分派。
  const capsLockShiftBindings: CapsLockShiftShortcutBinding[] = [];
  const binding = (shortcut: string, run: (view: EditorViewType) => boolean, preventDefault = true) => {
    if (!shortcut) return [];
    if (needsCapsLockGuard(shortcut)) capsLockShiftBindings.push({ shortcut, run, preventDefault });
    return [{ key: shortcutToCodeMirrorKey(shortcut), preventDefault, run }];
  };
  // 大小写类快捷键用 `KeyBinding.any` 按物理键位匹配，而 `any` 只在 keymap 名字探测全部失败后才运行：
  // Caps Lock 开启时 Alt+Shift+U 会先被 Alt-u 抢走，所以它们也要进 Caps Lock 处理器。
  const selectionCaseBindings = (shortcut: string, run: (view: EditorViewType) => boolean) => {
    if (shortcut && needsCapsLockGuard(shortcut)) capsLockShiftBindings.push({ shortcut, run, preventDefault: true });
    return createQueryEditorSelectionCaseShortcutBindings(shortcut, run);
  };
  // Keep the shortcut on the shared execution-mode path (selection priority + configured cursor/all target),
  // but bypass the picker so the keyboard shortcut always executes directly instead of popping a dialog.
  const executeBindings = props.hideExecutionControls
    ? []
    : createQueryEditorExecutionShortcutBindings(
        shortcuts.executeSql,
        () => requestExecute({ bypassPicker: true }),
        (currentView) => shouldBlockExecutionShortcut(undefined, currentView),
        () => !props.isExecuting,
      );
  const executeAllBindings = props.hideExecutionControls
    ? []
    : createQueryEditorExecutionShortcutBindings(
        shortcuts.executeAllSql,
        () => requestExecuteAll(),
        (currentView) => shouldBlockExecutionShortcut(undefined, currentView),
        () => !props.isExecuting,
      );
  const executeInNewResultTabBindings = props.hideExecutionControls ? [] : createQueryEditorExecutionShortcutBindings(shortcuts.executeSqlInNewResultTab, requestExecuteInNewResultTab, (currentView) => shouldBlockExecutionShortcut(undefined, currentView, true));
  const explainBindings = props.enableExplainShortcut
    ? createQueryEditorExecutionShortcutBindings(
        shortcuts.explainSql,
        () => {
          emit("explain");
          return true;
        },
        (currentView) => shouldBlockExecutionShortcut(undefined, currentView),
        () => !!props.canExplain,
      )
    : [];
  const replaceShortcutBindings = createQueryEditorReplaceShortcutBindings(shortcuts.replace, openReplace);
  const replaceShortcutHandler = createQueryEditorReplaceShortcutHandler({
    shortcut: shortcuts.replace,
    openReplace,
    isReadOnly: () => !!props.readOnly,
  });
  const executionShortcutHandler = createQueryEditorExecutionShortcutHandler({
    getShortcuts: () => shortcuts,
    isExecuting: () => !!props.isExecuting,
    enableExplainShortcut: () => !!props.enableExplainShortcut,
  });
  const sqlShortcutActions = enabledSqlShortcutActions(settingsStore.editorSettings.sqlShortcuts);
  const sqlShortcutKeymapBindings = uniqueSqlShortcutBindings(sqlShortcutActions).filter((shortcut) => !isCharacterProducingShortcut(shortcut));
  // Do not set preventDefault: true — when run returns false (wrong DB scope / no table token),
  // CodeMirror must not swallow the browser default. Returning true still prevents default.
  const sqlShortcutBindings = sqlShortcutKeymapBindings.flatMap((shortcut) =>
    shortcut
      ? [
          {
            key: shortcutToCodeMirrorKey(shortcut),
            run: (currentView: EditorViewType) => {
              const action = resolveSqlShortcutForDatabase(settingsStore.editorSettings.sqlShortcuts, shortcut, props.databaseType);
              if (!action) return false;
              return runSqlShortcutAction(action, currentView);
            },
          },
        ]
      : [],
  );
  const sqlShortcutDomHandler = createQueryEditorSqlShortcutDomHandler(
    () => settingsStore.editorSettings.sqlShortcuts,
    (action, currentView, event) => runSqlShortcutAction(action, currentView, event),
    () => props.databaseType,
  );
  const capsLockShiftShortcutHandler = createCapsLockShiftShortcutHandler(capsLockShiftBindings);
  const combinedDomKeydownHandler = (event: KeyboardEvent, view: EditorViewType) => {
    if (capsLockShiftShortcutHandler(event, view)) return true;
    if (executionShortcutHandler(event)) return true;
    if (replaceShortcutHandler(event)) return true;
    return sqlShortcutDomHandler(event, view);
  };
  const moveCompletion = (view: EditorViewType, forward: boolean, by?: "page") => codeMirrorRuntime.codeMirrorMoveCompletionSelection?.(forward, by)?.(view) ?? false;
  return [
    codeMirrorRuntime.editorViewModule
      ? (Prec?.high(
          codeMirrorRuntime.editorViewModule.EditorView.domEventHandlers({
            keydown: combinedDomKeydownHandler,
          }),
        ) ?? [])
      : [],
    Prec?.highest(
      codeMirrorKeymap.of([
        { key: "ArrowDown", run: (view) => moveCompletion(view, true) },
        { key: "ArrowUp", run: (view) => moveCompletion(view, false) },
        { key: "PageDown", run: (view) => moveCompletion(view, true, "page") },
        { key: "PageUp", run: (view) => moveCompletion(view, false, "page") },
      ]),
    ) ?? [],
    Prec?.high(
      codeMirrorKeymap.of([
        {
          key: "Enter",
          run: handleEnter,
        },
        {
          key: "Space",
          run: toggleSelectedBatchColumnSelection,
        },
        // Let an explicit completion key win against edit commands while the
        // list is open. A declined or pending list leaves the normal key action.
        ...createQueryEditorCompletionShortcutBindings(shortcuts.acceptCompletion, (view) => acceptCompletionOrNextSnippetField(view, true)),
        ...binding(shortcuts.find, openSearch),
        ...binding(shortcuts.gotoLine, openGotoLine),
        ...binding(shortcuts.goToObjectDefinition, goToObjectDefinition),
        ...binding(shortcuts.goToLastEditLocation, (currentView) => lastEditLocations?.goBack(currentView) ?? false),
        ...replaceShortcutBindings,
        ...executeInNewResultTabBindings,
        ...executeAllBindings,
        ...executeBindings,
        ...explainBindings,
        ...binding(shortcuts.saveSql, () => {
          emit("save");
          return true;
        }),
        ...binding(shortcuts.formatSql, () => {
          void formatCurrentSql();
          return true;
        }),
        ...binding(shortcuts.expandSelectStar, (currentView) => {
          const target = selectStarExpansionTargetForView(currentView);
          if (!target) return false;
          void expandSelectStar(target);
          return true;
        }),
        ...binding(shortcuts.renameSqlAlias, (currentView) => openRenameAlias(renameAliasSessionForView(currentView))),
        // The indent commands handle the key in writable documents. When they
        // decline in a read-only view, let Tab/Shift-Tab move focus normally.
        ...binding(shortcuts.indentMore, (view) => codeMirrorRuntime.codeMirrorIndentMore?.(view) ?? false, false),
        ...binding(shortcuts.indentLess, (view) => codeMirrorRuntime.codeMirrorIndentLess?.(view) ?? false, false),
        ...binding(shortcuts.insertLineBelow, insertLineBelow),
        ...binding(shortcuts.joinLines, joinQueryEditorLines),
        ...binding(shortcuts.duplicateLine, (view) => codeMirrorRuntime.codeMirrorCopyLineDown?.(view) ?? false),
        ...binding(shortcuts.deleteLine, (view) => codeMirrorRuntime.codeMirrorDeleteLine?.(view) ?? false),
        // Line-wise cut (Shift+Delete / Ctrl+X with an empty selection) cannot
        // remove the last line's break natively, so empty lines pile up at the
        // bottom of the editor; our variant joins with the previous line and
        // returns false everywhere else. Deliberately no preventDefault here:
        // a preventDefault binding swallows the key even when its command
        // declines (runHandlers flags it prevented), killing the native cut.
        { key: "Shift-Delete", run: cutQueryEditorLine },
        { key: "Mod-x", run: cutQueryEditorLine },
        ...binding(shortcuts.moveLineUp, (view) => codeMirrorRuntime.codeMirrorMoveLineUp?.(view) ?? false),
        ...binding(shortcuts.moveLineDown, (view) => codeMirrorRuntime.codeMirrorMoveLineDown?.(view) ?? false),
        ...binding(shortcuts.scrollLineUp, (view) => scrollEditorLine(view, "up")),
        ...binding(shortcuts.scrollLineDown, (view) => scrollEditorLine(view, "down")),
        ...binding(shortcuts.copyLineUp, (view) => codeMirrorRuntime.codeMirrorCopyLineUp?.(view) ?? false),
        ...binding(shortcuts.copyLineDown, (view) => codeMirrorRuntime.codeMirrorCopyLineDown?.(view) ?? false),
        ...binding(shortcuts.undo, (view) => codeMirrorRuntime.codeMirrorUndo?.(view) ?? false),
        ...binding(shortcuts.redo, (view) => codeMirrorRuntime.codeMirrorRedo?.(view) ?? false),
        ...binding(shortcuts.selectAll, (view) => codeMirrorRuntime.codeMirrorSelectAll?.(view) ?? false),
        ...binding(shortcuts.convertSelectionToDelimited, () => {
          openDelimitedListDialog();
          return true;
        }),
        ...binding(shortcuts.selectCurrentStatement, selectCurrentStatementFromView),
        ...binding(shortcuts.previousStatement, (currentView) => navigateStatementFromView(currentView, "previous")),
        ...binding(shortcuts.nextStatement, (currentView) => navigateStatementFromView(currentView, "next")),
        ...binding(shortcuts.statementStart, (currentView) => navigateStatementFromView(currentView, "start")),
        ...binding(shortcuts.toggleBookmark, (currentView) => bookmarkShortcuts?.toggle(currentView) ?? false),
        ...binding(shortcuts.nextBookmark, (currentView) => bookmarkShortcuts?.next(currentView) ?? false),
        ...binding(shortcuts.previousBookmark, (currentView) => bookmarkShortcuts?.previous(currentView) ?? false),
        ...binding(shortcuts.extendSelection, extendQueryEditorSelectionForView),
        ...binding(shortcuts.addNextSelectionOccurrence, addNextQueryEditorSelectionOccurrence),
        ...binding(shortcuts.selectAllSelectionOccurrences, selectAllQueryEditorSelectionOccurrences),
        ...binding(shortcuts.selectLineEnds, selectLineEnds),
        ...selectionCaseBindings(shortcuts.uppercaseSelection, () => convertSelectedSqlCase("upper")),
        ...selectionCaseBindings(shortcuts.lowercaseSelection, () => convertSelectedSqlCase("lower")),
        ...selectionCaseBindings(shortcuts.toggleCaseSelection, () => convertSelectedSqlCase("toggle")),
        ...selectionCaseBindings(shortcuts.convertNamingStyle, () => convertSelectedNamingStyle()),
        ...createQueryEditorLineCommentShortcutBindings(shortcuts.toggleLineComment, (view) => codeMirrorRuntime.codeMirrorToggleLineComment?.(view) ?? false),
        ...createQueryEditorLineCommentShortcutBindings(shortcuts.toggleLineCommentAndAdvance, toggleLineCommentAndAdvance),
        ...binding(shortcuts.toggleBlockComment, (view) => {
          if (!supportsQueryEditorBlockComments(props.databaseType)) return false;
          return codeMirrorRuntime.codeMirrorToggleBlockComment?.(view) ?? false;
        }),
        ...binding(shortcuts.toggleFold, (view) => codeMirrorRuntime.codeMirrorToggleFold?.(view) ?? false),
        ...createQueryEditorFoldShortcutBindings(shortcuts, foldAllForView, (view) => codeMirrorRuntime.codeMirrorUnfoldAll?.(view) ?? false),
        ...binding(shortcuts.exPasteSqlInCondition, () => {
          if (!supportsSqlInListPaste(props.databaseType)) return false;
          void pasteClipboardAsSqlInCondition();
          return true;
        }),
        ...binding(shortcuts.sendSelectionToAi, (currentView) => {
          const sql = selectedSqlFromView(currentView);
          if (sql.trim()) emit("sendSelectionToAi", sql);
          return true;
        }),
        ...binding(shortcuts.sqlIntentionActions, handleSqlIntentionActions),
        ...createQueryEditorCompletionShortcutBindings(shortcuts.triggerCompletion, triggerSqlCompletion),
        ...createQueryEditorSearchKeymap({
          openSearch,
          openReplace,
          isReadOnly: () => !!props.readOnly,
        }),
        ...sqlShortcutBindings,
      ]),
    ) ?? [],
    codeMirrorKeymap.of(
      binding(shortcuts.acceptCompletion, acceptCompletionOrNextSnippetField).map((item) => ({
        ...item,
        preventDefault: false,
      })),
    ),
    // Some macOS layouts use Shift to type "/". Give explicit keybindings first
    // chance to handle that chord before using it for the default line comment.
    shortcuts.toggleLineComment === "Mod+/" && isMacOS() && codeMirrorRuntime.editorViewModule
      ? (Prec?.lowest(
          codeMirrorRuntime.editorViewModule.EditorView.domEventHandlers({
            keydown(event, currentView) {
              if (event.defaultPrevented || event.isComposing || event.key !== "/" || !event.metaKey || !event.shiftKey || event.ctrlKey || event.altKey) return false;
              if (!event.code || event.code === "Slash" || event.code === "NumpadDivide") return false;
              return codeMirrorRuntime.codeMirrorToggleLineComment?.(currentView) ?? false;
            },
          }),
        ) ?? [])
      : [],
  ];
}

function extendQueryEditorSelectionForView(currentView: EditorViewType): boolean {
  const databaseType = props.databaseType;
  return extendQueryEditorSelection(currentView, {
    databaseType,
    dialect: sqlBehaviorDialect(),
    language: queryEditorSelectionLanguage(),
  });
}

function addNextSelectionOccurrenceFromContextMenu() {
  if (!view.value) return;
  addNextQueryEditorSelectionOccurrence(view.value);
  focusEditor();
}

function selectAllSelectionOccurrencesFromContextMenu() {
  if (!view.value) return;
  selectAllQueryEditorSelectionOccurrences(view.value);
  focusEditor();
}

function readOnlyExtensions(EditorView: typeof EditorViewType) {
  const readOnly = !!props.readOnly;
  return [
    CodeMirrorEditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    // A non-editable content DOM needs a tab stop for Select All and Copy.
    readOnly ? EditorView.contentAttributes.of({ tabindex: "0" }) : [],
  ];
}

function wordWrapExtension() {
  if (!codeMirrorRuntime.editorViewModule) return [];
  return props.forceWordWrap || settingsStore.editorSettings.wordWrap ? codeMirrorRuntime.editorViewModule.EditorView.lineWrapping : [];
}

function showWhitespaceExtension(enabled = settingsStore.editorSettings.showWhitespace) {
  if (!codeMirrorRuntime.editorViewModule) return [];
  return createShowWhitespaceExtension(codeMirrorRuntime.editorViewModule, enabled);
}

function lineNumbersExtension(enabled = settingsStore.editorSettings.showLineNumbers) {
  return buildQueryEditorLineNumbersExtension(codeMirrorRuntime.codeMirrorLineNumbers, enabled, {
    domEventHandlers: {
      mousedown: selectSqlLineFromGutter,
    },
  });
}

function closeBracketsExtension(enabled = settingsStore.editorSettings.autoCloseBrackets) {
  if (!enabled || !codeMirrorRuntime.codeMirrorCloseBrackets) return [];
  const exts: import("@codemirror/state").Extension[] = [codeMirrorRuntime.codeMirrorCloseBrackets()];
  if (codeMirrorRuntime.codeMirrorCloseBracketsKeymap?.length && codeMirrorRuntime.codeMirrorPrec && codeMirrorRuntime.editorViewModule) {
    exts.push(codeMirrorRuntime.codeMirrorPrec.highest(codeMirrorRuntime.editorViewModule.keymap.of([...codeMirrorRuntime.codeMirrorCloseBracketsKeymap])));
  }
  return exts;
}

function vimModeExtension(enabled = settingsStore.editorSettings.vimModeEnabled) {
  if (!codeMirrorRuntime.codeMirrorVim || !enabled) return [];
  const vimExtension = codeMirrorRuntime.codeMirrorVim({ status: true });
  if (!codeMirrorRuntime.codeMirrorPrec || !codeMirrorRuntime.editorViewModule || !codeMirrorRuntime.codeMirrorGetVimCm || !codeMirrorRuntime.codeMirrorVimApi) return vimExtension;

  // Beekeeper treats Vim as a first-class editor keymap. Keep it above DBX's
  // normal shortcuts so regular normal-mode keys are not stolen by other maps.
  return codeMirrorRuntime.codeMirrorPrec.highest([
    codeMirrorRuntime.editorViewModule.keymap.of([
      {
        key: "Ctrl-[",
        mac: "Ctrl-[",
        linux: "Ctrl-[",
        win: "Ctrl-[",
        run(currentView) {
          const cm = codeMirrorRuntime.codeMirrorGetVimCm?.(currentView);
          if (cm?.state.vim?.insertMode) {
            codeMirrorRuntime.codeMirrorVimApi?.exitInsertMode(cm as any, true);
            return true;
          }
          return false;
        },
      },
    ]),
    vimExtension,
    createVimImeGuard(codeMirrorRuntime.editorViewModule, codeMirrorRuntime.codeMirrorGetVimCm),
  ]);
}

function configureDbxVimCommands(vimApi: typeof import("@replit/codemirror-vim").Vim) {
  if (codeMirrorRuntime.dbxVimCommandsConfigured) return;
  codeMirrorRuntime.dbxVimCommandsConfigured = true;
  if (!vimClipboardConfigured) {
    configureVimSystemClipboard(vimApi, { readText: readTextFromClipboard, writeText: copyToClipboard });
    vimClipboardConfigured = true;
  }
  vimApi.defineEx("write", "w", (cm) => {
    cm.cm6?.contentDOM.dispatchEvent(new CustomEvent(DBX_VIM_SAVE_EVENT, { bubbles: true }));
  });
  configureVimDbxActions(vimApi, {
    onUnknownAction: (name) => toast(name ? `Unknown DBX action: ${name}` : "Usage: :dbx <action>", 3000),
  });
}

// Editor-scoped actions reachable from `:dbx <action>`. Each entry reuses the
// same function the keyboard shortcut runs, so Vim and shortcuts cannot drift.
// Return false when the action does not apply; the event then keeps bubbling
// so an outer listener (App.vue) can handle app-scoped actions.
const vimDbxActionHandlers: Partial<Record<ShortcutActionId, (currentView: EditorViewType) => boolean>> = {
  executeSql: (currentView) => {
    if (props.hideExecutionControls || shouldBlockExecutionShortcut(undefined, currentView)) return true;
    requestExecute({ bypassPicker: false });
    return true;
  },
  executeSqlInNewResultTab: (currentView) => {
    if (props.hideExecutionControls || shouldBlockExecutionShortcut(undefined, currentView, true)) return true;
    requestExecuteInNewResultTab();
    return true;
  },
  explainSql: (currentView) => {
    if (!props.enableExplainShortcut || !props.canExplain || shouldBlockExecutionShortcut(undefined, currentView)) return true;
    emit("explain");
    return true;
  },
  formatSql: () => {
    void formatCurrentSql();
    return true;
  },
  saveSql: () => {
    emit("save");
    return true;
  },
  expandSelectStar: (currentView) => {
    const target = selectStarExpansionTargetForView(currentView);
    if (target) void expandSelectStar(target);
    return true;
  },
  renameSqlAlias: (currentView) => openRenameAlias(renameAliasSessionForView(currentView)),
  toggleLineComment: (currentView) => codeMirrorRuntime.codeMirrorToggleLineComment?.(currentView) ?? false,
  toggleBlockComment: (currentView) => (supportsQueryEditorBlockComments(props.databaseType) ? (codeMirrorRuntime.codeMirrorToggleBlockComment?.(currentView) ?? false) : true),
  selectCurrentStatement: selectCurrentStatementFromView,
  previousStatement: (currentView) => navigateStatementFromView(currentView, "previous"),
  nextStatement: (currentView) => navigateStatementFromView(currentView, "next"),
  statementStart: (currentView) => navigateStatementFromView(currentView, "start"),
  uppercaseSelection: () => convertSelectedSqlCase("upper"),
  lowercaseSelection: () => convertSelectedSqlCase("lower"),
  sendSelectionToAi: (currentView) => {
    const sql = selectedSqlFromView(currentView);
    if (sql.trim()) emit("sendSelectionToAi", sql);
    return true;
  },
  sqlIntentionActions: handleSqlIntentionActions,
};

function handleVimDbxAction(event: Event, currentView: EditorViewType): boolean {
  const { action } = (event as DbxVimActionEvent).detail;
  const handler = vimDbxActionHandlers[action];
  if (!handler || !handler(currentView)) return false;
  // Handled here: keep App.vue's fallback listener from running it again.
  event.stopPropagation();
  return true;
}

let vimConfigApplied = false;

function applyVimConfigToCurrentEditor(commands: readonly string[]) {
  const vimApi = codeMirrorRuntime.codeMirrorVimApi;
  if (vimConfigApplied || !view.value || !codeMirrorRuntime.codeMirrorGetVimCm || !vimApi) return;
  const cm = codeMirrorRuntime.codeMirrorGetVimCm(view.value);
  if (!cm) return;
  const commandsForEditor = commands.filter((command) => !vimMappingsApplied || !isVimMappingCommand(command));
  applyVimConfig(commandsForEditor, (command) => vimApi.handleEx(cm as Parameters<typeof vimApi.handleEx>[0], command));
  vimMappingsApplied = true;
  vimConfigApplied = true;
}

async function ensureCodeMirrorVim() {
  if (codeMirrorRuntime.codeMirrorVim && codeMirrorRuntime.codeMirrorVimApi && codeMirrorRuntime.codeMirrorGetVimCm) return true;
  codeMirrorRuntime.codeMirrorVimImportPromise ??= import("@replit/codemirror-vim");
  const { vim, Vim, getCM } = await codeMirrorRuntime.codeMirrorVimImportPromise;
  codeMirrorRuntime.codeMirrorVim = vim;
  codeMirrorRuntime.codeMirrorVimApi = Vim;
  codeMirrorRuntime.codeMirrorGetVimCm = getCM;
  configureDbxVimCommands(Vim);
  return true;
}

function indentExtension() {
  if (!codeMirrorRuntime.codeMirrorIndentUnit) return [];
  return codeMirrorRuntime.codeMirrorIndentUnit.of(editorIndentUnit());
}

function selectedSqlFromView(currentView: EditorViewType): string {
  const selection = currentView.state.selection.main;
  return currentView.state.sliceDoc(selection.from, selection.to);
}

function resultColumnsForSelectStar(target: SelectStarExpansionTarget, sql: string): SqlCompletionColumn[] {
  if (
    !target.allowResultColumnsFallback ||
    target.references.length !== 1 ||
    !selectStarResultColumnsMatch({
      currentSql: sql,
      targetFrom: target.from,
      targetTo: target.to,
      statementSql: target.statementSql,
      sourceStatement: props.resultSourceStatement,
      sourceFrom: props.resultSourceFrom,
      sourceTo: props.resultSourceTo,
    })
  )
    return [];
  return (props.resultColumns ?? [])
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => ({ name, table: target.references[0]!.name, schema: target.references[0]!.schema }));
}

async function expandSelectStar(target = selectStarExpansionTarget.value) {
  const currentView = view.value;
  if (!currentView || props.readOnly) return;
  if (!target) return;

  const originalDocument = sqlDocumentText(currentView.state.doc);
  // A wide join can exceed the shared cache capacity before all its
  // references finish loading. Hold this operation's results directly.
  const generation = completionMetadata.generation;
  let loaded: SqlCompletionColumn[][];
  try {
    loaded = await Promise.all(target.references.map((reference) => ensureColumnsForTable(reference, reference)));
  } catch (error) {
    console.warn("expandSelectStar: failed to load columns", error);
    toast(t("editor.contextMenu.expandSelectStarUnavailable"), 3000);
    return;
  }

  if (generation !== completionMetadata.generation || completionMetadata.invalidated || view.value !== currentView || sqlDocumentText(currentView.state.doc) !== originalDocument || currentView.state.sliceDoc(target.from, target.to) !== "*") return;
  const columnsByReference = new Map<string, SqlCompletionColumn[]>();
  for (const [index, reference] of target.references.entries()) {
    const columns = loaded[index];
    const expansionColumns = columns?.length ? columns : target.references.length === 1 ? resultColumnsForSelectStar(target, originalDocument) : [];
    if (expansionColumns.length === 0) {
      toast(t("editor.contextMenu.expandSelectStarUnavailable"), 3000);
      return;
    }
    columnsByReference.set(completionCacheKey(reference), expansionColumns);
  }
  const expansion = buildSelectStarExpansion(target.context, columnsByReference, props.dialect, target.qualifierSql, props.databaseType, {
    autoAliasTables: settingsStore.editorSettings.autoAliasTables,
    qualifyColumnCompletions: settingsStore.editorSettings.qualifyColumnCompletions,
    quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
  });
  if (!expansion) {
    toast(t("editor.contextMenu.expandSelectStarUnavailable"), 3000);
    return;
  }

  currentView.dispatch({
    changes: { from: target.from, to: target.to, insert: expansion },
    selection: { anchor: target.from + expansion.length },
    scrollIntoView: true,
    userEvent: "input.expandSelectStar",
  });
  currentView.focus();
}

const { sqlErrorDecorationRange, sqlSemanticDecorationRanges, reconfigureDiagnostics, setSemanticDiagnostics, clearScheduledSemanticDiagnostics, invalidateSemanticDiagnosticsForDocumentChange, shouldSkipSqlSemanticDiagnostics, scheduleSemanticDiagnostics, loadSqlUnknownObjectSpans } =
  useQueryEditorDiagnostics({
    duplicateColumnMessage: (name) => t("grid.duplicateColumnHint", { name }),
    props,
    view,
    settingsStore,
    connectionStore,
    sqlDriverProfile,
    sqlStatementParameterOptions,
    sqlBehaviorDialect,
    sqlSyntaxDialect,
    queryEditorSelectionLanguage,
    semanticCompletionEnabled: SEMANTIC_SQL_COMPLETION_ENABLED,
    maxCompletionTables: MAX_COMPLETION_TABLES,
    unknownObjectHighlightEnabled: SQL_UNKNOWN_OBJECT_HIGHLIGHT_ENABLED,
    boundedAnalysisEnabled: boundedEditorAnalysisEnabled,
    runtime: {
      get setSqlDiagnosticsEffect() {
        return codeMirrorRuntime.setSqlDiagnosticsEffect;
      },
      get diagnosticComp() {
        return codeMirrorRuntime.diagnosticComp;
      },
      get buildSqlDiagnosticExtension() {
        return codeMirrorRuntime.buildSqlDiagnosticExtension;
      },
      get codeMirrorCompletionStatus() {
        return codeMirrorRuntime.codeMirrorCompletionStatus;
      },
      get executableStatementRangeCache() {
        return executableStatementRangeCache;
      },
      set executableStatementRangeCache(value) {
        executableStatementRangeCache = value;
      },
      get editorIsActive() {
        return editorIsActive;
      },
    },
    metadata: {
      get cachedTables() {
        return completionMetadata.cachedTables;
      },
      get cachedColumnsByTable() {
        return completionMetadata.cachedColumnsByTable;
      },
      get loadedColumnsByTable() {
        return completionMetadata.loadedColumnsByTable;
      },
      usesOracleSessionCompletionColumns,
      findExactSemanticDiagnosticTable,
      completionCacheKey,
      ensureColumnsForTable,
      isMissingTableMetadataError,
    },
  });

// Session-only options. Never run this command during format-on-save or read
// executable names/arguments from imported, synced or project preferences.
const localFormatterOpen = ref(false);
const localFormatterBusy = ref(false);
const localFormatterArguments = ref("[]");
const localFormatterTimeout = ref(2000);
let localFormatterRequest: (() => Promise<void>) | undefined;
let formatterGeneration = 0;
function invalidateLocalFormatter() {
  formatterGeneration++;
  localFormatterOpen.value = false;
  localFormatterRequest = undefined;
}
onDeactivated(invalidateLocalFormatter);
onBeforeUnmount(invalidateLocalFormatter);
watch([() => props.tabId, () => props.connectionId, () => props.database, () => props.schema, () => props.catalog, () => props.databaseType, () => props.readOnly], invalidateLocalFormatter, { flush: "sync" });
function openLocalFormatter() {
  const editor = view.value;
  if (!editor || !editorIsActive || props.readOnly || localFormatterBusy.value || !isTauriRuntime() || resolveWindowContext().kind !== "main" || !canFormatSqlForDatabaseType(props.databaseType)) return;
  const { doc, selection } = editor.state;
  if (selection.ranges.length !== 1) {
    toast(t("toolbar.localFormatterSingle"), 4000);
    return;
  }
  const range = localFormatRange(doc, selection.main.from, selection.main.to, () => toast(t("toolbar.localFormatterInvalid"), 4000));
  if (!range) return;
  const generation = ++formatterGeneration;
  const currentView = () => editorIsActive && view.value === editor && !props.readOnly && formatterGeneration === generation;
  const current = () => currentView() && localFormatSourceCurrent({ doc, selection }, editor.state);
  localFormatterRequest = async () => {
    const options = localFormatterOptions(localFormatterArguments.value, localFormatterTimeout.value);
    if (!options) {
      toast(t("toolbar.localFormatterInvalid"), 4000);
      return;
    }
    if (localFormatterBusy.value) return;
    localFormatterOpen.value = false;
    localFormatterRequest = undefined;
    localFormatterBusy.value = true;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      if (!current()) return;
      const result = await invoke<string | null>("format_sql_with_local_program", { sql: range.sql, ...options });
      if (!current()) return;
      const changes = localFormatChange(range, result);
      if (changes) editor.dispatch({ changes, selection: { anchor: range.from, head: range.from + changes.insert.length } });
    } catch (error) {
      if (current())
        toast(t(error === "timeout" ? "toolbar.localFormatterTimeoutError" : error === "output" ? "toolbar.localFormatterOutputError" : error === "launch" ? "toolbar.localFormatterLaunchError" : error === "invalid" ? "toolbar.localFormatterInvalid" : "toolbar.localFormatterFailure"), 5000);
    } finally {
      localFormatterBusy.value = false;
      if (currentView() && document.activeElement === document.body) focusEditorView(editor);
    }
  };
  localFormatterOpen.value = true;
}

function runLocalFormatter() {
  void localFormatterRequest?.();
}

async function formatCurrentSql() {
  if (props.readOnly) return;
  if (!canFormatSqlForDatabaseType(props.databaseType)) return;
  const currentView = view.value;
  if (!currentView) return;

  const originalState = currentView.state;
  const selection = originalState.selection.main;
  const formatsSelection = !selection.empty;
  const from = formatsSelection ? selection.from : 0;
  const to = formatsSelection ? selection.to : originalState.doc.length;
  const source = originalState.sliceDoc(from, to);
  if (!source.trim()) return;
  const formatDialect = props.formatDialect ?? props.dialect ?? "generic";
  const formatterOwner = `query-editor-format:${props.tabId ?? "current"}`;

  try {
    let formatted: string;
    let formattedAsSql = false;
    let formatDiagnostic: SqlFormatterDiagnostic | undefined;
    if (props.databaseType === "mongodb" && props.mongoQueryLanguage !== "sql") {
      formatted = formatMongoShellText(source, settingsStore.editorSettings.sqlFormatter);
    } else {
      const esRequest = detectAndFormatElasticsearchRequests(source, props.databaseType, settingsStore.editorSettings.sqlFormatter.tabWidth);
      if (esRequest.kind === "elasticsearch") {
        formatted = esRequest.formatted;
      } else if (esRequest.kind === "unsupported") {
        toast(t("toolbar.formatAutoDetectFailed"), 3000);
        return;
      } else {
        const structured = detectAndFormatStructured(source, {
          indentSize: settingsStore.editorSettings.sqlFormatter.tabWidth,
          useTabs: settingsStore.editorSettings.sqlFormatter.useTabs,
        });
        if (structured.kind === "json" || structured.kind === "xml") {
          formatted = structured.formatted;
        } else if (structured.kind === "unsupported") {
          // Keep invalid structured text untouched — the SQL formatter would
          // silently corrupt XML-looking content.
          toast(t("toolbar.formatAutoDetectFailed"), 3000);
          return;
        } else {
          formattedAsSql = true;
          // The explicit Format command has to say why it did nothing:
          // `formatSqlForEditing` returns unparseable input unchanged (the right
          // contract for format-on-save, which must never fail), which turned
          // this command into a silent no-op. A thrown error reaches the
          // `formatError` toast below.
          formatted = await formatSqlText(
            source,
            formatDialect,
            settingsStore.editorSettings.sqlFormatter,
            (diagnostic) => {
              formatDiagnostic = diagnostic;
            },
            formatterOwner,
          );
        }
      }
    }
    if (view.value !== currentView || currentView.state !== originalState || currentView.state.sliceDoc(from, to) !== source) {
      return;
    }
    if (formatDiagnostic === "custom-rules-fallback") toast(t("settings.sqlFormatterFallbackNotice"), 4000);
    if (formatted === source) return;
    // The semantic mapper's contract is SQL-only. Mongo shell, Elasticsearch,
    // JSON, and XML keep the replacement selection behavior used before the
    // SQL caret-preservation fix.
    const replacementSelection = formattedAsSql
      ? settingsStore.editorSettings.sqlFormatter.layoutStyle === "datagrip"
        ? await mapDataGripSelectionUsingWorker(source, formatted, { anchor: selection.anchor - from, head: selection.head - from }, formatDialect, formatterOwner)
        : mapQueryEditorFormatSelection(source, formatted, { anchor: selection.anchor - from, head: selection.head - from }, formatDialect)
      : formatsSelection
        ? { anchor: 0, head: formatted.length }
        : { anchor: formatted.length, head: formatted.length };
    if (view.value !== currentView || currentView.state !== originalState || currentView.state.sliceDoc(from, to) !== source) return;
    currentView.dispatch({
      changes: { from, to, insert: formatted },
      selection: { anchor: from + replacementSelection.anchor, head: from + replacementSelection.head },
    });
  } catch (e: any) {
    const startLine = originalState.doc.lineAt(from);
    const detail = parseSqlFormatError(e, {
      lineOffset: startLine.number - 1,
      firstLineColumnOffset: from - startLine.from,
    });
    emit("formatError", detail.rawMessage, detail);
  }
}

function compressCurrentSql() {
  if (props.readOnly) return;
  const currentView = view.value;
  if (!currentView) return;

  const originalState = currentView.state;
  const selection = originalState.selection.main;
  const compressesSelection = !selection.empty;
  const from = compressesSelection ? selection.from : 0;
  const to = compressesSelection ? selection.to : originalState.doc.length;
  const source = originalState.sliceDoc(from, to);
  if (!source.trim()) return;

  const compressed = compressSqlText(source, props.formatDialect ?? props.dialect ?? "generic");
  if (currentView !== view.value || currentView.state !== originalState || currentView.state.sliceDoc(from, to) !== source) {
    return;
  }
  if (compressed === source) return;
  currentView.dispatch({
    changes: { from, to, insert: compressed },
    selection: compressesSelection ? { anchor: from, head: from + compressed.length } : { anchor: from + compressed.length },
  });
}

/**
 * Toolbar `a`/`A`: re-case only the keywords of the selection, or of the whole
 * document when there is none (issue #11828).
 *
 * The toolbar flips `keywordCase` at the same time, so this must agree with
 * what a later 格式化 would produce for keywords — hence the keyword spans come
 * from sql-formatter's own lexer ({@link loadSqlKeywordSpans}) rather than a
 * word list. When the input cannot be classified the document is left as-is:
 * `convertSqlSelectionCase` remains the explicit "convert everything" command
 * in the context menu.
 */
async function convertCurrentSqlKeywordCase(mode: "upper" | "lower") {
  if (props.readOnly) return;
  // Mongo/Elasticsearch/Redis documents are not SQL. Their text can still look
  // enough like a statement for the lexer to accept it — an ES request line
  // `GET /_search` lexes as `GET` + path — so gate on the tab's real language
  // rather than on whether tokenizing happens to succeed.
  if (queryEditorSelectionLanguage() !== "sql") return;
  const currentView = view.value;
  if (!currentView) return;

  const originalState = currentView.state;
  const selection = originalState.selection.main;
  const convertsSelection = !selection.empty;
  const from = convertsSelection ? selection.from : 0;
  const to = convertsSelection ? selection.to : originalState.doc.length;
  const source = originalState.sliceDoc(from, to);
  if (!source.trim()) return;

  const formatDialect = props.formatDialect ?? props.dialect ?? "generic";
  const spans = await loadSqlKeywordSpans(source, formatDialect);
  // Edit races the await: the user may have typed, or switched tabs, since the
  // request arrived. Re-check everything before dispatching.
  if (!spans || currentView !== view.value || currentView.state !== originalState || originalState.sliceDoc(from, to) !== source) return;

  const converted = applySqlKeywordCase(source, { from: 0, to: source.length }, mode, spans);
  if (converted === source) return;

  currentView.dispatch({
    changes: { from, to, insert: converted },
    selection: convertsSelection ? { anchor: from, head: from + converted.length } : { anchor: from + converted.length },
  });
}

const batchSelection = useQueryEditorBatchSelection({
  view,
  settingsStore,
  markCompletionAccepted: (item) => completion.markCompletionAccepted(item),
  runtime: {
    get completionComp() {
      return codeMirrorRuntime.completionComp;
    },
    get buildSqlCompletionExtension() {
      return codeMirrorRuntime.buildSqlCompletionExtension;
    },
    get codeMirrorCompletionStatus() {
      return codeMirrorRuntime.codeMirrorCompletionStatus;
    },
    get codeMirrorStartCompletion() {
      return codeMirrorRuntime.codeMirrorStartCompletion;
    },
    get codeMirrorCurrentCompletions() {
      return codeMirrorRuntime.codeMirrorCurrentCompletions;
    },
    get codeMirrorSetSelectedCompletion() {
      return codeMirrorRuntime.codeMirrorSetSelectedCompletion;
    },
    get codeMirrorSelectedCompletion() {
      return codeMirrorRuntime.codeMirrorSelectedCompletion;
    },
    get codeMirrorSnippetCompletion() {
      return codeMirrorRuntime.codeMirrorSnippetCompletion;
    },
  },
});
const { cancelBatchColumnSelectionRefresh, finishBatchColumnSelectionDrag, clearBatchColumnSelectionSession, toggleSelectedBatchColumnSelection } = batchSelection;

const completion = useQueryEditorCompletion({
  props,
  view,
  connectionStore,
  settingsStore,
  sqlDriverProfile,
  t,
  metadata: completionMetadata,
  batchSelection,
  isEditorComposing,
  debounceDelayMs: COMPLETION_DEBOUNCE_DELAY_MS,
  triggerDeferDelayMs: COMPLETION_TRIGGER_DEFER_DELAY_MS,
  maxCompletionTables: MAX_COMPLETION_TABLES,
  onDemandTableLimit: PRESTO_ON_DEMAND_TABLE_COMPLETION_LIMIT,
  semanticCompletionEnabled: SEMANTIC_SQL_COMPLETION_ENABLED,
  runtime: {
    get codeMirrorCompletionStatus() {
      return codeMirrorRuntime.codeMirrorCompletionStatus;
    },
    get codeMirrorInsertCompletionText() {
      return codeMirrorRuntime.codeMirrorInsertCompletionText;
    },
    get codeMirrorSnippetCompletion() {
      return codeMirrorRuntime.codeMirrorSnippetCompletion;
    },
    get codeMirrorStartCompletion() {
      return codeMirrorRuntime.codeMirrorStartCompletion;
    },
    get imeCompositionActive() {
      return imeCompositionActive;
    },
  },
});
const { triggerSqlCompletion, shouldTriggerSqlCompletionForPosition, consumeSqlCompletionAutoStartSuppression, scheduleDeferredCompletionTrigger, clearDeferredCompletionTrigger } = completion;

const { editorIndentUnit, handleTab, handleEnter, acceptCompletionOrNextSnippetField, handleSpace, clearPendingCompletionEnter, clearPendingCompletionTab } = useQueryEditorCompletionKeys({
  props,
  settingsStore,
  runtime: codeMirrorRuntime,
  completion,
  batchSelection,
  isEditorComposing,
  retryDelayMs: COMPLETION_TAB_RETRY_DELAY_MS,
  tabMaxWaitMs: COMPLETION_TAB_MAX_WAIT_MS,
  enterMaxWaitMs: COMPLETION_ENTER_MAX_WAIT_MS,
});

function isEditorComposing(currentView: EditorViewType): boolean {
  if (imeCompositionActive) return true;
  // A real key with isComposing=false proves the IME stalled before sending
  // compositionend. Ignore the stale CodeMirror flags until the next
  // compositionstart, otherwise every shortcut stays blocked.
  if (imeCompositionRecovered) return false;
  return currentView.compositionStarted || currentView.composing;
}

function flushImeComposition() {
  const currentView = view.value;
  if (!currentView || !pendingImeModelEmit) return;
  pendingImeModelEmit = false;
  emitModelValue(currentView);
  invalidateSemanticDiagnosticsForDocumentChange();
  scheduleSemanticDiagnostics();
  syncEditorSelectionState(currentView);
  schedulePreviewContextRefresh(currentView);
  emit("selectionChange", selectedSqlFromView(currentView));
  emit("cursorChange", currentView.state.selection.main.head);
  documentState.recordSelection(currentView);
  scheduleDeferredCompletionTrigger(currentView);
}

function defaultKeymapExtension() {
  if (!codeMirrorRuntime.editorViewModule || !codeMirrorRuntime.codeMirrorDefaultKeymap || !codeMirrorRuntime.codeMirrorToggleBlockComment) return [];
  return codeMirrorRuntime.editorViewModule.keymap.of(
    // CodeMirror binds Mod-/ to its generic toggleComment, separately from toggleLineComment.
    defaultKeymapForGlobalShortcuts(codeMirrorRuntime.codeMirrorDefaultKeymap, settingsStore.editorSettings.shortcuts).filter((item) => item.key !== "Mod-/" && item.run !== codeMirrorRuntime.codeMirrorToggleBlockComment && item.run !== codeMirrorRuntime.codeMirrorToggleLineComment),
  );
}

const codeMirrorLifecycle = useQueryEditorCodeMirror({
  editorRef,
  view,
  runtime: codeMirrorRuntime,
  beforeLoad() {
    hoverContent.initializeHighlighter();
  },
  async prepare(modules) {
    const initializedRuntime = modules.runtime;
    const {
      EditorView,
      keymap,
      rectangularSelection,
      hoverTooltip,
      tooltips,
      highlightSpecialChars,
      drawSelection,
      dropCursor,
      crosshairCursor,
      scrollPastEnd,
      ViewPlugin,
      EditorState,
      Prec,
      Transaction,
      completionKeymap,
      history,
      historyKeymap,
      bracketMatching,
      indentOnInput,
      syntaxHighlighting,
      defaultHighlightStyle,
      foldKeymap,
      searchKeymap,
    } = modules;
    const statementBoundariesTrackingPlugin = statementBoundaries.createTrackingPlugin(ViewPlugin);
    objectNavigation.attach();
    const sqlExtensions = configureQueryEditorSqlExtensions({
      props,
      runtime: codeMirrorRuntime,
      modules,
      settingsStore,
      t,
      sqlBehaviorDialect,
      sqlDriverProfile,
      sqlFunctionDatabaseType: () => kingbaseSqlType.value ?? props.databaseType,
      sqlSyntaxDialect,
      sqlStatementParameterOptions,
      queryEditorSelectionLanguage,
      cache: {
        get value() {
          return executableStatementRangeCache;
        },
        set value(value) {
          executableStatementRangeCache = value;
        },
      },
      completion,
      batchSelection,
      diagnostics: { sqlErrorDecorationRange, sqlSemanticDecorationRanges },
      statementBoundaries,
      currentExecutableStatementRange,
      executeSqlStatementFromGutter,
      signatureHelpWindowChars: SQL_SIGNATURE_HELP_WINDOW_CHARS,
      boundedAnalysisEnabled: boundedEditorAnalysisEnabled,
      syntaxParsingEnabled: () => syntaxParsingEnabled.value,
    });
    const bookmarks = createQueryEditorBookmarks({
      modules,
      toggleLabel: () => t("settings.shortcutToggleBookmark"),
    });
    bookmarkShortcuts = bookmarks;
    const objectSourceDiff = createObjectSourceDiffExtension(modules);
    objectSourceDiffHandle = objectSourceDiff;
    const lastEditLocationRuntime = createQueryEditorLastEditLocations({
      modules: { StateField: modules.StateField, StateEffect: modules.StateEffect },
    });
    lastEditLocations = lastEditLocationRuntime;
    const initialSettings = settingsStore.editorSettings;
    const theme = await loadSqlEditorTheme(initialSettings.theme, editorThemeAppearance(), resolveEditorThemeColors(initialSettings), themePalette.value);
    if (initialSettings.vimModeEnabled) {
      await ensureCodeMirrorVim();
    }
    const vimCommands = initialSettings.vimModeEnabled ? await loadVimConfig() : [];
    const { currentStatementFrameExtension, activeLineHighlighter, codeBlockDecorationsExtension } = sqlExtensions.createViewDecorations();
    function updateLargeDocumentMode(currentView: EditorViewType) {
      largeDocumentMode.value = shouldUseQueryEditorLargeDocumentModeForSize(currentView.state.doc.length, currentView.state.doc.lines);
      const parseSyntax = shouldParseQueryEditorSyntax(currentView.state.doc.length);
      if (parseSyntax === syntaxParsingEnabled.value) return;
      syntaxParsingEnabled.value = parseSyntax;
      // An update listener cannot dispatch, so the grammar swap runs right after the current update.
      queueMicrotask(() => {
        if (view.value !== currentView || !codeMirrorRuntime.sqlLanguageComp || !codeMirrorRuntime.buildSqlLanguageExtension) return;
        currentView.dispatch({ effects: codeMirrorRuntime.sqlLanguageComp.reconfigure(codeMirrorRuntime.buildSqlLanguageExtension()) });
      });
    }
    const editorElement = editorRef.value;
    if (!editorElement) return;
    const tooltipParent = editorElement.closest<HTMLElement>("#root")?.querySelector<HTMLElement>("#dbx-query-editor-tooltip-root") ?? editorElement;
    const state = EditorState.create({
      doc: props.modelValue,
      selection: normalizedEditorSelection(props.initialSelection, props.modelValue.length),
      extensions: [
        // Update large-document mode and swap to the stream tokenizer on the very transaction that
        // crosses the budget so Lezer and unbounded extensions never process an oversized paste.
        EditorState.transactionFilter.of((transaction) => {
          if (!transaction.docChanged) return transaction;
          largeDocumentMode.value = shouldUseQueryEditorLargeDocumentModeForSize(transaction.newDoc.length, transaction.newDoc.lines);
          const parseSyntax = shouldParseQueryEditorSyntax(transaction.newDoc.length);
          if (parseSyntax === syntaxParsingEnabled.value) return transaction;
          syntaxParsingEnabled.value = parseSyntax;
          if (!codeMirrorRuntime.sqlLanguageComp || !codeMirrorRuntime.buildSqlLanguageExtension) return transaction;
          return [transaction, { effects: codeMirrorRuntime.sqlLanguageComp.reconfigure(codeMirrorRuntime.buildSqlLanguageExtension()) }];
        }),
        EditorState.transactionFilter.of((transaction) => {
          if (props.hideExecutionControls || settingsStore.editorSettings.executeMode !== "current" || queryEditorSelectionLanguage() !== "sql" || !supportsExecutionTargetPicker(props.databaseType)) return transaction;
          return keepQueryEditorPasteCaretOnLastContentLine(transaction);
        }),
        searchMatchSelection,
        cmSearch({
          top: true,
          createPanel: () => {
            const dom = document.createElement("span");
            dom.style.display = "none";
            return { dom };
          },
          // Center the match instead of the default "nearest" alignment, which
          // often lands the match flush against the viewport edge and makes an
          // immediate drag-select there trigger CodeMirror's edge autoscroll.
          scrollToMatch: (range) => EditorView.scrollIntoView(range, { y: "center" }),
        }),
        // Must update before the run gutter's plugin registers below: each
        // keystroke maps the boundary view to the new doc before any lineMarker
        // callback reads it, otherwise the gutter would trigger a full parse.
        statementBoundariesTrackingPlugin,
        createQueryEditorNativeSelectionGuard(ViewPlugin, { enabled: isTauriRuntime() && isMacOS(), inputHandler: EditorView.inputHandler, finalizeClipboardText: (text) => clipboardLineEndings(text) }),
        createQueryEditorMultilineImeExtension({ EditorView, ViewPlugin, Prec, Transaction }),
        createQueryEditorImeSyllableSpaceGuard(ViewPlugin),
        initializedRuntime.runGutterComp.of(runStatementGutterExtension()),
        objectSourceDiff.extension,
        bookmarks.extension,
        lastEditLocationRuntime.extension,
        initializedRuntime.lineNumbersComp.of(lineNumbersExtension(initialSettings.showLineNumbers)),
        createQueryEditorLineNumberAlignmentExtension(ViewPlugin),
        currentStatementFrameExtension,
        codeBlockDecorationsExtension,
        highlightActiveCursorLineGutter(),
        compilerErrorGutter,
        keepGuttersAttachedDuringSync(ViewPlugin),
        highlightSpecialChars(),
        initializedRuntime.historyResetComp.of(history()),
        createConsistentFoldGutter({
          markerLabels: {
            fold: () => t("editor.contextMenu.toggleFold"),
            unfold: () => t("editor.contextMenu.toggleFold"),
          },
          foldingChanged: (update) => update.transactions.some((transaction) => transaction.effects.some((effect) => !!codeMirrorRuntime.statementBoundariesRefreshEffect && effect.is(codeMirrorRuntime.statementBoundariesRefreshEffect))),
          foldRangeEndingAtLine: (state, from, to) => (settingsStore.editorSettings.showStatementEndFoldMarkers ? statementBoundaries.foldRangeEndingAtLine(state, from, to) : null),
        }),
        createSqlBlockFoldService(() => props.databaseType, statementBoundaries.foldRangeForState),
        drawSelection(),
        editorClipboardLineEndingsExtension(EditorView),
        trimmedSelectionLayer((update) => update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(refreshInsertValueHintsEffect)))),
        selectionMatchOccurrences(),
        dropCursor(),
        props.readOnly ? [] : scrollPastEnd(),
        EditorView.dragMovesSelection.of((event) => !event.ctrlKey && !event.metaKey),
        Prec.highest(EditorView.mouseSelectionStyle.of(createQueryEditorMultiCursorMouseSelection)),
        Prec.highest(
          EditorView.mouseSelectionStyle.of((currentView, event) =>
            createQueryEditorStringMouseSelection(currentView, event, {
              databaseType: props.databaseType,
              dialect: sqlBehaviorDialect(),
              language: queryEditorSelectionLanguage(),
              composing: isEditorComposing(currentView),
              selectStringContent: settingsStore.editorSettings.doubleClickStringSelectionMode !== "word",
            }),
          ),
        ),
        Prec.highest(
          EditorView.mouseSelectionStyle.of((currentView, event) =>
            createQueryEditorParenthesisMouseSelection(currentView, event, {
              databaseType: props.databaseType,
              dialect: sqlBehaviorDialect(),
              language: queryEditorSelectionLanguage(),
              composing: isEditorComposing(currentView),
            }),
          ),
        ),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        crosshairCursor(),
        activeLineHighlighter,
        // Vim must be mounted before DBX/default keymaps so normal-mode keys are handled first.
        initializedRuntime.vimModeComp.of(vimModeExtension(initialSettings.vimModeEnabled)),
        initializedRuntime.defaultKeymapComp.of(defaultKeymapExtension()),
        keymap.of([...searchKeymapWithoutModD(searchKeymap, () => searchPanelRef.value?.recordSearch()), ...historyKeymap, ...foldKeymapWithoutAllBindings(foldKeymap, initializedRuntime.codeMirrorFoldAll, initializedRuntime.codeMirrorUnfoldAll), ...completionKeymap]),
        Prec.highest(keymap.of([{ key: "Space", run: handleSpace }])),
        initializedRuntime.sqlLanguageComp.of(sqlExtensions.buildSqlLanguageExtension()),
        initializedRuntime.sqlSemanticHighlightComp.of(sqlExtensions.buildSqlSemanticHighlightExtension()),
        createSqlUnknownObjectHighlights({
          enabled: SQL_UNKNOWN_OBJECT_HIGHLIGHT_ENABLED,
          load: loadSqlUnknownObjectSpans,
          initialDelayMs: SQL_UNKNOWN_OBJECT_INITIAL_DELAY_MS,
          debounceMs: SQL_UNKNOWN_OBJECT_DEBOUNCE_MS,
        }),
        tooltips({ parent: tooltipParent }),
        initializedRuntime.completionComp.of(sqlExtensions.buildSqlCompletionExtension()),
        sqlCompletionTheme(EditorView),
        initializedRuntime.codeMirrorTheme.of(theme),
        initializedRuntime.closeBracketsComp.of(closeBracketsExtension(initialSettings.autoCloseBrackets)),
        bracketMatching(),
        sqlBeginEndMatching,
        // Fix: intercept quote characters to prevent closeBrackets from
        // producing triple quotes ('''). When the cursor is immediately
        // before an auto-inserted closing quote, just skip past it.
        Prec.highest(
          EditorView.inputHandler.of((view: EditorViewType, _from: number, _to: number, text: string) => {
            if (text !== "'" && text !== '"' && text !== "`") return false;
            const pos = view.state.selection.main.head;
            const nextChar = view.state.doc.sliceString(pos, pos + 1);
            if (nextChar !== text) return false;
            // Only skip when the character ahead matches and it was auto-inserted
            // (i.e. the doc has a matching pair at this position).
            const prevChar = pos > 0 ? view.state.doc.sliceString(pos - 1, pos) : "";
            if (prevChar === text) return false; // already inside a quoted region
            view.dispatch({
              selection: { anchor: pos + 1 },
              scrollIntoView: true,
            });
            return true;
          }),
        ),
        hoverTooltip((currentView, pos) => resolveSqlHoverTooltip(currentView, pos)),
        initializedRuntime.sqlSignatureComp.of(sqlExtensions.buildSqlSignatureExtension()),
        initializedRuntime.diagnosticComp.of(sqlExtensions.buildSqlDiagnosticExtension()),
        createInsertValueHintsExtension({
          isEnabled: () => settingsStore.editorSettings.showInsertValueHints && supportsInsertValueHints(props.databaseType),
          getTableColumns: getInsertValueHintTableColumns,
          requestTableColumns: requestInsertValueHintTableColumns,
          getDialectId: () => resolveSqlDialectId({ databaseType: props.databaseType, dialect: sqlBehaviorDialect() }),
        }),
        initializedRuntime.previewRangeComp.of(sqlExtensions.buildPreviewRangeExtension()),
        sqlExtensions.buildResultSourceRangeExtension(),
        objectNavigation.buildNavigationHoverExtension(),
        Prec.highest(
          keymap.of([
            { key: "'", run: handleSqlSingleQuote },
            { key: "Tab", run: handleTab },
            {
              key: "Escape",
              run: createQueryEditorEscapeHandler({
                clearBatchSelection: clearBatchColumnSelectionSession,
                cancelPendingAcceptance: () => {
                  clearDeferredCompletionTrigger();
                  clearPendingCompletionEnter();
                  clearPendingCompletionTab();
                },
                closeSearch: () => searchPanelRef.value?.closeSearch() ?? false,
                closeCompletion: (currentView) => initializedRuntime.codeMirrorCloseCompletion?.(currentView) ?? false,
              }),
            },
          ]),
        ),
        initializedRuntime.runKeymapComp.of(runKeymapExtension(keymap)),
        Prec.highest(
          EditorView.domEventHandlers({
            keydown(event, currentView) {
              const shortcuts = normalizeShortcutSettings(settingsStore.editorSettings.shortcuts);
              // The configured Quick Open shortcut (Ctrl-P on Windows/Linux)
              // must keep working even while a completion list is open; yield
              // before completion navigation can consume and preventDefault it.
              if (matchesShortcut(event, shortcuts.quickOpen)) return false;
              if (handleQueryEditorCompletionNavigation(currentView, event, initializedRuntime.codeMirrorMoveCompletionSelection, shortcuts)) return true;
              if (matchesShortcut(event, shortcuts.selectLineEnds)) {
                event.preventDefault();
                return selectLineEnds(currentView);
              }
              return runQueryEditorAltExtendSelection(event, shortcuts.extendSelection, currentView, extendQueryEditorSelectionForView);
            },
          }),
        ),
        initializedRuntime.wordWrapComp.of(props.forceWordWrap || initialSettings.wordWrap ? EditorView.lineWrapping : []),
        initializedRuntime.showWhitespaceComp.of(showWhitespaceExtension(initialSettings.showWhitespace)),
        initializedRuntime.readOnlyComp.of(readOnlyExtensions(EditorView)),
        initializedRuntime.indentComp.of(indentExtension()),
        // Alt+drag belongs exclusively to rectangular selection. Registering the
        // same gesture as an added cursor preserves the previous cursor.
        rectangularSelection({
          eventFilter: startsQueryEditorRectangularSelection,
        }),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged && bookmarkShortcuts?.changed(update)) documentState.recordBookmarks(update.view);
          if (!update.docChanged && props.rememberFolds && foldedRanges(update.startState) !== foldedRanges(update.state)) documentState.recordFolds(update.view);
          if (update.focusChanged && update.view.hasFocus) {
            rememberFocusedQueryEditorView(update.view);
          }
          if (update.docChanged) {
            recordSqlDocumentChange(update.startState.doc, update.state.doc, update.changes);
            completion.invalidateRequests();
            updateLargeDocumentMode(update.view);
            searchPanelRef.value?.scheduleDocumentSearchUpdate();
            if (isEditorComposing(update.view)) {
              pendingImeModelEmit = true;
            } else {
              emitModelValue(update.view);
              invalidateSemanticDiagnosticsForDocumentChange();
              scheduleSemanticDiagnostics();
              let insertedLength = 0;
              let removedLength = 0;
              update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
                insertedLength += inserted.length;
                removedLength += toA - fromA;
              });
              const isRefactorRename = update.transactions.some((tr) => tr.isUserEvent("refactor.renameAlias"));
              const suppressCompletionAutoStart = consumeSqlCompletionAutoStartSuppression() || isRefactorRename;
              if (!suppressCompletionAutoStart && insertedLength <= QUERY_EDITOR_DEFERRED_COMPLETION_MAX_EDIT_CHARS && removedLength <= QUERY_EDITOR_DEFERRED_COMPLETION_MAX_EDIT_CHARS) {
                let insertedText = "";
                let removedText = "";
                update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
                  insertedText += inserted.toString();
                  removedText += update.startState.doc.sliceString(fromA, toA);
                });
                // The recase transaction replaces a word even though the user typed only Space.
                const recasedOnSpace = update.transactions.every((tr) => !tr.docChanged || tr.annotation(keywordRecasedOnSpace));
                const confirmedSqlServerKeyword = recasedOnSpace && props.databaseType === "sqlserver" && settingsStore.editorSettings.sqlServerSpaceConfirmsCompletion;
                scheduleDeferredCompletionTrigger(update.view, recasedOnSpace ? " " : insertedText, removedText, confirmedSqlServerKeyword);
              }
            }
            if (update.transactions.some((tr) => tr.isUserEvent("input.paste"))) {
              const previousSelection = update.startState.selection.main;
              if (previousSelection.from === 0 && previousSelection.to === update.startState.doc.length) revealShortPastedDocument(update.view);
              resyncCaretAfterPaste(update.view);
            }
          }
          if (update.selectionSet || update.docChanged) {
            syncEditorSelectionState(update.view);
            schedulePreviewContextRefresh(update.view);
            emit("selectionChange", selectedSql.value);
            emit("cursorChange", update.state.selection.main.head);
            documentState.recordSelection(update.view);
          }
          // Clear activeCompletionOrigin when the completion session ends.
          if (initializedRuntime.codeMirrorCompletionStatus) {
            const status = initializedRuntime.codeMirrorCompletionStatus(update.state) ?? null;
            if (status === null) {
              completion.activeOrigin = null;
              clearBatchColumnSelectionSession();
            }
          }
        }),
        initializedRuntime.fontThemeComp.of(
          editorFontTheme(EditorView, liveFontSize.value, initialSettings.fontFamily, {
            fixedHeight: true,
            scrollable: true,
          }),
        ),
        EditorView.domEventHandlers({
          paste(event, currentView) {
            if (tryRestoreSqlFromSourcePaste(event, currentView)) return true;
            return recoverLargeTauriPaste(event, currentView);
          },
          dragover(event) {
            if (props.readOnly || !hasDroppedTableReference(event)) {
              hideQueryEditorDropCaret();
              return false;
            }
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
            showQueryEditorDropCaretAt(event.clientX, event.clientY);
            return true;
          },
          dragleave() {
            hideQueryEditorDropCaret();
            return false;
          },
          drop(event, currentView) {
            hideQueryEditorDropCaret();
            return insertDroppedTableReference(currentView, event);
          },
          blur(_event, currentView) {
            clearDeferredCompletionTrigger();
            imeCompositionActive = false;
            imeCompositionRecovered = false;
            // Focus moving to the sidebar or toolbar is when the tab's selection is read (locate at cursor).
            documentState.commitSelection(currentView);
            return false;
          },
          compositionstart() {
            imeCompositionActive = true;
            imeCompositionRecovered = false;
            completion.invalidateRequests();
            return false;
          },
          compositionend() {
            imeCompositionActive = false;
            imeCompositionRecovered = false;
            window.setTimeout(flushImeComposition, 0);
            return false;
          },
          [DBX_VIM_SAVE_EVENT]() {
            emit("save");
            return true;
          },
          [DBX_VIM_ACTION_EVENT](event: Event, currentView: EditorViewType) {
            return handleVimDbxAction(event, currentView);
          },
          wheel(event) {
            if (isGestureZooming.value) {
              if (event.ctrlKey || event.metaKey) {
                event.preventDefault();
                return true;
              }
              return false;
            }
            const next = wheelZoom.nextFontSize(liveFontSize.value, event);
            if (next === null) return false;
            event.preventDefault();
            applyLiveFontSize(next);
            scheduleFontSizeCommit(next);
            return true;
          },
          mousemove: (event: MouseEvent) => {
            const currentView = view.value;
            if (!currentView) return false;
            updateTableNavigationHover(currentView, event);
            return false;
          },
          mouseleave: () => {
            clearTableNavigationHover();
            return false;
          },
          mousedown: onEditorMouseDown,
        }),
      ],
    });
    return {
      state,
      parent: editorElement,
      dispatchTransactions(transactions, currentView) {
        // History commands can skip state filters. Check before applying any
        // part of the batch so a rejected edit cannot also advance history.
        if (!documentState.isSyncingDocument() && transactions.some((tr) => tr.docChanged && tr.startState.readOnly)) return;
        for (const transaction of transactions) recordSqlRegionDocumentChange(transaction);
        currentView.update(transactions);
      },
      onReady() {
        if (!view.value) return;
        documentState.initializeDocument();
        if (initialSettings.vimModeEnabled) applyVimConfigToCurrentEditor(vimCommands);
        syncQueryEditorInsertContext(view.value);
        batchSelection.attach(view.value, tooltipParent);
        postCompositionKeyGuardCleanup = postCompositionKeyGuard.attach(view.value.contentDOM);
        registerEditorScrollbarPointerGuard(view.value);
        // `clipboardLineEndings` is what the editor registers as its
        // `clipboardOutputFilter`; the drag park needs it for the same reason
        // the context-menu park does, so a Cmd+C during a long drag is byte
        // identical to one taken with the selection live. It is resolved when
        // such a copy happens rather than here, because that is the only moment
        // the normalizer is used.
        registerEditorNativeSelectionDragGuard(view.value, { finalizeClipboardText: (text) => clipboardLineEndings(text) });
        // The same park, held for the length of a scroll burst: scrolling a
        // long selection costs macOS 26/27 the same per-run serialization on
        // every scroll event that a drag pays per pointer move.
        registerEditorNativeSelectionScrollGuard(view.value, { finalizeClipboardText: (text) => clipboardLineEndings(text) });
        view.value.scrollDOM.addEventListener("scroll", scheduleEditorViewportEmit, {
          passive: true,
        });
        const scrollDOM = view.value.scrollDOM;
        const onEditorScroll = () => {
          if (contextMenuOpen.value) {
            contextMenuOpen.value = false;
          }
        };
        scrollDOM.addEventListener("scroll", onEditorScroll);
        contextMenuPointerCleanup = () => {
          scrollDOM.removeEventListener("scroll", onEditorScroll);
          contextMenuPointerCleanup = null;
        };
        documentState.restoreBookmarks();
        restoreEditorSelection(props.initialSelection, !props.initialViewport);
        documentState.restoreFolds();
        restoreEditorViewport();
        performEditorReveal();
        if (boundedEditorAnalysisEnabled()) {
          syncEditorSelectionState(view.value);
          schedulePreviewContextRefresh(view.value);
        } else {
          syncContextMenuState(view.value);
        }
        emit("previewChangesAvailable", !!previewContextSql.value);
        syncEditorFontCssVars(liveFontSize.value, initialSettings.fontFamily);
        syncEditorDiagnosticCssVars();
        registerTableReferenceDropListener();
        scheduleSemanticDiagnostics();
        if (props.autoFocus) {
          // Query tabs opt in; shared editor instances must preserve the surrounding UI focus.
          nextTick(() => {
            requestAnimationFrame(() => {
              if (shouldFocusQueryEditorOnMount()) focusEditorView(view.value);
            });
          });
        }
        void nextTick(async () => {
          if (!view.value || !initializedRuntime.codeMirrorTheme) return;
          const settings = settingsStore.editorSettings;
          const themeColors = resolveEditorThemeColors(settings);
          const themeExt = await loadSqlEditorTheme(settings.theme, editorThemeAppearance(), themeColors, themePalette.value);
          view.value.dispatch({
            effects: [initializedRuntime.codeMirrorTheme.reconfigure(themeExt)],
          });
        });
      },
    };
  },
});
onMounted(codeMirrorLifecycle.initialize);

// When completionTriggerMode changes, close any open typing session
// that would no longer be allowed under the new mode.
watch(
  () => settingsStore.editorSettings.completionTriggerMode,
  async (newMode) => {
    if (!view.value || !codeMirrorRuntime.codeMirrorCompletionStatus || !codeMirrorRuntime.codeMirrorCloseCompletion) return;
    const status = codeMirrorRuntime.codeMirrorCompletionStatus(view.value.state);
    if (!status || completion.activeOrigin !== "typing") return;
    // If switching to manual, close all typing sessions.
    if (newMode === "manual") {
      codeMirrorRuntime.codeMirrorCloseCompletion(view.value);
      return;
    }
    // For other mode changes, re-evaluate the policy.
    // If the current position would not trigger under the new mode, close.
    const currentView = view.value;
    const doc = currentView.state.doc;
    const position = currentView.state.selection.main.head;
    if (!(await shouldTriggerSqlCompletionForPosition(sqlDocumentText(doc), position))) {
      if (view.value === currentView && currentView.state.doc === doc && currentView.state.selection.main.head === position && settingsStore.editorSettings.completionTriggerMode === newMode) codeMirrorRuntime.codeMirrorCloseCompletion(currentView);
    }
  },
);

const documentState = useQueryEditorDocumentState({
  isEditorComposing,
  props,
  view,
  previewContextSql,
  emit,
  scheduleSemanticDiagnostics,
  clearScheduledPreviewContextRefresh,
  syncContextMenuState,
  applyEditorAppearance,
  applyEditorShortcutKeymaps,
  applyEditorIndentExtension,
  applyEditorCompletionExtension,
  invalidateSemanticDiagnosticsForDocumentChange,
  currentEditorDocText,
  scheduleDocumentSearchUpdate: () => searchPanelRef.value?.scheduleDocumentSearchUpdate(),
  runtime: {
    get historyResetComp() {
      return codeMirrorRuntime.historyResetComp;
    },
    get codeMirrorHistory() {
      return codeMirrorRuntime.codeMirrorHistory;
    },
    get codeMirrorEditorSelection() {
      return codeMirrorRuntime.codeMirrorEditorSelection;
    },
    get editorIsActive() {
      return editorIsActive;
    },
  },
});
const { normalizedEditorSelection, restoreEditorSelection, performEditorReveal, restoreEditorFocus, scheduleEditorViewportEmit, restoreEditorViewport } = documentState;

// The editor component is reused across tabs, so a tab switch can change the
// connection/database without remounting it.
watch([() => props.connectionId, () => props.database, () => props.catalog, () => props.clientSessionId], () => warmActiveTabConnection());

watch(
  () => [props.connectionId, props.database, props.schema, props.databaseType] as const,
  () => syncQueryEditorInsertContext(),
);

// Restored tabs mount before their connection is established, so the warm-up
// above is skipped and never retried when connecting finishes later.
watch(
  () => (props.connectionId ? connectionStore.connectedIds.has(props.connectionId) : false),
  (connected) => {
    if (!connected) return;
    warmActiveTabConnection();
    // The setup-time prefetch ran while the tab's connection was still down and
    // failed silently; retry now that connecting succeeded so the first
    // keystroke sees warm table metadata instead of an empty local index.
    prefetchCompletionTablesIfEnabled();
  },
);

// A content-search jump. Fires on id change (a new or reused tab, or a repeat
// click on the same result), and on mount when the request is already pending.
watch(
  () => props.revealRequest?.id,
  (id, previousId) => {
    if (!id || id === previousId) return;
    void nextTick(() => performEditorReveal());
  },
  { flush: "post" },
);

watch(
  () => props.formatRequestId,
  (val) => {
    if (val && val > lastHandledFormatRequestId) {
      lastHandledFormatRequestId = val;
      if (props.formatRequestMode === "local") openLocalFormatter();
      else formatCurrentSql();
    }
  },
);

watch(
  () => props.compressRequestId,
  (val) => {
    if (val && val > lastHandledCompressRequestId) {
      lastHandledCompressRequestId = val;
      compressCurrentSql();
    }
  },
);

watch(
  () => props.keywordCaseRequestId,
  (val) => {
    if (!val || val <= lastHandledKeywordCaseRequestId) return;
    lastHandledKeywordCaseRequestId = val;
    // The direction travels with the request: the id alone says "a click
    // happened", but the mode is what the toggle switched to, and reading it
    // back from settings could race a second click.
    const mode = props.keywordCaseRequestMode;
    if (mode) void convertCurrentSqlKeywordCase(mode);
  },
);

watch([() => props.executionError, () => props.executionErrorSql, () => props.executionErrorResult], () => {
  reconfigureDiagnostics();
});

// The parent recomputes the markers from the tab SQL, so every keystroke hands
// down a fresh (almost always empty) array. Dispatching it anyway cost a whole
// extra editor update per keystroke; the gutter field already clears itself on
// every edit, so only a set that differs from what the field holds is sent.
let dispatchedStatementExecutionMarkers: { doc: Text; markers: StatementExecutionMarker[] } | null = null;
watch(
  () => props.statementExecutionMarkers ?? [],
  (markers) => {
    const currentView = view.value;
    if (!currentView || !codeMirrorRuntime.setStatementExecutionMarkersEffect) return;
    const dispatched = dispatchedStatementExecutionMarkers;
    // After an edit the field is empty again, whatever was dispatched before it.
    const held = dispatched && dispatched.doc === currentView.state.doc ? dispatched.markers : [];
    if (sameStatementExecutionMarkers(held, markers)) return;
    currentView.dispatch({
      effects: codeMirrorRuntime.setStatementExecutionMarkersEffect.of(markers),
    });
    dispatchedStatementExecutionMarkers = { doc: currentView.state.doc, markers: markers.map((marker) => ({ ...marker })) };
  },
  { deep: true },
);

function prefetchCompletionTablesIfEnabled() {
  if (props.prefetchCompletion) void completionMetadata.prefetchCompletionTables();
}

watch([() => props.connectionId, () => props.database, () => props.catalog, () => props.schema], () => {
  completion.invalidateRequests();
  refreshCompletionCache();
  prefetchCompletionTablesIfEnabled();
  setSemanticDiagnostics([]);
  scheduleSemanticDiagnostics();
});

watch(
  () => completionMetadata.invalidated,
  (invalidated) => {
    if (!invalidated) return;
    completion.invalidateRequests();
    refreshCompletionCache();
    setSemanticDiagnostics([]);
    scheduleSemanticDiagnostics();
  },
);

prefetchCompletionTablesIfEnabled();

watch([() => props.clientSessionId, () => props.completionContextVersion, () => props.connectionId && connectionStore.getConfig(props.connectionId)?.username], () => {
  completion.invalidateRequests();
  refreshCompletionCache();
  setSemanticDiagnostics([]);
  scheduleSemanticDiagnostics();
});

watch(
  [() => props.connectionId, () => props.database, () => props.schema, () => props.catalog, () => props.clientSessionId, () => props.completionContextVersion, () => !!props.connectionId && connectionStore.connectedIds.has(props.connectionId)],
  () => {
    const { sqlSignatureComp, buildSqlSignatureExtension } = codeMirrorRuntime;
    if (view.value && sqlSignatureComp && buildSqlSignatureExtension) {
      view.value.dispatch({ effects: sqlSignatureComp.reconfigure(buildSqlSignatureExtension()) });
    }
  },
  { flush: "post" },
);

watch(
  [() => props.tabId, () => props.databaseType, () => props.dialect, () => props.syntaxDialect, sqlSyntaxDialect, () => props.mongoQueryLanguage, sqlDriverProfile, () => kingbaseConfig.value?.database_info?.compatibilityMode, () => JSON.stringify(sqlStatementParameterOptions())],
  () => {
    completion.invalidateRequests();
    refreshCompletionCache();
    setSemanticDiagnostics([]);
    executableStatementRangeCache = null;
    statementBoundaries.invalidate();
    if (!view.value || !codeMirrorRuntime.sqlLanguageComp || !codeMirrorRuntime.buildSqlLanguageExtension || !codeMirrorRuntime.sqlSemanticHighlightComp || !codeMirrorRuntime.buildSqlSemanticHighlightExtension || !codeMirrorRuntime.sqlSignatureComp || !codeMirrorRuntime.buildSqlSignatureExtension)
      return;
    largeDocumentMode.value = shouldUseQueryEditorLargeDocumentModeForSize(view.value.state.doc.length, view.value.state.doc.lines);
    syntaxParsingEnabled.value = shouldParseQueryEditorSyntax(view.value.state.doc.length);
    // Signature tooltips depend on the external dialect, so refresh them even when the document and selection stay unchanged.
    view.value.dispatch({
      effects: [
        codeMirrorRuntime.sqlLanguageComp.reconfigure(codeMirrorRuntime.buildSqlLanguageExtension()),
        codeMirrorRuntime.sqlSemanticHighlightComp.reconfigure(codeMirrorRuntime.buildSqlSemanticHighlightExtension()),
        codeMirrorRuntime.sqlSignatureComp.reconfigure(codeMirrorRuntime.buildSqlSignatureExtension()),
        refreshSqlUnknownObjectHighlights.of(null),
      ],
    });
    applyEditorCompletionExtension();
    scheduleSemanticDiagnostics(0);
  },
  { flush: "post" },
);

// openGauss compatibility mode is loaded asynchronously from the backend into a
// dedicated store map (not the sidebar tree). A restored tab may open before the
// map is warm; when the mode arrives, re-derive statement boundaries and
// diagnostics so package DDL is parsed with the correct PL/SQL rules.
watch(
  () => (props.databaseType === "opengauss" ? connectionStore.databaseCompatibilityMode(props.connectionId, props.database) : undefined),
  (now, before) => {
    if (now === before) return;
    executableStatementRangeCache = null;
    statementBoundaries.invalidate();
    if (props.databaseType !== "opengauss") return;
    if (!view.value) return;
    refreshCompletionCache();
    setSemanticDiagnostics([]);
    scheduleSemanticDiagnostics(0);
  },
);

watch(
  [view, () => props.tabId, () => props.readOnly],
  () => {
    if (!view.value || !codeMirrorRuntime.readOnlyComp || !codeMirrorRuntime.editorViewModule) return;
    view.value.dispatch({
      effects: codeMirrorRuntime.readOnlyComp.reconfigure(readOnlyExtensions(codeMirrorRuntime.editorViewModule.EditorView)),
    });
  },
  // Reapply after per-tab cached EditorState restoration, even when the prop stays unchanged.
  { flush: "post" },
);

watch(
  () => props.forceWordWrap,
  () => {
    if (!view.value || !codeMirrorRuntime.wordWrapComp) return;
    view.value.dispatch({
      effects: codeMirrorRuntime.wordWrapComp.reconfigure(wordWrapExtension()),
    });
  },
);

// Reactively apply editor settings changes. Also called after restoring a
// cached per-tab state, whose compartments predate any settings changed while
// another tab was active.
async function applyEditorAppearance() {
  const ss = queryEditorAppearanceSettings.value;
  if (
    !view.value ||
    !codeMirrorRuntime.codeMirrorTheme ||
    !codeMirrorRuntime.fontThemeComp ||
    !codeMirrorRuntime.wordWrapComp ||
    !codeMirrorRuntime.lineNumbersComp ||
    !codeMirrorRuntime.vimModeComp ||
    !codeMirrorRuntime.closeBracketsComp ||
    !codeMirrorRuntime.runGutterComp ||
    !codeMirrorRuntime.runKeymapComp ||
    !codeMirrorRuntime.editorViewModule
  ) {
    return;
  }
  if (!isGestureZooming.value && !zoomCommitScheduler.hasPendingCommit() && liveFontSize.value !== ss.fontSize) {
    liveFontSize.value = ss.fontSize;
    wheelZoom.rebase();
  }
  syncEditorFontCssVars(liveFontSize.value, ss.fontFamily);
  syncEditorDiagnosticCssVars();
  const themeColors = resolveEditorThemeColors(ss);
  const [themeExt, , vimCommands] = await Promise.all([loadSqlEditorTheme(ss.theme, editorThemeAppearance(), themeColors, themePalette.value), ss.vimModeEnabled ? ensureCodeMirrorVim() : Promise.resolve(false), ss.vimModeEnabled ? loadVimConfig() : Promise.resolve([])]);
  if (
    !view.value ||
    !codeMirrorRuntime.codeMirrorTheme ||
    !codeMirrorRuntime.wordWrapComp ||
    !codeMirrorRuntime.lineNumbersComp ||
    !codeMirrorRuntime.vimModeComp ||
    !codeMirrorRuntime.closeBracketsComp ||
    !codeMirrorRuntime.runGutterComp ||
    !codeMirrorRuntime.runKeymapComp ||
    !codeMirrorRuntime.editorViewModule
  ) {
    return;
  }
  view.value.dispatch({
    effects: [
      codeMirrorRuntime.codeMirrorTheme.reconfigure(themeExt),
      codeMirrorRuntime.wordWrapComp.reconfigure(props.forceWordWrap || ss.wordWrap ? codeMirrorRuntime.editorViewModule.EditorView.lineWrapping : []),
      ...(codeMirrorRuntime.showWhitespaceComp ? [codeMirrorRuntime.showWhitespaceComp.reconfigure(showWhitespaceExtension(ss.showWhitespace))] : []),
      codeMirrorRuntime.lineNumbersComp.reconfigure(lineNumbersExtension(ss.showLineNumbers)),
      codeMirrorRuntime.vimModeComp.reconfigure(vimModeExtension(settingsStore.editorSettings.vimModeEnabled)),
      codeMirrorRuntime.closeBracketsComp.reconfigure(closeBracketsExtension(settingsStore.editorSettings.autoCloseBrackets)),
      codeMirrorRuntime.runGutterComp.reconfigure(runStatementGutterExtension()),
      codeMirrorRuntime.runKeymapComp.reconfigure(runKeymapExtension(codeMirrorRuntime.editorViewModule.keymap)),
    ],
  });
  if (ss.vimModeEnabled) applyVimConfigToCurrentEditor(vimCommands);
  else vimConfigApplied = false;
}

watch(
  [queryEditorAppearanceSettings, () => isDark.value, () => themePalette.value, editorThemeAppearance],
  () => {
    void applyEditorAppearance();
  },
  { deep: true },
);

watch(
  () => settingsStore.editorSettings.sqlLineHeight,
  () => view.value?.requestMeasure(),
  { flush: "post" },
);

// Re-sync shortcut-driven keymap compartments; shared with per-tab state restore.
function applyEditorShortcutKeymaps() {
  if (!view.value || !codeMirrorRuntime.editorViewModule) return;
  const effects = [];
  if (codeMirrorRuntime.defaultKeymapComp) {
    effects.push(codeMirrorRuntime.defaultKeymapComp.reconfigure(defaultKeymapExtension()));
  }
  if (codeMirrorRuntime.runKeymapComp) {
    effects.push(codeMirrorRuntime.runKeymapComp.reconfigure(runKeymapExtension(codeMirrorRuntime.editorViewModule.keymap)));
  }
  if (effects.length > 0) {
    view.value.dispatch({ effects });
  }
}

watch(
  () => [settingsStore.editorSettings.shortcuts, settingsStore.editorSettings.sqlShortcuts],
  () => {
    applyEditorShortcutKeymaps();
  },
  { deep: true },
);

// Re-sync the indent compartment; shared with per-tab state restore.
function applyEditorIndentExtension() {
  if (!view.value || !codeMirrorRuntime.indentComp) return;
  view.value.dispatch({ effects: codeMirrorRuntime.indentComp.reconfigure(indentExtension()) });
}

watch(
  () => [settingsStore.editorSettings.sqlFormatter.tabWidth, settingsStore.editorSettings.sqlFormatter.useTabs],
  () => {
    applyEditorIndentExtension();
  },
);

// Re-sync the completion compartment; shared with per-tab state restore.
function applyEditorCompletionExtension() {
  completion.invalidateRequests();
  if (!view.value || !codeMirrorRuntime.completionComp || !codeMirrorRuntime.buildSqlCompletionExtension) return;
  view.value.dispatch({
    effects: codeMirrorRuntime.completionComp.reconfigure(codeMirrorRuntime.buildSqlCompletionExtension()),
  });
  if (codeMirrorRuntime.codeMirrorCompletionStatus?.(view.value.state) === "active") {
    codeMirrorRuntime.codeMirrorStartCompletion?.(view.value);
  }
}

watch(
  () => [settingsStore.editorSettings.snippets, settingsStore.editorSettings.sortCompletionColumnsAlphabetically, settingsStore.editorSettings.selectFirstCompletionOnOpen, settingsStore.editorSettings.completionAutoActivationDelayMs],
  () => {
    applyEditorCompletionExtension();
  },
  { deep: true },
);

watch(
  () => settingsStore.editorSettings.sqlSemanticDiagnosticsMode,
  () => {
    if (props.databaseType === "redis" || props.databaseType === "mongodb" || props.databaseType === "victoriametrics") return;
    clearScheduledSemanticDiagnostics();
    setSemanticDiagnostics([]);
    if (!shouldSkipSqlSemanticDiagnostics()) scheduleSemanticDiagnostics(0);
  },
);

watch(
  () => settingsStore.editorSettings.showStatementEndFoldMarkers,
  () => {
    const refresh = codeMirrorRuntime.statementBoundariesRefreshEffect;
    if (refresh) view.value?.dispatch({ effects: refresh.of(null) });
  },
);

watch(
  () => settingsStore.editorSettings.showInsertValueHints,
  () => {
    if (view.value) requestInsertValueHintsRefresh(view.value);
  },
);

function pauseQueryEditorBackgroundWork() {
  finishBatchColumnSelectionDrag(false);
  cancelBatchColumnSelectionRefresh();
  documentState.flushBeforeDeactivation();
  clearTableNavigationHover();
  clearPendingCompletionEnter();
  clearPendingCompletionTab();
  clearDeferredCompletionTrigger();
  clearScheduledPreviewContextRefresh();
  executionViewportOwnership.reset();
  editorIsActive = false;
  clearScheduledSemanticDiagnostics();
  completion.invalidateRequests();
  unregisterTableReferenceDropListener();
  completionMetadata.disposeCompletionAnalysis();
  statementBoundaries.clear();
}

function resumeQueryEditorBackgroundWork() {
  editorIsActive = true;
  registerTableReferenceDropListener();
  scheduleSemanticDiagnostics();
  view.value?.dispatch({ effects: [refreshSqlUnknownObjectHighlights.of(null)] });
  // Warm the database driver/pool while the user is still reading or typing, so
  // the first Run does not pay pool creation or external-driver startup.
  warmActiveTabConnection();
  if (view.value) schedulePreviewContextRefresh(view.value);
  if (props.initialSelection !== undefined) {
    restoreEditorSelection(props.initialSelection, !props.initialViewport);
  }
  restoreEditorFocus();
  restoreEditorViewport();
}

function warmActiveTabConnection() {
  if (!props.connectionId) return;
  connectionStore.warmConnection(props.connectionId, {
    database: props.database,
    catalog: props.catalog,
    clientSessionId: props.clientSessionId,
  });
}

onActivated(resumeQueryEditorBackgroundWork);

onDeactivated(pauseQueryEditorBackgroundWork);

onMounted(() => {
  if (typeof window === "undefined") return;
  window.addEventListener("keydown", wheelZoom.recordModifiers, true);
  window.addEventListener("keyup", wheelZoom.recordModifiers, true);
  window.addEventListener("blur", wheelZoom.reset);
  documentState.attach();
  warmActiveTabConnection();
});

watch(
  () => [view.value, props.diffBaseline] as const,
  () => {
    applyObjectSourceDiffMarkersNow();
  },
  { flush: "post" },
);

watch(
  () => props.modelValue,
  () => {
    if (props.diffBaseline !== undefined) scheduleObjectSourceDiffMarkers();
  },
);

onBeforeUnmount(() => {
  clearObjectSourceDiffTimer();
  window.removeEventListener("keydown", wheelZoom.recordModifiers, true);
  window.removeEventListener("keyup", wheelZoom.recordModifiers, true);
  window.removeEventListener("blur", wheelZoom.reset);
  pauseQueryEditorBackgroundWork();
  documentState.dispose();
  pointerInteractions.dispose();
  objectNavigation.dispose();
  contextMenuPointerCleanup?.();
  releaseParkedNativeSelection();
  postCompositionKeyGuardCleanup?.();
  postCompositionKeyGuardCleanup = null;
  batchSelection.dispose();
  zoomCommitScheduler.dispose();
  if (view.value) {
    unregisterQueryEditorInsertContext(view.value);
    clearRememberedFocusedQueryEditorView(view.value);
  }
  codeMirrorLifecycle.dispose();
});

function openSearch(): boolean {
  return searchPanelRef.value?.openSearch() ?? false;
}

function openGotoLine(): boolean {
  return gotoLinePanelRef.value?.openGotoLine() ?? false;
}

function openRenameAlias(target?: SqlAliasRenameSession | null): boolean {
  if (props.readOnly || queryEditorSelectionLanguage() !== "sql") return false;
  const currentView = view.value;
  if (!currentView) return false;
  const session = target === undefined ? renameAliasSessionForView(currentView) : target;
  if (!session) {
    toast(t("editor.renameAlias.unavailable"), 2500);
    return true;
  }
  return renameAliasPanelRef.value?.openRenameAlias(session) ?? false;
}

function openReplace(): boolean {
  if (props.readOnly) return false;
  return searchPanelRef.value?.openReplace() ?? false;
}

let executionDocument: import("@codemirror/state").Text | undefined;

function scrollCursorIntoView(errorOffset?: number) {
  if (errorOffset !== undefined) {
    const canLocate = executionViewportOwnership.consumeErrorCompletion();
    if (canLocate && editorIsActive && view.value?.state.doc === executionDocument) focusErrorPosition(errorOffset);
    executionDocument = undefined;
    return;
  }
  const preserveViewport = executionViewportOwnership.consumeCompletionPreservation();
  const currentView = view.value;
  if (!currentView || !codeMirrorRuntime.editorViewModule || !editorIsActive || preserveViewport) return;
  const pos = currentView.state.selection.main.head;
  if (isQueryEditorPositionVisible(pos, currentView.visibleRanges, currentView.viewport)) return;
  // Use "center" rather than "nearest": by the time this runs, the results pane has already
  // opened/resized and shrunk the editor viewport, so the cursor's old position is often no
  // longer visible. "nearest" then pins it right at the new viewport's edge (Fixes #5281: in a
  // long multi-statement file, the just-executed statement lands flush against the results pane
  // divider), which is exactly where it's hardest to see and re-click. Centering keeps it
  // comfortably visible so the user doesn't have to scroll to find/re-run it.
  currentView.dispatch({
    effects: codeMirrorRuntime.editorViewModule.EditorView.scrollIntoView(pos, { y: "center" }),
  });
}

function beginExecutionViewportTracking() {
  // Snapshot visibility while the viewport still has its pre-execution size:
  // once the results pane opens it shrinks the editor, and a cursor that was
  // visible before execution must not be scrolled away by the shrink (#10480).
  const currentView = view.value;
  const cursorVisible = currentView ? isQueryEditorPositionVisible(currentView.state.selection.main.head, currentView.visibleRanges, currentView.viewport) : false;
  executionDocument = currentView?.state.doc;
  executionViewportOwnership.beginExecution(cursorVisible);
}

function recordExecutionViewportInteraction() {
  executionViewportOwnership.recordUserInteraction();
}

function dismissHoverTooltip() {
  if (!view.value || !codeMirrorRuntime.hoverCloseEffect) return;
  view.value.dispatch({ effects: codeMirrorRuntime.hoverCloseEffect });
}

function acceptGutterExecutionViewport(requestId: number) {
  return executionViewportOwnership.acceptRequest(requestId);
}

function cancelGutterExecutionViewport(requestId: number) {
  return executionViewportOwnership.cancelPendingRequest(requestId);
}

function toggleFold(): boolean {
  if (!view.value) return false;
  return codeMirrorRuntime.codeMirrorToggleFold?.(view.value) ?? false;
}

function toggleLineComment(): boolean {
  const currentView = view.value;
  if (!currentView || props.readOnly) return false;
  const handled = codeMirrorRuntime.codeMirrorToggleLineComment?.(currentView) ?? false;
  if (handled) currentView.focus();
  return handled;
}

function undo(): boolean {
  const currentView = view.value;
  if (!currentView || props.readOnly) return false;
  const handled = codeMirrorRuntime.codeMirrorUndo?.(currentView) ?? false;
  if (handled) currentView.focus();
  return handled;
}

function redo(): boolean {
  const currentView = view.value;
  if (!currentView || props.readOnly) return false;
  const handled = codeMirrorRuntime.codeMirrorRedo?.(currentView) ?? false;
  if (handled) currentView.focus();
  return handled;
}

function toggleLineCommentAndAdvance(currentView: EditorViewType): boolean {
  const { doc, selection } = currentView.state;
  if (!codeMirrorRuntime.codeMirrorToggleLineComment?.(currentView)) return false;
  if (selection.ranges.length !== 1 || !selection.main.empty) return true;
  const line = doc.lineAt(selection.main.head);
  if (line.number === doc.lines) return true;
  const nextLine = currentView.state.doc.line(line.number + 1);
  const column = selection.main.head - line.from;
  currentView.dispatch({
    selection: { anchor: Math.min(nextLine.from + column, nextLine.to) },
    scrollIntoView: true,
  });
  return true;
}

function foldAllForView(currentView: EditorViewType): boolean {
  const command = codeMirrorRuntime.codeMirrorFoldAll;
  if (!command) return false;
  if (!shouldAnalyzeSqlInBackground(currentView.state.doc.length, currentView.state.doc.lines)) return command(currentView);
  const expectedDoc = currentView.state.doc;
  void statementBoundaries.ensureStatementCache(currentView.state).then((result) => {
    if (!result || view.value !== currentView || currentView.state.doc !== expectedDoc) return;
    command(currentView);
  });
  return true;
}

function foldAll(): boolean {
  if (!view.value) return false;
  return foldAllForView(view.value);
}

function unfoldAll(): boolean {
  if (!view.value) return false;
  return codeMirrorRuntime.codeMirrorUnfoldAll?.(view.value) ?? false;
}

function shouldBlockExecutionShortcut(event?: KeyboardEvent, currentView: EditorViewType | null = view.value, newResult = false): boolean {
  if (props.isExecuting && !newResult && !(event && isExecuteSqlInNewResultTabShortcut(event, settingsStore.editorSettings.shortcuts))) return true;
  if (event?.repeat) return true;
  if (event && !event.isComposing && event.keyCode !== 229 && event.key !== "Process") {
    // A stalled IME can drop compositionend; a real key proves it is over.
    imeCompositionActive = false;
    imeCompositionRecovered = true;
  }
  return (currentView ? isEditorComposing(currentView) : false) || (event ? postCompositionKeyGuard.blocks(event) : false);
}

defineExpose({
  focusEditor,
  openSearch,
  openReplace,
  openRenameAlias,
  scrollCursorIntoView,
  beginExecutionViewportTracking,
  acceptGutterExecutionViewport,
  cancelGutterExecutionViewport,
  shouldBlockExecutionShortcut,
  requestExecute,
  requestExecuteAll,
  requestExecuteInNewResultTab,
  requestPreviewChanges,
  captureExecutionSnapshot,
  pasteClipboardAsSqlInCondition,
  focusStatementRange,
  focusErrorPosition,
  focusPackageMember,
  previewStatementRange,
  refreshCompletionCache,
  toggleFold,
  toggleLineComment,
  foldAll,
  unfoldAll,
});
</script>

<template>
  <div
    class="relative flex h-full w-full flex-col overflow-hidden"
    :data-large-document-mode="largeDocumentMode || undefined"
    @wheel="recordExecutionViewportInteraction"
    @pointerdown="recordExecutionViewportInteraction"
    @keydown.capture="recordExecutionViewportInteraction"
    @focusout="recordExecutionViewportInteraction"
    @gesturestart="onEditorGestureStart"
    @gesturechange="onEditorGestureChange"
    @gestureend="onEditorGestureEnd"
  >
    <EditorSearchPanel
      ref="searchPanelRef"
      :view="view"
      :switch-to-results="resultSearchPeer"
      find-history
      docked
      @open="
        gotoLinePanelRef?.closeGotoLine();
        renameAliasPanelRef?.closeRenameAlias(false);
      "
    />
    <div class="relative min-h-0 w-full flex-1 overflow-hidden">
      <QueryEditorContextMenu :get-state="getContextMenuState" :actions="contextMenuActions" @close="contextMenuOpen = false" v-slot="{ onContextMenu }">
        <div
          ref="editorRef"
          data-query-editor-root
          class="absolute inset-0 overflow-hidden"
          :style="{ [SQL_EDITOR_LINE_HEIGHT_CSS_VAR]: settingsStore.editorSettings.sqlLineHeight }"
          @contextmenu="
            (e: MouseEvent) => {
              if (isObjectNavigationContextMenu(e)) {
                e.preventDefault();
                return;
              }
              if (view) {
                syncContextMenuStateAtEvent(view, e);
                dismissHoverTooltip();
              }
              onContextMenu(e);
              contextMenuOpen = true;
            }
          "
        />
      </QueryEditorContextMenu>
      <span v-if="selectedCharacters" data-editor-selection-count class="pointer-events-none absolute bottom-4 right-5 select-none rounded-md border bg-background/90 px-2 py-0.5 text-xs tabular-nums text-muted-foreground shadow-sm">
        {{ t("editor.selectedCharacterCount", { count: selectedCharacters }) }}
      </span>
      <div v-show="queryEditorDropCaret" data-query-editor-drop-caret class="pointer-events-none absolute z-20 w-0.5 rounded-full bg-primary/70" :style="queryEditorDropCaretStyle" />
      <EditorGotoLinePanel
        ref="gotoLinePanelRef"
        :view="view"
        @open="
          searchPanelRef?.closeSearch();
          renameAliasPanelRef?.closeRenameAlias(false);
        "
      />
      <EditorRenameAliasPanel
        ref="renameAliasPanelRef"
        :view="view"
        :database-type="props.databaseType"
        :dialect="sqlBehaviorDialect()"
        :parameter-options="sqlCompletionDialectOptions().parameterOptions"
        @open="
          searchPanelRef?.closeSearch();
          gotoLinePanelRef?.closeGotoLine();
        "
      />
    </div>
    <SqlExecutionTargetPicker v-if="pickerVisible" :candidates="pickerCandidates" :active-index="pickerActiveIndex" :anchor="pickerAnchor" @update:active-index="onPickerActiveIndexChange" @confirm="onPickerConfirm" @cancel="closePicker" />
    <Dialog v-if="localFormatterOpen" :open="true" @update:open="!$event && invalidateLocalFormatter()">
      <DialogContent class="sm:max-w-[480px]">
        <DialogHeader
          ><DialogTitle>{{ t("toolbar.localFormatter") }}</DialogTitle
          ><DialogDescription>{{ t("toolbar.localFormatterHint") }}</DialogDescription></DialogHeader
        >
        <label class="space-y-2 text-sm">{{ t("toolbar.localFormatterArgs") }}<input v-model="localFormatterArguments" class="block w-full rounded border bg-background p-2 font-mono" spellcheck="false" /></label>
        <label class="space-y-2 text-sm">{{ t("toolbar.localFormatterTimeout") }}<input type="number" min="100" max="30000" v-model.number="localFormatterTimeout" class="block w-full rounded border bg-background p-2" /></label>
        <DialogFooter
          ><Button variant="outline" @click="invalidateLocalFormatter">{{ t("dangerDialog.cancel") }}</Button
          ><Button @click="runLocalFormatter">{{ t("toolbar.localFormatterPick") }}</Button></DialogFooter
        >
      </DialogContent>
    </Dialog>
    <DelimitedListDialog v-model:open="delimitedListOpen" :selected-text="delimitedListSelectedText" @confirm="applyDelimitedListResult" />
    <TableStructurePeekDialog
      v-for="panel in structurePeekPanels"
      :key="panel.id"
      v-model:minimized="panel.minimized"
      :ddl="panel.ddl"
      :insert-enabled="!panel.ddl"
      :table-name="panel.target.name"
      :table-comment="panel.target.comment"
      :schema="panel.target.schema"
      :columns="panel.columns"
      :loading="panel.loading"
      :error="panel.error"
      :z-index="panel.zIndex"
      :cascade-index="panel.cascadeIndex"
      :database-type="databaseType"
      @close="closeStructurePeekPanel(panel.id)"
      @activate="bringStructurePeekToFront(panel.id)"
      @insert-value="(value, kind) => insertStructurePeekValue(panel, value, kind)"
    />
    <SnippetQuickAddDialog v-model:open="snippetQuickAddOpen" :prefill-body="snippetQuickAddPrefillBody" />
    <CodeSnapshotDialog v-model:open="codeSnapshotOpen" :source="codeSnapshotSource" />
    <ClipboardCompareDialog v-model:open="clipboardCompareOpen" :snapshot="clipboardCompareSnapshot" />
    <QueryEditorIntentionPopup :state="intentionPopup" @close="closeIntentionPopup" @confirm="executeIntentionAction" @select="intentionPopup && (intentionPopup.selectedIndex = $event)" />
  </div>
</template>

<style scoped>
[data-query-editor-root] > :deep(.cm-editor) {
  /* The host supplies both dimensions. Keep viewport DOM changes from
     invalidating intrinsic sizes throughout the surrounding flex layout;
     WebKit otherwise spends a frame recomputing it on each viewport change.
     Leave paint uncontained so editor overlays retain their overflow.

     The host itself is out of flow (`absolute inset-0` in the template), which
     `contain` alone does not achieve: while it was a percentage-sized flex
     child, every selection change made Selection.collapse force a synchronous
     layout of the whole app (about 10 ms in WKWebView, even for a 200-line
     document). An out-of-flow host with definite insets is a layout boundary,
     which brings that to about 1 ms. */
  contain: size layout style;
}

/* CodeMirror keeps extra lines above and below the screen. Let the browser
   skip layout of their token spans while retaining one line of height.
   Wrapped rows and rows with widgets need their actual measured height. */
@supports (content-visibility: auto) and (contain-intrinsic-block-size: auto 1lh) {
  [data-large-document-mode] :deep(.cm-content:not(.cm-lineWrapping) > .cm-line:not(:has(.cm-widgetBuffer))) {
    content-visibility: auto;
    contain-intrinsic-block-size: auto 1lh;
  }
}

/* Widen the thumb within a fixed track so hovering cannot reflow the editor. */
[data-query-editor-root] :deep(.cm-scroller::-webkit-scrollbar) {
  width: var(--dbx-workspace-scrollbar-size);
  height: var(--dbx-workspace-scrollbar-size);
}

[data-query-editor-root] :deep(.cm-scroller::-webkit-scrollbar-track),
[data-query-editor-root] :deep(.cm-scroller::-webkit-scrollbar-corner) {
  background: transparent;
}

[data-query-editor-root] :deep(.cm-scroller::-webkit-scrollbar-thumb) {
  background: var(--dbx-workspace-scrollbar-thumb);
  background-clip: padding-box;
  border: var(--dbx-workspace-scrollbar-inset) solid transparent;
  border-radius: 999px;
}

[data-query-editor-root] :deep(.cm-scroller::-webkit-scrollbar-thumb:hover),
[data-query-editor-root] :deep(.cm-scroller::-webkit-scrollbar-thumb:active) {
  background: var(--dbx-workspace-scrollbar-thumb-active);
  border: 0 solid transparent;
}

@supports not selector(::-webkit-scrollbar) {
  [data-query-editor-root] :deep(.cm-scroller) {
    scrollbar-width: thin;
  }
}

/* Keep the match visible when the editor loses focus. The active syntax
   color follows the editor theme even when it differs from the app theme. */
[data-query-editor-root] :deep(.cm-matchingBracket) {
  border-radius: 2px;
  box-shadow: inset 0 0 0 1px currentColor;
}

:deep(.cm-db-object-navigation-hover) {
  background-color: var(--dbx-editor-selection-background, rgb(148 163 184 / 38%));
  cursor: pointer;
  text-decoration: underline;
}

:deep(.cm-db-execution-preview) {
  background: var(--dbx-editor-selection-background, rgba(59, 130, 246, 0.35));
}

:deep(.cm-db-result-source-highlight) {
  background: var(--dbx-editor-selection-background, rgba(126, 34, 206, 0.2));
}

:deep(.cm-lineNumbers .cm-db-result-source-line-number) {
  color: rgb(126 34 206) !important;
  font-weight: 700;
}

:global(.dark) :deep(.cm-lineNumbers .cm-db-result-source-line-number) {
  color: rgb(216 180 254) !important;
}

:deep(.cm-db-currentStatementFrameLayer) {
  pointer-events: none;
}

:deep(.cm-db-currentStatementFrame) {
  box-sizing: border-box;
  border: 1px solid rgb(34 197 94 / 0.75);
  border-radius: 2px;
  pointer-events: none;
}

:deep(.cm-run-statement-gutter) {
  min-width: 28px;
}

:deep(.cm-object-source-diff-gutter) {
  min-width: 5px;
}

:deep(.cm-object-source-diff-gutter .cm-gutterElement) {
  display: flex;
  align-items: stretch;
  justify-content: center;
  padding: 0 1px;
  min-width: 5px;
}

:deep(.cm-object-source-diff-marker) {
  position: relative;
  display: block;
  width: 3px;
  min-height: 100%;
  border-radius: 1px;
}

:deep(.cm-object-source-diff-marker--added) {
  background-color: rgb(34 197 94 / 0.85);
}

:deep(.cm-object-source-diff-marker--modified) {
  background-color: rgb(217 119 6 / 0.9);
}

:deep(.cm-object-source-diff-marker--deleted-above)::before,
:deep(.cm-object-source-diff-marker--deleted-below)::after {
  content: "";
  position: absolute;
  left: -1px;
  width: 0;
  height: 0;
  border-left: 5px solid rgb(239 68 68 / 0.9);
  border-top: 3px solid transparent;
  border-bottom: 3px solid transparent;
}

:deep(.cm-object-source-diff-marker--deleted-above)::before {
  top: -2px;
}

:deep(.cm-object-source-diff-marker--deleted-below)::after {
  bottom: -2px;
}

:deep(.cm-object-source-line-added) {
  background-color: rgb(34 197 94 / 0.1);
}

:deep(.cm-object-source-line-modified) {
  background-color: rgb(245 158 11 / 0.11);
}

:global(.dark) :deep(.cm-object-source-line-added) {
  background-color: rgb(34 197 94 / 0.14);
}

:global(.dark) :deep(.cm-object-source-line-modified) {
  background-color: rgb(245 158 11 / 0.15);
}

:deep(.cm-run-statement-gutter .cm-gutterElement) {
  align-items: center;
  box-sizing: border-box;
  display: flex;
  justify-content: center;
  min-width: 28px;
  padding: 0 2px;
}

:deep(.cm-statement-execution-marker) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: min(24px, calc(var(--dbx-editor-font-size, 13px) * 1.6));
  height: min(24px, calc(var(--dbx-editor-font-size, 13px) * 1.6));
  margin: 0;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--dbx-radius-fixed-6);
  vertical-align: middle;
  white-space: nowrap;
  transition:
    color 0.15s,
    background-color 0.15s;
  user-select: none;
  flex-shrink: 0;
}

:deep(.cm-statement-execution-marker--success) {
  background: rgb(16 185 129 / 0.1);
  color: rgb(4 120 87);
}

:deep(.cm-statement-execution-marker--running) {
  background: color-mix(in srgb, var(--primary) 12%, transparent);
  color: var(--primary);
}

:deep(.cm-statement-execution-marker--error) {
  background: rgb(239 68 68 / 0.1);
  color: rgb(185 28 28);
}

:deep(.dark .cm-statement-execution-marker--success) {
  color: rgb(110 231 183);
}

:deep(.dark .cm-statement-execution-marker--error) {
  color: rgb(252 165 165);
}

:deep(.cm-statement-execution-marker svg) {
  display: block;
  width: min(14px, 70%);
  height: min(14px, 70%);
  pointer-events: none;
  flex-shrink: 0;
}

:deep(.cm-run-statement-marker) {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: min(24px, calc(var(--dbx-editor-font-size, 13px) * 1.6));
  height: min(24px, calc(var(--dbx-editor-font-size, 13px) * 1.6));
  margin: 0;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--dbx-radius-fixed-6);
  background: transparent;
  color: transparent;
  vertical-align: middle;
  white-space: nowrap;
  transition:
    color 0.15s,
    background-color 0.15s;
  outline: none;
  user-select: none;
  flex-shrink: 0;
}

:deep(.cm-run-statement-marker--active) {
  background: rgb(16 185 129 / 0.1);
  color: rgb(4 120 87);
  cursor: pointer;
}

:deep(.cm-run-statement-marker--active:hover) {
  background: rgb(16 185 129 / 0.2);
  color: rgb(6 95 70);
}

:deep(.dark .cm-run-statement-marker--active) {
  color: rgb(110 231 183);
}

:deep(.dark .cm-run-statement-marker--active:hover) {
  color: rgb(167 243 208);
}

:deep(.cm-run-statement-marker--code-block) {
  background: rgb(59 130 246 / 0.12);
  color: rgb(29 78 216);
  cursor: pointer;
}

:deep(.cm-run-statement-marker--code-block:hover) {
  background: rgb(59 130 246 / 0.22);
  color: rgb(30 64 175);
}

:deep(.dark .cm-run-statement-marker--code-block) {
  background: rgb(59 130 246 / 0.18);
  color: rgb(147 197 253);
}

:deep(.dark .cm-run-statement-marker--code-block:hover) {
  background: rgb(59 130 246 / 0.28);
  color: rgb(191 219 254);
}

:deep(.cm-run-statement-marker > svg) {
  display: block;
  width: min(14px, 70%);
  height: min(14px, 70%);
  pointer-events: none;
  flex-shrink: 0;
}

:deep(.cm-statement-execution-badge) {
  position: absolute;
  right: -1px;
  bottom: -1px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: min(9px, 45%);
  height: min(9px, 45%);
  border-radius: 9999px;
  color: white;
  box-shadow: 0 0 0 1px rgb(255 255 255 / 0.9);
  pointer-events: none;
}

:deep(.cm-statement-execution-badge--success) {
  background: rgb(5 150 105);
}

:deep(.cm-statement-execution-badge--running) {
  background: var(--primary);
}

:deep(.cm-statement-execution-badge--error) {
  background: rgb(220 38 38);
}

:deep(.cm-statement-execution-badge svg) {
  display: block;
  width: 75%;
  height: 75%;
}

:deep(.cm-statement-execution-spinner) {
  animation: dbx-statement-execution-spin 0.8s linear infinite;
}

@keyframes dbx-statement-execution-spin {
  to {
    transform: rotate(360deg);
  }
}

:deep(.cm-foldMarker-svg) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  vertical-align: middle;
  width: 16px;
  height: 16px;
  color: var(--muted-foreground);
  opacity: 0.65;
  transition: opacity 0.15s;
}

:deep(.cm-foldMarker-svg:hover) {
  opacity: 0.95;
}

:deep(.cm-foldMarker-svg svg) {
  display: block;
  width: 16px;
  height: 16px;
}
</style>

<style>
[data-sql-structure-hover-scrollbar="true"] {
  position: relative;
  width: 100%;
  height: 10px;
  margin-top: 6px;
  border-radius: 999px;
  background: color-mix(in oklab, var(--muted) 72%, var(--border));
  cursor: pointer;
  touch-action: none;
  user-select: none;
  flex: 0 0 10px;
}

[data-sql-structure-hover-scrollbar-thumb="true"] {
  position: absolute;
  top: 1px;
  left: 0;
  height: 8px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: color-mix(in oklab, var(--foreground) 52%, transparent);
  background-clip: padding-box;
}

[data-sql-structure-hover-scrollbar="true"]:hover [data-sql-structure-hover-scrollbar-thumb="true"] {
  background: color-mix(in oklab, var(--foreground) 70%, transparent);
}

.cm-batch-column-selection-checkbox {
  width: 14px;
  height: 14px;
  margin: 0 2px 0 0;
  accent-color: var(--primary);
  cursor: pointer;
  flex: 0 0 auto;
}
</style>
