<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Copy, FileDiff, GripVertical, RefreshCw, RotateCcw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { useDialogEditorFocusRestore } from "@/composables/useDialogEditorFocusRestore";
import { useToast } from "@/composables/useToast";
import { useTheme } from "@/composables/useTheme";
import { useSettingsStore } from "@/stores/settingsStore";
import { copyToClipboard } from "@/lib/common/clipboard";
import { editorClipboardLineEndingsExtension } from "@/lib/editor/editorClipboardLineEndings";
import { createDbxCodeMirrorSqlDialect, type CodeMirrorSqlDialectName } from "@/lib/editor/codemirrorSqlDialect";
import { loadSqlFunctionHighlight } from "@/lib/editor/codemirrorSqlFunctionHighlight";
import { editorThemeAppearanceFor, resolveEditorThemeColors } from "@/lib/editor/editorThemeSettings";
import { editorFontTheme, loadEditorTheme } from "@/lib/editor/editorThemes";
import { clipboardCompareSideText, paneDocumentText, type ClipboardCompareApplyOutcome, type ClipboardCompareSide, type ClipboardCompareSnapshot } from "@/lib/editor/clipboardCompare";
import type { DatabaseType } from "@/types/database";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import type { MergeView as MergeViewType } from "@codemirror/merge";

type ClipboardCompareDiffModule = typeof import("@/lib/editor/clipboardCompareMergeDiff");

const props = defineProps<{
  snapshot: Readonly<ClipboardCompareSnapshot> | null;
  /** The underlying query editor is read-only: the panes stay editable, Apply is disabled. */
  readOnly?: boolean;
  dialect?: "mysql" | "postgres" | "sqlserver";
  syntaxDialect?: CodeMirrorSqlDialectName;
  databaseType?: DatabaseType;
  driverProfile?: string;
  parameterOptions?: SqlParameterOptions;
  /** Writes the edited editor-side copy back to the query editor and reports the outcome. */
  apply?: (text: string) => ClipboardCompareApplyOutcome;
}>();

const emit = defineEmits<{
  refresh: [];
}>();

const open = defineModel<boolean>("open", { default: false });
const { t } = useI18n();
const { toast } = useToast();
const { isDark, themePalette, activeCustomUiColors } = useTheme();
const settingsStore = useSettingsStore();
const { onCloseAutoFocus } = useDialogEditorFocusRestore(open);

const mergeHost = ref<HTMLDivElement>();
const mergeView = shallowRef<MergeViewType | null>(null);
const editorsReady = ref(false);
const ignoreWhitespace = ref(false);
const staleMessage = ref("");
// Kept for the dialog's lifetime so a resize survives closing and reopening.
const splitRatio = ref(0.5);
let editorInitId = 0;
let initializedSnapshot: Readonly<ClipboardCompareSnapshot> | null = null;
let mergeResizeObserver: ResizeObserver | null = null;
let diffModule: ClipboardCompareDiffModule | null = null;

const PANE_SPLIT_MIN = 0.2;
const PANE_SPLIT_MAX = 0.8;

const editorLabel = computed(() => (props.snapshot?.selectionOnly ? t("editor.clipboardCompare.selection") : t("editor.clipboardCompare.editor")));
const copyEditorTitle = computed(() => (props.snapshot?.selectionOnly ? t("editor.clipboardCompare.copySelection") : t("editor.clipboardCompare.copyEditor")));
const applyDisabled = computed(() => !editorsReady.value || !!props.readOnly);
const applyTitle = computed(() => (props.readOnly ? t("editor.clipboardCompare.readOnlyHint") : undefined));
const paneHeaderStyle = computed(() => ({ gridTemplateColumns: `${splitRatio.value}fr ${1 - splitRatio.value}fr` }));
const splitterStyle = computed(() => ({ left: `${splitRatio.value * 100}%` }));

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

// --- Dialog dragging (mirrors DdlViewDialog) ---------------------------------
const dragOffset = ref({ x: 0, y: 0 });
const isDragging = ref(false);
const dragStartPosition = ref({ x: 0, y: 0 });
const activePointerId = ref<number | null>(null);
const dialogStartRect = ref({ left: 0, top: 0, width: 0, height: 0 });
const DIALOG_DRAG_THRESHOLD_PX = 5;
const dialogContentStyle = computed(() => {
  const moved = isDragging.value || dragOffset.value.x !== 0 || dragOffset.value.y !== 0;
  return {
    transform: moved ? `translate(${dragOffset.value.x}px, ${dragOffset.value.y}px)` : undefined,
    transition: isDragging.value ? "none" : "transform 0.15s ease-out",
  };
});

function resetDialogDrag() {
  dragOffset.value = { x: 0, y: 0 };
  isDragging.value = false;
  activePointerId.value = null;
}

function onDialogHeaderPointerDown(event: PointerEvent) {
  const target = event.target;
  if ((event.button !== undefined && event.button !== 0) || (target instanceof Element && target.closest("button"))) return;
  startDialogDrag(event);
}

function startDialogDrag(event: PointerEvent) {
  if (event.button !== undefined && event.button !== 0) return;
  isDragging.value = false;
  activePointerId.value = event.pointerId;
  dragStartPosition.value = { x: event.clientX, y: event.clientY };
  const rect = (event.currentTarget as HTMLElement).closest<HTMLElement>("[data-slot='dialog-content']")?.getBoundingClientRect();
  if (rect) dialogStartRect.value = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
}

function moveDialogDrag(event: PointerEvent) {
  if (event.pointerId !== activePointerId.value) return;
  const deltaX = event.clientX - dragStartPosition.value.x;
  const deltaY = event.clientY - dragStartPosition.value.y;
  if (!isDragging.value) {
    if (Math.hypot(deltaX, deltaY) < DIALOG_DRAG_THRESHOLD_PX) return;
    isDragging.value = true;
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
    (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
  } catch {
    // Pointer capture may already have been released by the browser.
  }
}

// --- Pane splitter -----------------------------------------------------------
let splitterPointerId: number | null = null;
let splitterStartX = 0;
let splitterStartRatio = 0.5;
let splitterWidth = 1;

function applySplitRatio() {
  const merge = mergeView.value;
  if (!merge) return;
  // MergeView's editor wrappers are flex children with flex-basis 0, so the
  // grow factors directly express the pane ratio.
  const wrapA = merge.a.dom.parentElement;
  const wrapB = merge.b.dom.parentElement;
  if (wrapA) wrapA.style.flexGrow = String(splitRatio.value);
  if (wrapB) wrapB.style.flexGrow = String(1 - splitRatio.value);
  merge.a.requestMeasure();
  merge.b.requestMeasure();
}

watch(splitRatio, applySplitRatio);

function startSplitterDrag(event: PointerEvent) {
  if (event.button !== undefined && event.button !== 0) return;
  event.preventDefault();
  splitterPointerId = event.pointerId;
  splitterStartX = event.clientX;
  splitterStartRatio = splitRatio.value;
  const width = mergeHost.value?.getBoundingClientRect().width ?? 0;
  splitterWidth = width > 0 ? width : 1;
  (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
}

function moveSplitterDrag(event: PointerEvent) {
  if (splitterPointerId === null || event.pointerId !== splitterPointerId) return;
  const next = clamp(splitterStartRatio + (event.clientX - splitterStartX) / splitterWidth, PANE_SPLIT_MIN, PANE_SPLIT_MAX);
  if (next !== splitRatio.value) splitRatio.value = next;
}

function endSplitterDrag(event: PointerEvent) {
  if (splitterPointerId === null || event.pointerId !== splitterPointerId) return;
  splitterPointerId = null;
  try {
    (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
  } catch {
    // Pointer capture may already have been released by the browser.
  }
}

function onSplitterKeydown(event: KeyboardEvent) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  const step = event.shiftKey ? 0.1 : 0.02;
  splitRatio.value = clamp(splitRatio.value + (event.key === "ArrowLeft" ? -step : step), PANE_SPLIT_MIN, PANE_SPLIT_MAX);
}

// --- Merge view lifecycle ----------------------------------------------------
function destroyEditors() {
  editorInitId += 1;
  initializedSnapshot = null;
  mergeResizeObserver?.disconnect();
  mergeResizeObserver = null;
  mergeView.value?.destroy();
  mergeView.value = null;
  editorsReady.value = false;
}

async function initEditors(snapshot: Readonly<ClipboardCompareSnapshot>, host: HTMLDivElement) {
  destroyEditors();
  initializedSnapshot = snapshot;
  const initId = ++editorInitId;
  const [mergeModule, viewModule, stateModule, langSql, codemirrorModule, loadedDiffModule, highlightModule] = await Promise.all([
    import("@codemirror/merge"),
    import("@codemirror/view"),
    import("@codemirror/state"),
    import("@codemirror/lang-sql"),
    import("codemirror"),
    import("@/lib/editor/clipboardCompareMergeDiff"),
    import("@/lib/editor/clipboardCompareDecorations"),
  ]);
  const sqlFunctionHighlight = await loadSqlFunctionHighlight();
  const editorSettings = settingsStore.editorSettings;
  const appAppearance = editorThemeAppearanceFor(isDark.value ? "dark" : "light", themePalette.value, themePalette.value === "custom" ? activeCustomUiColors.value : undefined);
  const themeExt = await loadEditorTheme(editorSettings.theme, appAppearance, resolveEditorThemeColors(editorSettings), themePalette.value);
  if (initId !== editorInitId || !open.value || props.snapshot !== snapshot || mergeHost.value !== host) return;

  diffModule = loadedDiffModule;
  const { EditorView, ViewPlugin, Decoration } = viewModule;
  const { EditorState } = stateModule;
  const { MergeView } = mergeModule;
  const dialect = createDbxCodeMirrorSqlDialect(langSql, props.syntaxDialect ?? props.dialect ?? "mysql", props.databaseType, props.driverProfile, props.parameterOptions);
  const fontExt = editorFontTheme(EditorView, editorSettings.fontSize, editorSettings.fontFamily, { fixedHeight: true, scrollable: true });
  const extensions = [
    codemirrorModule.basicSetup,
    EditorState.allowMultipleSelections.of(true),
    langSql.sql({ dialect }),
    sqlFunctionHighlight,
    themeExt,
    fontExt,
    editorClipboardLineEndingsExtension(EditorView),
    // Change text highlights are drawn by this extension instead of MergeView's
    // own `highlightChanges` so whitespace-only changes can be dimmed.
    highlightModule.createClipboardCompareChangeHighlights({ EditorView, ViewPlugin, Decoration }),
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
  ];
  const merge = new MergeView({
    a: { doc: snapshot.editorText, extensions },
    b: { doc: snapshot.clipboardText, extensions },
    parent: host,
    // MergeView's own marks and gutter are replaced by the highlight extension
    // so whitespace-only changes can be dimmed and ignore-whitespace mode can
    // hide ignored lines. The override stays exact so MergeView's incremental
    // position mapping holds while editing.
    highlightChanges: false,
    gutter: false,
    diffConfig: { override: loadedDiffModule.createClipboardCompareDiffOverride() },
  });
  mergeView.value = merge;
  if (ignoreWhitespace.value) loadedDiffModule.setClipboardCompareIgnoreWhitespace(merge, true);
  editorsReady.value = true;
  applySplitRatio();
  if (typeof ResizeObserver !== "undefined") {
    mergeResizeObserver = new ResizeObserver(() => {
      merge.a.requestMeasure();
      merge.b.requestMeasure();
    });
    mergeResizeObserver.observe(host);
  }
  merge.a.focus();
}

watch(open, (isOpen) => {
  if (isOpen) {
    ignoreWhitespace.value = false;
    staleMessage.value = "";
  }
});

watch(
  [open, () => props.snapshot, mergeHost],
  ([isOpen, snapshot, host]) => {
    if (!isOpen) {
      destroyEditors();
      resetDialogDrag();
      staleMessage.value = "";
      return;
    }
    if (!snapshot || !host) return;
    if (mergeView.value && initializedSnapshot === snapshot) return;
    staleMessage.value = "";
    void initEditors(snapshot, host);
  },
  { immediate: true, flush: "post" },
);

onUnmounted(() => {
  destroyEditors();
});

// --- Actions -----------------------------------------------------------------
function setIgnoreWhitespace(value: boolean) {
  ignoreWhitespace.value = value;
  const merge = mergeView.value;
  if (!merge || !diffModule) return;
  diffModule.setClipboardCompareIgnoreWhitespace(merge, value);
}

function resetPanes() {
  const merge = mergeView.value;
  const snapshot = props.snapshot;
  if (!merge || !snapshot) return;
  staleMessage.value = "";
  if (paneDocumentText(merge.a.state.doc) !== snapshot.editorText) {
    merge.a.dispatch({ changes: { from: 0, to: merge.a.state.doc.length, insert: snapshot.editorText }, selection: { anchor: 0 } });
  }
  const expectedClipboard = snapshot.clipboardText.replace(/\r\n?/g, "\n");
  if (paneDocumentText(merge.b.state.doc) !== expectedClipboard) {
    merge.b.dispatch({ changes: { from: 0, to: merge.b.state.doc.length, insert: snapshot.clipboardText }, selection: { anchor: 0 } });
  }
}

function applyEditorSide() {
  const merge = mergeView.value;
  if (!merge || props.readOnly) return;
  const text = paneDocumentText(merge.a.state.doc);
  const outcome = props.apply?.(text) ?? "unavailable";
  if (outcome === "applied") {
    staleMessage.value = "";
    open.value = false;
  } else if (outcome === "stale") {
    staleMessage.value = t("editor.clipboardCompare.stale");
  } else if (outcome === "read-only") {
    staleMessage.value = t("editor.clipboardCompare.readOnly");
  } else {
    staleMessage.value = t("editor.clipboardCompare.applyFailed");
  }
}

function refreshComparison() {
  staleMessage.value = "";
  emit("refresh");
}

async function copySide(side: ClipboardCompareSide) {
  const merge = mergeView.value;
  const snapshot = props.snapshot;
  const text = merge ? paneDocumentText((side === "editor" ? merge.a : merge.b).state.doc) : snapshot ? clipboardCompareSideText(snapshot, side) : "";
  try {
    await copyToClipboard(text);
    toast(t("editor.clipboardCompare.copied"), 2000);
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), 5000);
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent v-if="snapshot" :style="dialogContentStyle" class="flex h-[min(82vh,760px)] min-w-0 max-w-[min(1180px,calc(100vw-32px))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(1180px,calc(100vw-32px))]" @close-auto-focus="onCloseAutoFocus">
      <DialogHeader class="shrink-0 cursor-move touch-none select-none border-b px-4 py-3 pr-11" @pointerdown="onDialogHeaderPointerDown" @pointermove="moveDialogDrag" @pointerup="endDialogDrag" @pointercancel="endDialogDrag">
        <DialogTitle class="flex min-w-0 items-center gap-2 text-sm">
          <GripVertical class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <FileDiff class="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
          <span class="min-w-0 truncate">{{ t("editor.clipboardCompare.title") }}</span>
        </DialogTitle>
      </DialogHeader>

      <div class="grid shrink-0 border-b bg-muted/20 text-[11px]" :style="paneHeaderStyle">
        <div class="flex h-8 min-w-0 items-center gap-2 border-r px-2">
          <span class="min-w-0 flex-1 truncate font-mono text-muted-foreground" :title="editorLabel">{{ editorLabel }}</span>
          <Button variant="ghost" size="icon" class="h-6 w-6" :title="copyEditorTitle" :aria-label="copyEditorTitle" @click="copySide('editor')"><Copy class="h-3 w-3" /></Button>
        </div>
        <div class="flex h-8 min-w-0 items-center gap-2 px-2">
          <span class="min-w-0 flex-1 truncate font-mono text-muted-foreground" :title="t('editor.clipboardCompare.clipboard')">{{ t("editor.clipboardCompare.clipboard") }}</span>
          <Button variant="ghost" size="icon" class="h-6 w-6" :title="t('editor.clipboardCompare.copyClipboard')" :aria-label="t('editor.clipboardCompare.copyClipboard')" @click="copySide('clipboard')"><Copy class="h-3 w-3" /></Button>
        </div>
      </div>

      <div class="relative min-h-0 flex-1">
        <div ref="mergeHost" class="clipboard-compare-merge h-full min-h-0" />
        <div
          v-if="editorsReady"
          data-clipboard-compare-splitter
          class="clipboard-compare-splitter absolute inset-y-0 z-10 w-2 -translate-x-1/2 cursor-col-resize touch-none select-none"
          :style="splitterStyle"
          role="separator"
          aria-orientation="vertical"
          :aria-label="t('editor.clipboardCompare.resize')"
          :title="t('editor.clipboardCompare.resize')"
          :aria-valuenow="Math.round(splitRatio * 100)"
          aria-valuemin="20"
          aria-valuemax="80"
          tabindex="0"
          @pointerdown="startSplitterDrag"
          @pointermove="moveSplitterDrag"
          @pointerup="endSplitterDrag"
          @pointercancel="endSplitterDrag"
          @keydown="onSplitterKeydown"
        >
          <span class="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border" />
        </div>
      </div>

      <div v-if="staleMessage" class="flex shrink-0 items-center gap-2 border-t bg-destructive/10 px-4 py-2 text-xs text-destructive" role="alert">
        <span class="min-w-0 flex-1">{{ staleMessage }}</span>
        <Button variant="outline" size="sm" class="h-7 shrink-0" data-clipboard-compare-refresh @click="refreshComparison">
          <RefreshCw class="h-3.5 w-3.5" />
          {{ t("common.refresh") }}
        </Button>
      </div>

      <DialogFooter class="mx-0 mb-0 shrink-0 items-center gap-2 rounded-none border-t px-4 py-2.5 sm:flex-nowrap">
        <div class="mr-auto flex items-center gap-2 text-sm text-muted-foreground">
          <Switch id="clipboard-compare-ignore-whitespace" size="sm" data-clipboard-compare-ignore-whitespace :model-value="ignoreWhitespace" @update:model-value="setIgnoreWhitespace" />
          <label for="clipboard-compare-ignore-whitespace" class="cursor-pointer select-none">{{ t("editor.clipboardCompare.ignoreWhitespace") }}</label>
        </div>
        <Button variant="outline" size="sm" :disabled="!editorsReady" data-clipboard-compare-reset @click="resetPanes">
          <RotateCcw class="h-4 w-4" />
          {{ t("editor.clipboardCompare.reset") }}
        </Button>
        <Button variant="outline" size="sm" @click="open = false">{{ t("common.close") }}</Button>
        <Button size="sm" :disabled="applyDisabled" :title="applyTitle" data-clipboard-compare-apply @click="applyEditorSide">{{ t("editor.clipboardCompare.apply") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.clipboard-compare-merge :deep(.cm-mergeView) {
  height: 100%;
  overflow: auto;
}

.clipboard-compare-merge :deep(.cm-content),
.clipboard-compare-merge :deep(.cm-line) {
  cursor: text;
  user-select: text !important;
  -webkit-user-select: text !important;
}

.clipboard-compare-merge :deep(.cm-selectionBackground),
.clipboard-compare-merge :deep(.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground),
.clipboard-compare-merge :deep(.cm-trimmedSelection) {
  display: block !important;
  background: var(--dbx-editor-selection-background, rgba(59, 130, 246, 0.35)) !important;
}

.clipboard-compare-merge :deep(.cm-content ::selection) {
  background: var(--dbx-editor-selection-background, rgba(59, 130, 246, 0.35)) !important;
}

.clipboard-compare-splitter:hover,
.clipboard-compare-splitter:focus-visible {
  outline: none;
  background: color-mix(in srgb, var(--primary) 18%, transparent);
}
</style>
