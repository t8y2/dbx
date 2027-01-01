<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, keymap } from "@codemirror/view";
import { basicSetup } from "codemirror";
import * as langSql from "@codemirror/lang-sql";
import { syntaxTree } from "@codemirror/language";
import { Loader2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { createDbxCodeMirrorSqlDialect } from "@/lib/editor/codemirrorSqlDialect";
import { createSqlFunctionHighlight } from "@/lib/editor/codemirrorSqlFunctionHighlight";
import { createPlDebugEditorExtension, refreshPlDebugEditorEffect } from "@/lib/editor/codemirrorPlDebugEditor";
import { createPlDebugStepKeyBindings, type PlDebugStepCommand } from "@/lib/editor/plDebugStepShortcut";
import { editorFontTheme, loadEditorTheme } from "@/lib/editor/editorThemes";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { routineSourceObject } from "@/lib/debug/oracleRoutineEntryLine";
import { loadPlDebugObjectSource } from "@/lib/debug/plDebugSourceAlignment";
import { useTheme } from "@/composables/useTheme";
import { useConnectionStore } from "@/stores/connectionStore";
import { usePlDebugStore, type PlDebugSessionTarget } from "@/stores/plDebugStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import * as api from "@/lib/backend/api";
import type { DatabaseType, ObjectSourceKind } from "@/types/database";

/**
 * 调试 tab 里的只读源码视图：被测对象的源码 + 行号区断点 + 当前执行行高亮。
 *
 * 源码按"原样"展示（不做 format，也不加 CREATE OR REPLACE 前缀），因为
 * DBMS_DEBUG 的行号就是数据库侧源码的行号，任何改写都会让断点错位。包成员取包体
 * 源码（与 ODC 的 `getContentFromPL` 一致，包成员的运行行号是包体行号）；匿名块直接
 * 用启动请求里提交的源码。
 */
const { t } = useI18n();
const store = usePlDebugStore();
const queries = useQueryStore();
const settingsStore = useSettingsStore();
const connectionStore = useConnectionStore();
const { isDark, themePalette } = useTheme();

/** 调试单步命令 → store 动作；与 App.vue 的窗口级分支共用同一份命令语义。 */
const plDebugStepRunners: Record<PlDebugStepCommand, () => void> = {
  stepInto: () => void store.stepIn().catch(() => undefined),
  stepOut: () => void store.stepOut().catch(() => undefined),
  stepOver: () => void store.stepOver().catch(() => undefined),
};

/** 快捷键可在调试会话存续期间被改，因此单步键位放进可重配置的 compartment。 */
const plDebugStepKeymapCompartment = new Compartment();
const readOnlyCompartment = new Compartment();

/**
 * `Prec.highest` 是必需项：`basicSetup` 里的 `defaultKeymap` 把 `Mod-i` 绑给了
 * `selectParentSyntax`，优先级不够就会被它先命中（详见 createPlDebugStepKeyBindings）。
 */
function plDebugStepKeymapContent() {
  return Prec.highest(
    keymap.of(
      createPlDebugStepKeyBindings({
        shortcuts: settingsStore.editorSettings.shortcuts,
        // 与工具栏按钮同一套可用性条件：没有停住的会话时让出键位。
        canStep: () => store.hasSession && !store.busy && !store.recoveryRequired && store.publicSnapshot?.state === "paused",
        run: (command) => plDebugStepRunners[command](),
      }),
    ),
  );
}

function plDebugStepKeymapExtension() {
  return plDebugStepKeymapCompartment.of(plDebugStepKeymapContent());
}

const host = ref<HTMLElement | null>(null);
const loadedSource = ref("");
const loading = ref(false);
const loadError = ref<string | null>(null);
const retryRevision = ref(0);

// The debug tab is unique and can be in an inactive split. Go through its
// normal close path so draft consent and release confirmation still apply.
function closeDebugTab() {
  const tab = queries.tabs.find((item) => item.mode === "pl-debug");
  if (tab) queries.closeTab(tab.id);
}
let loadToken = 0;
let editorView: EditorView | null = null;
let mountGeneration = 0;

function currentCustomThemeColors() {
  const settings = settingsStore.editorSettings;
  if (settings.theme !== "custom") return settings.customThemeColors;
  const activeTheme = settings.customThemes?.find((theme) => theme.id === settings.activeCustomThemeId) || settings.customThemes?.[0];
  return activeTheme?.colors ?? settings.customThemeColors;
}

function sessionDatabaseType(): DatabaseType | undefined {
  const connectionId = store.connectionId ?? store.workspaceTarget?.connectionId;
  if (!connectionId) return undefined;
  return effectiveDatabaseTypeForConnection(connectionStore.getConfig(connectionId));
}

const sourceTarget = computed(() => store.target ?? store.workspaceTarget);
const sourceConnection = computed(() => store.connectionId ?? store.workspaceTarget?.connectionId);
const sourceDatabase = computed(() => store.database ?? store.workspaceTarget?.database);
const anonymousDraft = computed(() => (!store.target && store.workspaceTarget?.objectType === "ANONYMOUS" ? store.workspaceTarget : null));
const editable = computed(() => !!anonymousDraft.value && !store.workspaceProtected);

const nativeSourceContract = computed(() => store.status?.sourceMappingState !== undefined || store.status?.frames?.some((frame) => frame.sourceState !== undefined) === true);
const nativeFrame = computed(() => store.status?.frames?.[store.currentFrame]);
const nativeSource = computed(() => {
  const frame = nativeFrame.value;
  const source = frame?.sourceRef ?? (store.currentFrame === 0 ? store.status?.sourceRef : null);
  if (!source || !source.id || source.sourceRevision <= 0 || source.stopRevision !== store.publicSnapshot?.stopRevision || (!frame && store.status?.sourceMappingState !== "verified") || (frame && (frame.sourceState !== "resolved" || frame.nativeFrameId !== source.nativeFrameId))) return null;
  return source;
});

/** Package members have no ALL_SOURCE row of their own; their body carries the line numbers. */
const sourceRequest = computed<{ name: string; objectType: ObjectSourceKind } | null>(() => {
  if (nativeSourceContract.value) return null;
  const target = sourceTarget.value;
  if (!target || !sourceConnection.value) return null;
  if (target.objectType.toUpperCase() === "ANONYMOUS") return null;
  // 与对象浏览器的「设断点（过程入口）」共用同一份对象映射（lib/debug/oracleRoutineEntryLine），
  // 两处各写一份迟早会漂移。
  return routineSourceObject({ objectName: target.objectName ?? "", objectType: target.objectType, packageName: target.packageName });
});

/**
 * 跨对象 step-in 的只读视图（调用栈面板的「查看该帧源码」）。它压过目标源码：
 * 只要它在，源码区显示的就是**别的对象**，横幅给出出处，返回目标即清空。
 */
const frameView = computed(() => (store.hasSession ? store.frameSourceView : null));

const documentText = computed(() => {
  const view = frameView.value;
  if (view) return view.source;
  if (nativeSourceContract.value) return nativeSource.value?.source ?? "";
  const target = sourceTarget.value;
  if (!target) return "";
  if (target.objectType.toUpperCase() === "ANONYMOUS") return target.source ?? "";
  const sourceTabId = !store.target && store.workspaceTarget?.sourceTabId;
  const sourceTab = sourceTabId ? queries.tabs.find((tab) => tab.id === sourceTabId && tab.connectionId === sourceConnection.value && tab.database === sourceDatabase.value) : undefined;
  if (sourceTab) return sourceTab.sql;
  return loadedSource.value;
});

const statusMessage = computed(() => {
  const view = frameView.value;
  if (view) return view.source.trim() ? "" : (view.error ?? t("plDebug.source.unavailable"));
  if (loadError.value) return loadError.value;
  if (!sourceTarget.value) return t("plDebug.source.unavailable");
  if (!editable.value && !documentText.value.trim()) return t("plDebug.source.unavailable");
  return "";
});

/**
 * The line to highlight, only while the session is parked inside the object this
 * view shows: stepping into another routine must clear it (ODC's `pl.isActive`).
 */
function programMatchesTarget(program: string, target: PlDebugSessionTarget): boolean {
  if (target.objectType.toUpperCase() === "ANONYMOUS") return true;
  const normalized = program.trim().toUpperCase();
  if (normalized === "") return false;
  const objectName = (target.objectName ?? "").trim().toUpperCase();
  if (objectName === "") return false;
  return normalized === objectName || normalized.endsWith(`.${objectName}`);
}

const activeCurrentLine = computed<number | null>(() => {
  if (!store.hasSession || store.busy || store.recoveryRequired || store.publicSnapshot?.state !== "paused") return null;
  // The frame view highlights exactly the frame the user asked for; the target view
  // only highlights a stop that is inside the object it shows.
  const view = frameView.value;
  if (view) return view.line;
  if (nativeSourceContract.value) return nativeSource.value ? (nativeFrame.value?.line ?? (store.currentFrame === 0 ? store.currentLine : null)) : null;
  const line = store.currentLine;
  const target = store.target;
  if (line === null || !target) return null;
  const program = store.currentProgram;
  if (program !== null && !programMatchesTarget(program, target)) return null;
  return line;
});

// The launcher may leave `loadedSource` from a previous session; the debug tab is
// reused across sessions, so the request identity decides when to reload.
watch(
  () => [sourceRequest.value, sourceConnection.value, sourceDatabase.value, sourceTarget.value?.schema, sourceConnection.value ? connectionStore.connectionStateRevision(sourceConnection.value) : null, retryRevision.value] as const,
  async ([request, connectionId, database, schema, revision]) => {
    const token = ++loadToken;
    loadedSource.value = "";
    loadError.value = null;
    loading.value = false;
    if (!request || !connectionId || !database) return;
    loading.value = true;
    try {
      const { source } = await loadPlDebugObjectSource(api.getObjectSource, connectionId, database, schema || database, request.name, request.objectType);
      if (token !== loadToken || connectionStore.connectionStateRevision(connectionId) !== revision) return;
      loadedSource.value = source.source ?? "";
    } catch (caught) {
      if (token !== loadToken) return;
      loadError.value = String(caught);
    } finally {
      if (token === loadToken) loading.value = false;
    }
  },
  { immediate: true },
);

/** Pushes the store's breakpoint/current-line snapshot into the live editor. */
function refreshEditorDecorations() {
  if (!editorView) return;
  editorView.dispatch({ effects: refreshPlDebugEditorEffect.of(null) });
}

function destroyEditor() {
  ++mountGeneration;
  editorView?.destroy();
  editorView = null;
}

async function mountEditor() {
  const text = documentText.value;
  const element = host.value;
  if ((!text.trim() && !editable.value) || !element) {
    destroyEditor();
    return;
  }
  const generation = ++mountGeneration;
  editorView?.destroy();
  editorView = null;
  const settings = settingsStore.editorSettings;
  const databaseType = sessionDatabaseType();
  // Built synchronously: this editor is remounted on every debug step, and the
  // mount must not wait on another lazy import.
  const sqlFunctionHighlight = createSqlFunctionHighlight({ ViewPlugin, Decoration, syntaxTree });
  const draft = anonymousDraft.value;
  const theme = await loadEditorTheme(settings.theme, isDark.value ? "dark" : "light", currentCustomThemeColors(), themePalette.value);
  if (generation !== mountGeneration || host.value !== element) return;
  const state = EditorState.create({
    doc: text,
    extensions: [
      plDebugStepKeymapExtension(),
      basicSetup,
      readOnlyCompartment.of(EditorState.readOnly.of(!editable.value)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && draft && draft === anonymousDraft.value && editable.value) draft.source = update.state.doc.toString();
      }),
      langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, "mysql", databaseType) }),
      sqlFunctionHighlight,
      theme,
      editorFontTheme(EditorView, settings.fontSize, settings.fontFamily, { fixedHeight: true, scrollable: true }),
      // 断点/当前行装饰放在主题之后，确保断点圆点与整行高亮不被编辑器主题覆盖。
      createPlDebugEditorExtension({
        // 查看别的对象的源码时**不**推断点：断点按「当前调试对象 + 行号」下发，这份源码是
        // 只读展示，挂上 gutter 只会让人把断点设到错误的对象上。当前行高亮仍然生效
        // （它就是这一帧停住的位置）。
        getSnapshot: () => ({ breakpointLines: frameView.value ? [] : nativeSourceContract.value ? store.nativeBreakpointLines : store.breakpointLines, currentLine: activeCurrentLine.value }),
        isEnabled: () => store.hasSession && store.target !== null && frameView.value === null && (nativeSourceContract.value ? store.canChangeNativeBreakpoints : !store.busy && !store.recoveryRequired && store.publicSnapshot?.state === "paused"),
        toggleBreakpoint: (lineNum: number) => {
          // applyBreakpoints 已经写进 store.error（工具栏会显示），这里只需吞掉 rejection。
          void (nativeSourceContract.value ? store.toggleSourceBreakpoint(lineNum) : store.toggleBreakpoint(lineNum)).catch(() => {});
        },
      }),
    ],
  });
  editorView = new EditorView({ state, parent: element });
}

onMounted(() => {
  void mountEditor();
});

// Mount after the DOM shows the container: CodeMirror measures on creation, and
// `v-show` keeps this hidden while the source is still loading.
watch(
  documentText,
  (text) => {
    if (!editorView || editorView.state.doc.toString() !== text) void mountEditor();
  },
  { flush: "post" },
);
watch(isDark, () => void mountEditor(), { flush: "post" });
watch(editable, (canEdit) => {
  editorView?.dispatch({ effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(!canEdit)) });
});
watch(anonymousDraft, () => void mountEditor(), { flush: "post" });

// 断点与当前行只以装饰形式推送：调试期间文档本身不变。
// 订阅 store.breakpointLines（计算属性）而不是 breakpoints 数组本身，否则
// applyBreakpoints 的 push 不会改变数组引用，装饰就不会重画。
watch([() => store.breakpointLines, () => store.nativeBreakpointLines, activeCurrentLine, () => store.currentProgram, () => store.hasSession, () => store.target, frameView], refreshEditorDecorations);

// 设置里改键后立刻生效（与 QueryEditor 的 runKeymapComp 同一范式），
// 不必等重新挂载编辑器。
watch(
  () => settingsStore.editorSettings.shortcuts,
  () => {
    if (!editorView) return;
    editorView.dispatch({ effects: plDebugStepKeymapCompartment.reconfigure(plDebugStepKeymapContent()) });
  },
);

onBeforeUnmount(() => {
  loadToken += 1;
  destroyEditor();
});
</script>

<template>
  <div class="flex h-full min-h-0 flex-col overflow-hidden">
    <!--
      跨对象 step-in 的横幅：明确「这不是当前调试目标」，并给出一条返回目标的入口。
      视图是只读的（没有 gutter 断点），横幅里的对象名就是点击的那一帧报告的 program。
    -->
    <div v-if="frameView" class="flex items-center gap-2 border-b bg-muted/40 px-2 py-1 text-xs">
      <span class="truncate" :title="`${frameView.owner}.${frameView.name}`">{{ t("plDebug.frameSource.banner", { object: frameView.program, frame: frameView.frameIndex }) }}</span>
      <Button variant="ghost" size="sm" class="ml-auto h-6 shrink-0 px-2 text-xs" @click="store.clearFrameSourceView()">{{ t("plDebug.frameSource.back") }}</Button>
    </div>
    <div v-if="loading" class="flex flex-1 items-center justify-center gap-1.5 text-xs text-muted-foreground">
      <Loader2 class="h-3.5 w-3.5 animate-spin" />
      {{ t("plDebug.source.loading") }}
      <Button variant="outline" size="sm" :disabled="store.closeBusy" @click="closeDebugTab">{{ t("contextMenu.closeTab") }}</Button>
    </div>
    <div v-else-if="statusMessage" class="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-3 text-center text-xs text-muted-foreground">
      <p role="status" class="max-w-full overflow-auto break-words">{{ statusMessage }}</p>
      <div class="flex shrink-0 items-center gap-2">
        <Button v-if="!frameView && sourceRequest && sourceConnection && sourceDatabase" variant="outline" size="sm" :disabled="store.busy || store.recoveryRequired" @click="retryRevision++">{{ t("common.retry") }}</Button>
        <Button variant="outline" size="sm" :disabled="store.closeBusy" @click="closeDebugTab">{{ t("contextMenu.closeTab") }}</Button>
      </div>
    </div>
    <div v-show="!loading && !statusMessage" ref="host" class="pl-debug-source-editor min-h-0 flex-1 overflow-hidden"></div>
  </div>
</template>

<style scoped>
.pl-debug-source-editor :deep(.cm-editor),
.pl-debug-source-editor :deep(.cm-scroller) {
  height: 100%;
}
</style>
