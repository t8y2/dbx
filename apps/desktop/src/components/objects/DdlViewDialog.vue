<script setup lang="ts">
import { Compartment } from "@codemirror/state";
import { keymap as codeMirrorKeymap } from "@codemirror/view";
import { applyDdlTextPreferences } from "@/lib/sql/ddlPreferences";
import { supportsDdlSchemaPreference } from "@/lib/sql/ddlSchema";
import { ddlTextPreferencesFrom, resolveInitialDdlDisplayMode, type DdlDisplayMode, type DdlTextPreferences } from "@/lib/sql/ddlTextPreferences";
import DdlStorageToggle from "@/components/objects/DdlStorageToggle.vue";
import { computed, nextTick, onUnmounted, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronDown, Clipboard, ExternalLink, Loader2, Maximize2, Minimize2, RefreshCw } from "@lucide/vue";
import { useToast } from "@/composables/useToast";
import { useTheme } from "@/composables/useTheme";
import { matchesShortcut } from "@/lib/editor/keyboardShortcuts";
import { selectLineEndsDefaultShortcut, shortcutToCodeMirrorKey } from "@/lib/editor/shortcutRegistry";
import { selectLineEnds } from "@/lib/editor/selectLineEnds";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { editorThemeAppearanceFor, resolveEditorThemeColors } from "@/lib/editor/editorThemeSettings";
import { loadEditorTheme, editorFontTheme } from "@/lib/editor/editorThemes";
import { editorClipboardLineEndingsExtension } from "@/lib/editor/editorClipboardLineEndings";
import { createDbxCodeMirrorSqlDialect } from "@/lib/editor/codemirrorSqlDialect";
import { loadSqlFunctionHighlight } from "@/lib/editor/codemirrorSqlFunctionHighlight";
import { copyToClipboard } from "@/lib/common/clipboard";
import type { SqlFormatDialect } from "@/lib/sql/sqlFormatter";
import { ddlFormatDialectFor, ddlQuoteFoldingDialectFor, formatDdlForDisplay, mysqlDdlWithoutAutoIncrementValue } from "@/lib/sql/ddlDisplay";
import { getColumns } from "@/lib/backend/api";
import { oracleColumnPreview } from "@/lib/metadata/oracleColumnPreview";
import { loadDdlViewerSource } from "@/lib/metadata/ddlViewerSource";
import type { DdlViewerColumn } from "@/types/database";
import { useQueryStore } from "@/stores/queryStore";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { HelpTooltip } from "@/components/ui/tooltip";
import EditorSearchPanel from "@/components/editor/EditorSearchPanel.vue";
import { EditorView } from "@codemirror/view";
import type { DatabaseType, ObjectSourceKind } from "@/types/database";

const props = withDefaults(
  defineProps<{
    open: boolean;
    connectionId: string;
    database: string;
    catalog?: string;
    schema?: string;
    tableName: string;
    column?: DdlViewerColumn;
    objectType?: ObjectSourceKind;
    /** Effective database type selects database-specific syntax rules; older callers can still rely on the dialect fallback. */
    databaseType?: DatabaseType;
    /** SQL dialect fallback for syntax highlighting when the effective database type is unavailable. */
    dialect: "mysql" | "postgres" | "sqlserver";
    /** SQL formatter dialect. Kept separate from the syntax-highlighting dialect because several PG-compatible DBs highlight as MySQL. */
    formatDialect?: SqlFormatDialect;
  }>(),
  {},
);

const emit = defineEmits<{
  "update:open": [value: boolean];
}>();

const { t } = useI18n();
const { toast } = useToast();
const { isDark, themePalette, activeCustomUiColors } = useTheme();
const settingsStore = useSettingsStore();
const connectionStore = useConnectionStore();

const ddlObjectLabel = computed(() => (props.column ? `${props.tableName}.${props.column.name}` : props.tableName));
const originalDdlContent = ref("");
const formattedDdlContent = ref<string | undefined>(undefined);
// #16698: the dialog keeps its own copy of the three switches instead of sharing the
// editor settings with every other DDL surface.
const ddlPreferences = ref<DdlTextPreferences>(ddlTextPreferencesFrom(settingsStore.editorSettings));
// #16751: seeded from the editor default on open; toggling stays local to this dialog.
const ddlDisplayMode = ref<DdlDisplayMode>(resolveInitialDdlDisplayMode(settingsStore.editorSettings.ddlDisplayMode, props.databaseType));
const ddlFormatting = ref(false);
const ddlSchemaContext = computed(() => ({
  dialect: ddlFormatDialectFor({ formatDialect: props.formatDialect, databaseType: props.databaseType, highlightDialect: props.dialect }),
  schema: props.schema || undefined,
  quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
  identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
}));
const ddlContent = computed(() => applyDdlTextPreferences(ddlDisplayMode.value === "formatted" ? (formattedDdlContent.value ?? "") : originalDdlContent.value, props.databaseType, ddlPreferences.value, ddlSchemaContext.value));
const ddlWithoutAutoIncrement = computed(() => {
  const databaseType = props.databaseType ?? connectionStore.getConfig(props.connectionId)?.db_type;
  if (databaseType === "mysql" && !props.objectType) return mysqlDdlWithoutAutoIncrementValue(ddlContent.value);
});
const ddlLoading = ref(false);
const ddlError = ref("");
let ddlRequestId = 0;
const referenceSql = ref("");
const referenceLoading = ref(false);
const referenceError = ref("");

async function previewOracleColumns() {
  const { connectionId, database, schema, tableName, catalog } = props;
  if (referenceLoading.value || !schema || !ddlError.value) return;
  const requestId = ddlRequestId;
  referenceLoading.value = true;
  referenceError.value = "";
  try {
    const columns = await getColumns(connectionId, database, schema, tableName, catalog, undefined, undefined, true);
    if (requestId !== ddlRequestId || !props.open) return;
    const preview = oracleColumnPreview(schema, tableName, columns);
    if (!preview) throw new Error(t("contextMenu.ddlReferenceUnavailable"));
    referenceSql.value = preview;
  } catch (error) {
    if (requestId === ddlRequestId) referenceError.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (requestId === ddlRequestId) referenceLoading.value = false;
  }
}
let editorInitId = 0;
const ddlEditorContainer = ref<HTMLDivElement>();
const ddlSearchPanelRef = ref<InstanceType<typeof EditorSearchPanel>>();
const ddlEditorView = shallowRef<EditorView | null>(null);
const ddlEditorShortcut = new Compartment();
const selectLineEndsShortcut = () => settingsStore.editorSettings?.shortcuts?.selectLineEnds ?? selectLineEndsDefaultShortcut();
let ddlEditorResizeObserver: ResizeObserver | null = null;

// Keep the dialog movable for the duration of one open cycle. This mirrors the
// existing draggable dialogs without persisting a potentially off-screen position.
const dragOffset = ref({ x: 0, y: 0 });
const isDragging = ref(false);
const dragStartPosition = ref({ x: 0, y: 0 });
const activePointerId = ref<number | null>(null);
const lastHeaderPointerDown = ref<{ time: number; x: number; y: number } | null>(null);
const DIALOG_DRAG_THRESHOLD_PX = 5;
const HEADER_DOUBLE_CLICK_INTERVAL_MS = 600;
const HEADER_DOUBLE_CLICK_DISTANCE_PX = 8;
const dialogSize = ref({ width: 980, height: 720 });
const isResizing = ref(false);
const isMaximized = ref(false);
const sizeBeforeMaximize = ref({ width: 980, height: 720 });
const offsetBeforeMaximize = ref({ x: 0, y: 0 });
type ResizeDirection = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
const resizeHandles = [
  { direction: "n", className: "left-4 right-4 top-0 h-2 cursor-ns-resize" },
  { direction: "s", className: "bottom-0 left-4 right-4 h-2 cursor-ns-resize" },
  { direction: "e", className: "right-0 top-4 bottom-4 w-2 cursor-ew-resize" },
  { direction: "w", className: "left-0 top-4 bottom-4 w-2 cursor-ew-resize" },
  { direction: "nw", className: "left-0 top-0 size-4 cursor-nwse-resize" },
  { direction: "ne", className: "right-0 top-0 size-4 cursor-nesw-resize" },
  { direction: "sw", className: "bottom-0 left-0 size-4 cursor-nesw-resize" },
  { direction: "se", className: "bottom-0 right-0 size-4 cursor-nwse-resize" },
] as const;
const resizeStartPosition = ref({ x: 0, y: 0 });
const dialogStartRect = ref({ left: 0, top: 0, width: 980, height: 720 });
const activeResizePointerId = ref<number | null>(null);
const activeResizeDirection = ref<ResizeDirection | null>(null);
const dialogContentStyle = computed(() => {
  const moved = isDragging.value || dragOffset.value.x !== 0 || dragOffset.value.y !== 0;
  return {
    width: isMaximized.value ? "calc(100vw - 32px)" : `min(${dialogSize.value.width}px, calc(100vw - 32px))`,
    height: isMaximized.value ? "calc(100vh - 32px)" : `min(${dialogSize.value.height}px, calc(100vh - 32px))`,
    maxWidth: "calc(100vw - 32px)",
    maxHeight: "calc(100vh - 32px)",
    minWidth: "min(560px, calc(100vw - 32px))",
    minHeight: "min(420px, calc(100vh - 32px))",
    transform: isMaximized.value ? "translate(0px, 0px)" : moved ? `translate(${dragOffset.value.x}px, ${dragOffset.value.y}px)` : undefined,
    transition: isDragging.value || isResizing.value ? "none" : "transform 0.15s ease-out, width 0.15s ease-out, height 0.15s ease-out",
  };
});

// The CodeMirror editor (if any) that was focused when this dialog opened, so focus can be
// restored to it on close. Not a ref: read/written outside of render, never needs reactivity.
let editorRootToRestoreFocus: HTMLElement | null = null;

function resetDialogDragOffset() {
  dragOffset.value = { x: 0, y: 0 };
  isDragging.value = false;
  activePointerId.value = null;
  lastHeaderPointerDown.value = null;
  dialogSize.value = { width: 980, height: 720 };
  isResizing.value = false;
  activeResizePointerId.value = null;
  activeResizeDirection.value = null;
  isMaximized.value = false;
}

function onDialogHeaderPointerDown(event: PointerEvent) {
  const target = event.target;
  if ((event.button !== undefined && event.button !== 0) || (target instanceof Element && target.closest("button"))) {
    lastHeaderPointerDown.value = null;
    return;
  }

  const previous = lastHeaderPointerDown.value;
  const elapsed = previous ? event.timeStamp - previous.time : Infinity;
  const distance = previous ? Math.hypot(event.clientX - previous.x, event.clientY - previous.y) : Infinity;
  if (event.pointerType === "mouse" && elapsed <= HEADER_DOUBLE_CLICK_INTERVAL_MS && distance <= HEADER_DOUBLE_CLICK_DISTANCE_PX) {
    lastHeaderPointerDown.value = null;
    event.preventDefault();
    toggleDialogMaximized();
    return;
  }

  lastHeaderPointerDown.value = event.pointerType === "mouse" ? { time: event.timeStamp, x: event.clientX, y: event.clientY } : null;
  startDialogDrag(event);
}

function startDialogDrag(event: PointerEvent) {
  if (isMaximized.value || (event.button !== undefined && event.button !== 0)) return;
  isDragging.value = false;
  activePointerId.value = event.pointerId;
  dragStartPosition.value = { x: event.clientX, y: event.clientY };
  const dialogRect = (event.currentTarget as HTMLElement).closest<HTMLElement>("[data-slot='dialog-content']")?.getBoundingClientRect();
  if (dialogRect) dialogStartRect.value = { left: dialogRect.left, top: dialogRect.top, width: dialogRect.width, height: dialogRect.height };
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}

function moveDialogDrag(event: PointerEvent) {
  if (event.pointerId !== activePointerId.value) return;
  const deltaX = event.clientX - dragStartPosition.value.x;
  const deltaY = event.clientY - dragStartPosition.value.y;
  if (!isDragging.value) {
    if (Math.hypot(deltaX, deltaY) < DIALOG_DRAG_THRESHOLD_PX) return;
    isDragging.value = true;
    lastHeaderPointerDown.value = null;
  }
  const width = dialogStartRect.value.width;
  const height = dialogStartRect.value.height;
  const left = Math.max(16, Math.min(window.innerWidth - width - 16, dialogStartRect.value.left + deltaX));
  const top = Math.max(16, Math.min(window.innerHeight - height - 16, dialogStartRect.value.top + deltaY));
  dragOffset.value = {
    x: left - (window.innerWidth - width) / 2,
    y: top - (window.innerHeight - height) / 2,
  };
}

function endDialogDrag(event: PointerEvent) {
  if (event.pointerId !== activePointerId.value) return;
  isDragging.value = false;
  activePointerId.value = null;
  try {
    (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
  } catch {
    // Pointer capture may already have been released by the browser.
  }
}

function startDialogResize(event: PointerEvent, direction: ResizeDirection) {
  if (isMaximized.value || (event.button !== undefined && event.button !== 0)) return;
  event.preventDefault();
  event.stopPropagation();
  isResizing.value = true;
  activeResizeDirection.value = direction;
  activeResizePointerId.value = event.pointerId;
  resizeStartPosition.value = { x: event.clientX, y: event.clientY };
  const dialogRect = (event.currentTarget as HTMLElement).closest<HTMLElement>("[data-slot='dialog-content']")?.getBoundingClientRect();
  dialogStartRect.value = dialogRect ? { left: dialogRect.left, top: dialogRect.top, width: dialogRect.width, height: dialogRect.height } : { left: (window.innerWidth - dialogSize.value.width) / 2, top: (window.innerHeight - dialogSize.value.height) / 2, ...dialogSize.value };
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}

function moveDialogResize(event: PointerEvent) {
  const direction = activeResizeDirection.value;
  if (!isResizing.value || event.pointerId !== activeResizePointerId.value || !direction) return;
  const margin = 16;
  const minWidth = Math.min(560, window.innerWidth - margin * 2);
  const minHeight = Math.min(420, window.innerHeight - margin * 2);
  const start = dialogStartRect.value;
  const dx = event.clientX - resizeStartPosition.value.x;
  const dy = event.clientY - resizeStartPosition.value.y;
  let left = start.left;
  let right = start.left + start.width;
  let top = start.top;
  let bottom = start.top + start.height;

  if (direction.includes("w")) {
    right = Math.max(margin + minWidth, Math.min(window.innerWidth - margin, right));
    left = Math.max(margin, Math.min(right - minWidth, start.left + dx));
  } else if (direction.includes("e")) {
    left = Math.max(margin, Math.min(window.innerWidth - margin - minWidth, left));
    right = Math.max(left + minWidth, Math.min(window.innerWidth - margin, right + dx));
  } else {
    left = Math.max(margin, Math.min(window.innerWidth - margin - start.width, left));
    right = left + start.width;
  }

  if (direction.includes("n")) {
    bottom = Math.max(margin + minHeight, Math.min(window.innerHeight - margin, bottom));
    top = Math.max(margin, Math.min(bottom - minHeight, start.top + dy));
  } else if (direction.includes("s")) {
    top = Math.max(margin, Math.min(window.innerHeight - margin - minHeight, top));
    bottom = Math.max(top + minHeight, Math.min(window.innerHeight - margin, bottom + dy));
  } else {
    top = Math.max(margin, Math.min(window.innerHeight - margin - start.height, top));
    bottom = top + start.height;
  }

  const width = right - left;
  const height = bottom - top;
  dialogSize.value = { width, height };
  dragOffset.value = {
    x: (left + right) / 2 - window.innerWidth / 2,
    y: (top + bottom) / 2 - window.innerHeight / 2,
  };
}

function endDialogResize(event: PointerEvent) {
  if (!isResizing.value || event.pointerId !== activeResizePointerId.value) return;
  isResizing.value = false;
  activeResizePointerId.value = null;
  activeResizeDirection.value = null;
  try {
    (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
  } catch {
    // Pointer capture may already have been released by the browser.
  }
}

function toggleDialogMaximized() {
  if (isMaximized.value) {
    const width = Math.min(sizeBeforeMaximize.value.width, window.innerWidth - 32);
    const height = Math.min(sizeBeforeMaximize.value.height, window.innerHeight - 32);
    const maxOffsetX = Math.max(0, (window.innerWidth - width) / 2 - 16);
    const maxOffsetY = Math.max(0, (window.innerHeight - height) / 2 - 16);
    dialogSize.value = { width, height };
    dragOffset.value = {
      x: Math.max(-maxOffsetX, Math.min(maxOffsetX, offsetBeforeMaximize.value.x)),
      y: Math.max(-maxOffsetY, Math.min(maxOffsetY, offsetBeforeMaximize.value.y)),
    };
    isMaximized.value = false;
    return;
  }

  sizeBeforeMaximize.value = { ...dialogSize.value };
  offsetBeforeMaximize.value = { ...dragOffset.value };
  isDragging.value = false;
  isResizing.value = false;
  activePointerId.value = null;
  activeResizePointerId.value = null;
  activeResizeDirection.value = null;
  dragOffset.value = { x: 0, y: 0 };
  isMaximized.value = true;
}

async function loadDdl(force = false) {
  const requestId = ++ddlRequestId;
  const request = {
    connectionId: props.connectionId,
    queryTimeoutSecs: connectionStore.getConfig(props.connectionId)?.query_timeout_secs,
    database: props.database,
    schema: props.schema || props.database,
    explicitOwner: props.schema || undefined,
    tableName: props.tableName,
    objectType: props.objectType,
    catalog: props.catalog,
    separateIndexes: (props.databaseType === "oracle" || props.databaseType === "oceanbase-oracle") && ddlPreferences.value.separateDdlIndexes,
  };
  referenceSql.value = "";
  referenceLoading.value = false;
  referenceError.value = "";
  ddlError.value = "";
  ddlLoading.value = true;
  ddlFormatting.value = false;
  formattedDdlContent.value = undefined;
  if (force) destroyDdlEditor();
  try {
    const ddl = await loadDdlViewerSource(request, { force, column: props.column });
    if (requestId !== ddlRequestId || !props.open) return;
    if (ddlDisplayMode.value === "formatted") {
      const formatted = await formatDialogDdl(ddl);
      if (requestId !== ddlRequestId || !props.open) return;
      formattedDdlContent.value = formatted;
    }
    originalDdlContent.value = ddl;
  } catch (e: any) {
    if (requestId === ddlRequestId && props.open) ddlError.value = e?.message || String(e);
  } finally {
    if (requestId === ddlRequestId) ddlLoading.value = false;
  }
}

function formatDialogDdl(ddl: string) {
  const dialect = ddlFormatDialectFor({ formatDialect: props.formatDialect, databaseType: props.databaseType, highlightDialect: props.dialect });
  // Kingbase compatibility modes fold identifiers like their mode dialect;
  // removing optional quotes must follow that folding (#17260), even when the
  // caller passed a formatting dialect derived from the physical type.
  const quoteFoldingDialect = ddlQuoteFoldingDialectFor({
    connection: connectionStore.getConfig(props.connectionId),
    formatDialect: props.formatDialect,
    databaseType: props.databaseType,
    highlightDialect: props.dialect,
  });
  return formatDdlForDisplay(
    ddl,
    {
      dialect,
      databaseType: props.databaseType,
      database: props.database,
      catalog: props.catalog,
      schema: props.schema || undefined,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
      // Schema-aware engines keep qualifiers in the formatted baseline so the
      // dialog's local "Include schema" switch can toggle them without reloading.
      includeDatabaseName: supportsDdlSchemaPreference(props.databaseType) ? true : settingsStore.editorSettings.generateSqlIncludeDatabaseName,
      quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
      quoteFoldingDialect,
    },
    settingsStore.editorSettings.sqlFormatter,
  );
}

async function showFormattedDdl() {
  const ddl = originalDdlContent.value;
  if (!ddl || ddlLoading.value || ddlFormatting.value) return;
  if (formattedDdlContent.value !== undefined) {
    ddlDisplayMode.value = "formatted";
    return;
  }
  const requestId = ddlRequestId;
  ddlFormatting.value = true;
  try {
    const formatted = await formatDialogDdl(ddl);
    if (requestId !== ddlRequestId || !props.open) return;
    formattedDdlContent.value = formatted;
    ddlDisplayMode.value = "formatted";
  } catch (error) {
    if (requestId === ddlRequestId && props.open) toast(error instanceof Error ? error.message : String(error), 3000);
  } finally {
    if (requestId === ddlRequestId) ddlFormatting.value = false;
  }
}

/** Loads from the persisted snapshot by default; users can opt into a fresh database query on every open. */
watch(
  () => props.open,
  async (open) => {
    resetDialogDragOffset();
    if (!open) {
      ddlRequestId++;
      ddlLoading.value = false;
      ddlFormatting.value = false;
      return;
    }
    const active = document.activeElement;
    editorRootToRestoreFocus = active instanceof HTMLElement ? active.closest(".cm-editor") : null;
    ddlDisplayMode.value = resolveInitialDdlDisplayMode(settingsStore.editorSettings.ddlDisplayMode, props.databaseType);
    originalDdlContent.value = "";
    formattedDdlContent.value = undefined;
    if (settingsStore.editorSettings.ddlOpenMode === "tab") {
      openDdlViewerTabPending();
      return;
    }
    await loadDdl(settingsStore.editorSettings.refreshDdlOnOpen);
  },
  { immediate: true },
);

watch(
  [() => props.open, () => props.databaseType, () => props.connectionId, () => props.database, () => props.schema, () => props.tableName, () => props.objectType, () => props.catalog, () => props.dialect, () => props.formatDialect, () => ddlPreferences.value.separateDdlIndexes, () => props.column],
  ([open, databaseType], [wasOpen, previousDatabaseType]) => {
    if (databaseType !== previousDatabaseType) {
      ddlDisplayMode.value = resolveInitialDdlDisplayMode(settingsStore.editorSettings.ddlDisplayMode, props.databaseType);
    }
    // The open watcher already loads the target when both props change together.
    if (open && wasOpen && settingsStore.editorSettings.ddlOpenMode !== "tab") void loadDdl();
  },
);

/**
 * Restores focus through CodeMirror's own `EditorView.focus()` instead of the browser default.
 *
 * Radix's default close-auto-focus calls the plain DOM `.focus()` on whatever was focused before
 * the dialog opened. In WebKit (the desktop app's webview on macOS), refocusing a contenteditable
 * this way resets its caret to the very start of the document; CodeMirror then treats that as a
 * real selection change and scrolls to follow it, snapping a long query editor to the top (#6067).
 * `EditorView.focus()` avoids this by suppressing its own selection observer while it restores the
 * DOM selection to match its actual (unmoved) internal state.
 */
function onDdlDialogCloseAutoFocus(event: Event) {
  const target = editorRootToRestoreFocus;
  editorRootToRestoreFocus = null;
  if (!target || !target.isConnected) return;
  event.preventDefault();
  void import("@codemirror/view").then(({ EditorView }) => {
    EditorView.findFromDOM(target)?.focus();
  });
}

/**
 * Creates a lightweight read-only CodeMirror editor inside the dialog.
 *
 * Follows the same pattern as QueryEditor:
 * - cmSearch with hidden createPanel replaces the default search UI,
 *   so EditorSearchPanel is the only visible search panel.
 * - Prec.highest overrides Cmd+F to open EditorSearchPanel.
 * - Editor theme/font are loaded from user settings for consistent appearance.
 */
watch(selectLineEndsShortcut, (shortcut) => {
  ddlEditorView.value?.dispatch({ effects: ddlEditorShortcut.reconfigure(codeMirrorKeymap.of([{ key: shortcutToCodeMirrorKey(shortcut), preventDefault: true, run: selectLineEnds }])) });
});

async function initDdlEditor(content: string) {
  const container = ddlEditorContainer.value;
  if (!container || ddlEditorView.value) return;
  const initId = ++editorInitId;
  const [{ EditorView, keymap }, { EditorState, Prec }, langSql, { basicSetup }, { search: cmSearch }] = await Promise.all([import("@codemirror/view"), import("@codemirror/state"), import("@codemirror/lang-sql"), import("codemirror"), import("@codemirror/search")]);
  const sqlFunctionHighlight = await loadSqlFunctionHighlight();
  const editorSettings = settingsStore.editorSettings;
  const appAppearance = editorThemeAppearanceFor(isDark.value ? "dark" : "light", themePalette.value, themePalette.value === "custom" ? activeCustomUiColors.value : undefined);
  const themeExt = await loadEditorTheme(editorSettings.theme, appAppearance, resolveEditorThemeColors(editorSettings), themePalette.value);
  if (initId !== editorInitId || !props.open || container !== ddlEditorContainer.value || content !== ddlContent.value) return;
  const fontExt = editorFontTheme(EditorView, editorSettings.fontSize, editorSettings.fontFamily, { fixedHeight: true, scrollable: true });
  const dialect = createDbxCodeMirrorSqlDialect(langSql, props.dialect, props.databaseType);
  const state = EditorState.create({
    doc: content,
    extensions: [
      // Enable search functionality but hide the default panel —
      // EditorSearchPanel provides the visible search UI instead, same as QueryEditor.
      cmSearch({
        top: true,
        createPanel: () => {
          const dom = document.createElement("span");
          dom.style.display = "none";
          return { dom };
        },
      }),
      basicSetup,
      editorClipboardLineEndingsExtension(EditorView),
      EditorState.allowMultipleSelections.of(true),
      langSql.sql({ dialect }),
      sqlFunctionHighlight,
      themeExt,
      fontExt,
      // Intercept Cmd+F at highest precedence so EditorSearchPanel opens
      // instead of the default search panel (which is hidden above).
      ddlEditorShortcut.of(keymap.of([{ key: shortcutToCodeMirrorKey(selectLineEndsShortcut()), preventDefault: true, run: selectLineEnds }])),
      EditorView.domEventHandlers({
        keydown(event, eventView) {
          if (!matchesShortcut(event, selectLineEndsShortcut())) return false;
          event.preventDefault();
          return selectLineEnds(eventView);
        },
      }),
      Prec.highest(keymap.of([{ key: "Mod-f", run: () => ddlSearchPanelRef.value?.openSearch() ?? false, preventDefault: true }])),
      // Remove CodeMirror's default 1px dotted focus outline,
      // which is visible below the content when the DDL is short.
      EditorView.theme({
        "&.cm-focused": { outline: "none" },
        ".cm-content": {
          cursor: "text",
          userSelect: "text",
          WebkitUserSelect: "text",
        },
        ".cm-line": {
          userSelect: "text",
          WebkitUserSelect: "text",
        },
      }),
      EditorState.readOnly.of(true),
    ],
  });
  const editorView = new EditorView({ state, parent: container });
  ddlEditorView.value = editorView;
  if (typeof ResizeObserver !== "undefined") {
    ddlEditorResizeObserver = new ResizeObserver(() => editorView.requestMeasure());
    ddlEditorResizeObserver.observe(container);
  }
  editorView.focus();
}

/** Tears down the CodeMirror instance when the dialog closes. */
function destroyDdlEditor() {
  editorInitId++;
  ddlEditorResizeObserver?.disconnect();
  ddlEditorResizeObserver = null;
  ddlEditorView.value?.destroy();
  ddlEditorView.value = null;
}

/** Copies the DDL text to clipboard. */
function copyDdlContent(content = ddlContent.value) {
  if (!ddlLoading.value && !ddlError.value && content) {
    copyToClipboard(content);
    toast(t("contextMenu.ddlCopied"), 2000);
  }
}

/**
 * Creates the read-only DDL tab. With `ddl` empty the tab is created pending
 * (`ddlLoad`) and loads through the tab surface itself — the same "tab first,
 * load with visible state" flow as object-source tabs — so in tab mode the
 * click shows the tab and its loading state immediately instead of silently
 * waiting behind a closed dialog; a failure is shown in place with a retry.
 */
function createDdlViewerTab(ddl: string, pending: boolean) {
  const queryStore = useQueryStore();
  const tabId = queryStore.createTab(props.connectionId, props.database, `${t("contextMenu.viewDdl")} - ${ddlObjectLabel.value}`, "query", props.schema, ddl, props.catalog, { forceNew: true, sourceView: true });
  const tab = queryStore.tabs.find((item) => item.id === tabId);
  if (tab) {
    const displaySource = ddlDisplayMode.value === "formatted" ? (formattedDdlContent.value ?? originalDdlContent.value) : originalDdlContent.value;
    tab.ddlViewer = {
      schema: props.schema || props.database,
      explicitOwner: props.schema || undefined,
      tableName: props.tableName,
      column: props.column,
      objectType: props.objectType,
      formatDialect: ddlFormatDialectFor({ formatDialect: props.formatDialect, databaseType: props.databaseType, highlightDialect: props.dialect }),
      preferences: { ...ddlPreferences.value },
      displayMode: ddlDisplayMode.value,
      ...(!pending
        ? {
            originalSource: originalDdlContent.value,
            ...(formattedDdlContent.value !== undefined ? { formattedSource: formattedDdlContent.value } : {}),
            displaySource,
            separateIndexes: (props.databaseType === "oracle" || props.databaseType === "oceanbase-oracle") && ddlPreferences.value.separateDdlIndexes,
          }
        : {}),
    };
    if (pending) {
      tab.ddlLoad = { startedAt: Date.now() };
      void queryStore.loadDdlViewerTab(tabId);
    }
  }
  onClose();
}

function openDdlInNewTab() {
  if (ddlLoading.value || ddlError.value) return;
  const ddl = ddlContent.value.trim();
  if (!ddl) return;

  createDdlViewerTab(ddl, false);
}

function openDdlViewerTabPending() {
  createDdlViewerTab("", true);
}

watch(ddlContent, (content) => {
  const view = ddlEditorView.value;
  if (view) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content } });
});

// When DDL finishes loading, create the editor inside the dialog.
watch([ddlLoading, ddlContent], ([loading, content]) => {
  if (loading) destroyDdlEditor();
  if (!loading && content && props.open) {
    nextTick(() => {
      if (!ddlLoading.value && props.open && ddlContent.value === content) void initDdlEditor(content);
    });
  }
});

// Destroy CodeMirror when the dialog hides, so the editor's event listeners
// and DOM aren't consuming resources while the dialog is closed.
// The editor is re-created on next open via the ddlLoading watch.
watch(
  () => props.open,
  (open) => {
    if (!open) destroyDdlEditor();
  },
);

// Safety net: destroy editor when component eventually unmounts.
onUnmounted(() => {
  ddlRequestId++;
  destroyDdlEditor();
});

function retry() {
  originalDdlContent.value = "";
  formattedDdlContent.value = undefined;
  void loadDdl(true);
}

function setRefreshDdlOnOpen(value: boolean) {
  settingsStore.updateEditorSettings({ refreshDdlOnOpen: value });
  if (value) void loadDdl(true);
}

function setDdlOpenMode(value: unknown) {
  if (value === "dialog" || value === "tab") settingsStore.updateEditorSettings({ ddlOpenMode: value });
}

function onClose() {
  emit("update:open", false);
}
</script>

<template>
  <Dialog :open="props.open" @update:open="onClose">
    <DialogContent :style="dialogContentStyle" class="dbx-ddl-view-dialog flex min-h-0 flex-col overflow-hidden sm:max-w-190" @close-auto-focus="onDdlDialogCloseAutoFocus">
      <DialogHeader class="min-h-8 w-full shrink-0 cursor-move select-none" @pointerdown="onDialogHeaderPointerDown" @pointermove="moveDialogDrag" @pointerup="endDialogDrag" @pointercancel="endDialogDrag">
        <DialogTitle>DDL - {{ ddlObjectLabel }}</DialogTitle>
      </DialogHeader>
      <Button variant="ghost" size="icon-sm" class="absolute top-2 right-10 z-10" :title="t(isMaximized ? 'diff.restore' : 'diff.maximize')" @pointerdown.stop @click.stop="toggleDialogMaximized">
        <Minimize2 v-if="isMaximized" class="h-4 w-4" />
        <Maximize2 v-else class="h-4 w-4" />
        <span class="sr-only">{{ t(isMaximized ? "diff.restore" : "diff.maximize") }}</span>
      </Button>
      <div class="flex min-h-0 flex-1 flex-col gap-3">
        <div v-if="!ddlLoading && !ddlError && ddlContent" class="flex shrink-0 items-center justify-between gap-3">
          <span class="text-sm text-muted-foreground">{{ t("contextMenu.ddlDisplayMode") }}</span>
          <div class="flex items-center gap-1" role="group" :aria-label="t('contextMenu.ddlDisplayMode')">
            <Button variant="outline" size="sm" :class="ddlDisplayMode === 'formatted' ? 'border-primary bg-accent' : ''" :aria-pressed="ddlDisplayMode === 'formatted'" :disabled="ddlFormatting" data-ddl-display-mode="formatted" @click="showFormattedDdl">
              <Loader2 v-if="ddlFormatting" class="h-3.5 w-3.5 animate-spin" />
              {{ t("contextMenu.ddlDisplayFormatted") }}
            </Button>
            <Button variant="outline" size="sm" :class="ddlDisplayMode === 'original' ? 'border-primary bg-accent' : ''" :aria-pressed="ddlDisplayMode === 'original'" :disabled="ddlFormatting" data-ddl-display-mode="original" @click="ddlDisplayMode = 'original'">
              {{ t("contextMenu.ddlDisplayOriginal") }}
            </Button>
          </div>
        </div>
        <div v-if="ddlLoading" class="flex min-h-80 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 class="h-4 w-4 animate-spin" />
          <span>{{ t("contextMenu.viewDdlLoading") }}</span>
        </div>
        <div v-else-if="ddlError" class="flex min-h-80 flex-1 flex-col items-center justify-center gap-3 text-sm">
          <p class="max-h-32 max-w-full overflow-auto break-all text-destructive">{{ ddlError }}</p>
          <div class="flex gap-2">
            <Button variant="outline" size="sm" @click="retry">
              <RefreshCw />
              {{ t("common.retry") }}
            </Button>
            <Button v-if="props.databaseType === 'oracle' && props.schema && !props.objectType && !props.column && !referenceSql" variant="outline" size="sm" :disabled="referenceLoading" @click="previewOracleColumns">
              <Loader2 v-if="referenceLoading" class="size-3 animate-spin" />
              {{ t("contextMenu.ddlReferencePreview") }}
            </Button>
          </div>
          <p v-if="referenceError" role="alert" class="max-w-full break-all text-destructive">{{ referenceError }}</p>
          <template v-if="referenceSql">
            <p class="text-xs text-muted-foreground">{{ t("contextMenu.ddlReferenceWarning") }}</p>
            <pre class="min-h-0 w-full flex-1 select-text overflow-auto rounded border bg-muted/30 p-3 text-xs">{{ referenceSql }}</pre>
          </template>
        </div>
        <div v-else class="ddl-view-editor relative min-h-0 flex-1 overflow-hidden rounded border">
          <div ref="ddlEditorContainer" class="h-full" />
          <EditorSearchPanel v-if="ddlEditorView" ref="ddlSearchPanelRef" :view="ddlEditorView" />
        </div>
      </div>
      <DdlStorageToggle :database-type="props.databaseType" :disabled="ddlLoading" :preferences="ddlPreferences" @update:preferences="ddlPreferences = $event" />
      <DialogFooter class="shrink-0 pr-7">
        <div class="mr-auto flex items-center gap-2 text-sm text-muted-foreground">
          <Switch id="ddl-refresh-on-open" size="sm" :model-value="settingsStore.editorSettings.refreshDdlOnOpen" @update:model-value="setRefreshDdlOnOpen" />
          <div class="flex items-center gap-1">
            <label for="ddl-refresh-on-open" class="cursor-pointer">{{ t("contextMenu.refreshDdlOnOpen") }}</label>
            <HelpTooltip :label="t('contextMenu.refreshDdlOnOpenHint')" trigger-class="[&_svg]:h-3 [&_svg]:w-3">
              {{ t("contextMenu.refreshDdlOnOpenHint") }}
            </HelpTooltip>
          </div>
          <span class="ml-3">{{ t("contextMenu.ddlOpenMode") }}</span>
          <Select :model-value="settingsStore.editorSettings.ddlOpenMode" @update:model-value="setDdlOpenMode">
            <SelectTrigger class="h-8 w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="dialog">{{ t("contextMenu.ddlOpenModeDialog") }}</SelectItem>
              <SelectItem value="tab">{{ t("contextMenu.ddlOpenModeTab") }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <Button variant="outline" @click="onClose">{{ t("common.close") }}</Button>
        <Button variant="outline" :disabled="ddlLoading || !!ddlError || !ddlContent" :title="t('contextMenu.openDdlInNewTab')" @click="openDdlInNewTab">
          <ExternalLink class="h-4 w-4" />
          {{ t("contextMenu.openDdlInNewTab") }}
        </Button>
        <Button variant="outline" :disabled="ddlLoading" :title="t('structureEditor.refresh')" @click="loadDdl(true)">
          <RefreshCw class="h-4 w-4" />
          {{ t("structureEditor.refresh") }}
        </Button>
        <div class="flex shrink-0">
          <Button variant="outline" class="flex-1" :class="{ 'rounded-r-none': ddlWithoutAutoIncrement }" :disabled="ddlLoading || !!ddlError || !ddlContent" @click="copyDdlContent()">
            <Clipboard class="h-4 w-4" />
            {{ t("grid.copyDdl") }}
          </Button>
          <DropdownMenu v-if="ddlWithoutAutoIncrement">
            <DropdownMenuTrigger as-child>
              <Button variant="outline" size="icon" class="-ml-px rounded-l-none" :aria-label="t('contextMenu.ddlCopyOptions')" :disabled="ddlLoading || !!ddlError">
                <ChevronDown class="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-max max-w-[calc(100vw-1rem)]">
              <DropdownMenuItem @select="copyDdlContent(ddlWithoutAutoIncrement)">
                {{ t("contextMenu.copyDdlWithoutAutoIncrement") }}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </DialogFooter>
      <button
        v-for="handle in resizeHandles"
        :key="handle.direction"
        type="button"
        :class="['group absolute z-20 grid touch-none select-none place-items-center bg-transparent text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring', handle.className, isMaximized ? 'pointer-events-none opacity-0' : '']"
        :aria-label="t('contextMenu.resizeDdlDialog')"
        :title="t('contextMenu.resizeDdlDialog')"
        :tabindex="isMaximized ? -1 : 0"
        @pointerdown.prevent="startDialogResize($event, handle.direction)"
        @pointermove="moveDialogResize"
        @pointerup="endDialogResize"
        @pointercancel="endDialogResize"
      ></button>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.ddl-view-editor :deep(.cm-content),
.ddl-view-editor :deep(.cm-line) {
  cursor: text;
  user-select: text !important;
  -webkit-user-select: text !important;
}

.ddl-view-editor :deep(.cm-selectionBackground),
.ddl-view-editor :deep(.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground) {
  background: var(--dbx-editor-selection-background, rgba(59, 130, 246, 0.35)) !important;
}

.ddl-view-editor :deep(.cm-content ::selection) {
  background: var(--dbx-editor-selection-background, rgba(59, 130, 246, 0.35)) !important;
}
</style>
