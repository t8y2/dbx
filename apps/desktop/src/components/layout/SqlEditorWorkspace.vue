<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, provide, ref, useAttrs, watch } from "vue";
import { useI18n } from "vue-i18n";
import { FocusScope } from "reka-ui";
import { Splitpanes, Pane } from "splitpanes";
import "splitpanes/dist/splitpanes.css";
import "./sqlEditorWorkspace.css";
import { createQuerySearchScope, QUERY_SEARCH_SCOPE } from "@/composables/useQuerySearchScope";
import { useQueryStore } from "@/stores/queryStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { createGroupTabBarPortal, GROUP_TAB_BAR_PORTAL } from "./groupTabBarPortal";
import { hasFocusableQueryResult, hasQueryOutput } from "@/lib/query/queryOutput";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { beginPanelResize, endPanelResize } from "@/lib/app/panelResizeState";
import { Button } from "@/components/ui/button";
import EditorGroup from "./EditorGroup.vue";
import QueryResultSurface from "./QueryResultSurface.vue";
import { createContentSurfaceEventForwarders } from "@/lib/tabs/contentSurfaceEvents";
import type { ContentAreaSurfaceEmits, ContentAreaSurfaceProps, StatementRange } from "./querySurfaces";
import type { QueryTab, TableInfoTab } from "@/types/database";
import type { AiConversationBinding } from "@/lib/ai/aiConversationBinding";
import { isObjectDependencySection } from "@/lib/database/objectDependencyDetails";

defineOptions({ inheritAttrs: false });

const props = defineProps<
  Omit<ContentAreaSurfaceProps, "activeTab"> & {
    activeTab?: QueryTab;
    showTabNavigation?: boolean;
    tabBarWidth?: number;
    tabBarCollapsed?: boolean;
    canDetachTabs?: boolean;
    detachedDropTarget?: boolean;
    /** Render only the groups' tab strips (a plugin workbench tab owns the layout). */
    contentSuppressed?: boolean;
  }
>();
const emit = defineEmits<
  ContentAreaSurfaceEmits & {
    "toggle-zen-mode": [];
    "start-resize": [event: PointerEvent];
    "toggle-collapse": [];
    "detach-tab": [tab: QueryTab];
  }
>();

const attrs = useAttrs();
const workspaceClass = computed(() => (typeof attrs.class === "string" ? attrs.class : undefined));
const surfaceProps = computed(() => ({
  activeTab: props.activeTab,
  activeConnection: props.activeConnection,
  hasExecutableSql: props.hasExecutableSql,
  activeOutputView: props.activeOutputView,
  formatSqlRequest: props.formatSqlRequest,
  compressSqlRequest: props.compressSqlRequest,
  keywordCaseRequest: props.keywordCaseRequest,
  blockDangerousRedisCommands: props.blockDangerousRedisCommands,
  zenMode: props.zenMode,
}));
const contentEmits = createContentSurfaceEventForwarders(emit);
const editorGroupBindings = computed(() => ({ ...surfaceProps.value, ...contentEmits }));

defineExpose({
  tabIdsInDisplayOrder: () => queryStore.groups.flatMap((group) => groupRefs.get(group.id)?.tabIdsInDisplayOrder() ?? group.tabIds),
  copyActiveResult,
  focusResultGrid,
  focusSqlEditor,
  focusActiveTabSurface,
  focusSearch: (target: Element | null = null) => {
    const element = commandTargetElement(target);
    if (sharedResultOwnsTarget(element)) {
      return resultSurfaceRef.value?.focusSearch(element) ?? false;
    }
    const group = groupForElement(element) ?? activeEditorGroup();
    return group?.focusSearch(element) ?? false;
  },
  focusWhere: () => activeEditorGroup()?.focusWhere() ?? false,
  openGoToColumn: () => activeEditorGroup()?.openGoToColumn() ?? false,
  openConnectionPicker: () => activeEditorGroup()?.openConnectionPicker() ?? false,
  openDatabasePicker: () => activeEditorGroup()?.openDatabasePicker() ?? false,
  openSchemaPicker: () => activeEditorGroup()?.openSchemaPicker() ?? false,
  openTableStructureEditor: (initialTab?: TableInfoTab) => activeEditorGroup()?.openTableStructureEditor?.(initialTab) ?? false,
  commitTransaction: () => activeEditorGroup()?.commitTransaction() ?? false,
  copyResultColumn: (column: number) => activeEditorGroup()?.copyResultColumn(column) ?? false,
  refreshData: (target: Element | null = null) => {
    const element = commandTargetElement(target);
    if (element?.closest("[data-shared-result-surface]")) {
      return resultSurfaceRef.value?.refreshData() ?? false;
    }
    const group = groupForElement(element) ?? activeEditorGroup();
    return group?.refreshData() ?? resultSurfaceRef.value?.refreshData() ?? false;
  },
  toggleResultsPane: () => (sharedResultTab.value ? toggleSharedResultsPane() : (activeEditorGroup()?.toggleResultsPane() ?? false)),
  refreshQueryEditorCompletionCache: () => activeEditorGroup()?.refreshQueryEditorCompletionCache() ?? false,
  handleModRTarget: (target: Element) => {
    if (sharedResultOwnsTarget(target)) {
      return resultSurfaceRef.value?.handleModRTarget(target) ?? false;
    }
    const group = groupForElement(target) ?? activeEditorGroup();
    return group?.handleModRTarget(target) ?? false;
  },
  requestQueryEditorExecute: (tabId?: string) => editorGroupForTab(tabId)?.requestQueryEditorExecute() ?? false,
  requestQueryEditorExecuteAll: (tabId?: string) => editorGroupForTab(tabId)?.requestQueryEditorExecuteAll() ?? false,
  captureQueryEditorExecutionSnapshot: (tabId?: string) => editorGroupForTab(tabId)?.captureQueryEditorExecutionSnapshot(),
  requestQueryEditorExecuteInNewResultTab: (tabId?: string) => editorGroupForTab(tabId)?.requestQueryEditorExecuteInNewResultTab() ?? false,
  requestQueryEditorPreviewChanges: (stackSql?: string) => activeEditorGroup()?.requestQueryEditorPreviewChanges(stackSql) ?? false,
  shouldBlockQueryEditorExecutionShortcut: (event: KeyboardEvent) => activeEditorGroup()?.shouldBlockQueryEditorExecutionShortcut(event) ?? false,
  cancelQueryEditorExecutionViewport: (requestId: number) => activeEditorGroup()?.cancelQueryEditorExecutionViewport(requestId) ?? false,
  acceptQueryEditorExecutionViewport: (requestId: number) => activeEditorGroup()?.acceptQueryEditorExecutionViewport(requestId) ?? false,
  pasteClipboardAsSqlInCondition: () => activeEditorGroup()?.pasteClipboardAsSqlInCondition() ?? Promise.resolve(false),
  applyTableStructureChanges: () => {
    const group = groupForElement(commandTargetElement(null));
    return group?.applyTableStructureChanges() ?? activeEditorGroup()?.applyTableStructureChanges() ?? Promise.resolve(false);
  },
  // Redis's logical DB is part of the target, so a visible tab on another DB
  // must be refused even when it shares the same connection.
  insertRedisCommand: (command: string, target: AiConversationBinding) => (groupForElement(commandTargetElement(null)) ?? activeEditorGroup())?.insertRedisCommand(command, target) ?? Promise.resolve(false),
  executeRedisCommand: (command: string, target: AiConversationBinding) => (groupForElement(commandTargetElement(null)) ?? activeEditorGroup())?.executeRedisCommand(command, target) ?? Promise.resolve(false),
  isRedisConsoleReady: (target: AiConversationBinding) => (groupForElement(commandTargetElement(null)) ?? activeEditorGroup())?.isRedisConsoleReady(target) ?? false,
});

const { t } = useI18n();
const queryStore = useQueryStore();
const settingsStore = useSettingsStore();
const isVerticalTabLayout = computed(() => settingsStore.editorSettings.tabPlacement === "left" || settingsStore.editorSettings.tabPlacement === "right");
const verticalTabsWithSuppressedContent = computed(() => props.contentSuppressed && isVerticalTabLayout.value);
const globalTabBarPortal = inject(GROUP_TAB_BAR_PORTAL, null);
const workspaceTabBarPortal = createGroupTabBarPortal(isVerticalTabLayout);
// A special page owns navigation while active. Otherwise side tabs stay
// outside the editor/result split, and horizontal tabs return to their group.
const providedPortal = {
  active: computed(() => !!globalTabBarPortal?.active.value || isVerticalTabLayout.value),
  get targets() {
    return globalTabBarPortal?.active.value ? globalTabBarPortal.targets : workspaceTabBarPortal.targets;
  },
};
provide(GROUP_TAB_BAR_PORTAL, providedPortal);
const tabNavigationStyle = computed(() => {
  const width = props.tabBarCollapsed ? "var(--collapsed-tab-rail-width)" : `${props.tabBarWidth ?? 240}px`;
  return { width, flex: `0 0 ${width}` };
});
function setTabBarTarget(groupId: string, element: unknown) {
  if (element instanceof HTMLElement) workspaceTabBarPortal.targets.set(groupId, element);
  else workspaceTabBarPortal.targets.delete(groupId);
}
const focusedTab = computed<QueryTab | undefined>(() => queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId));
const activeQueryTab = computed<QueryTab | undefined>(() => (focusedTab.value?.mode === "query" ? focusedTab.value : undefined));
const lastFocusedQueryTabId = ref<string>();
watch(
  () => activeQueryTab.value?.id,
  (tabId) => {
    if (tabId) lastFocusedQueryTabId.value = tabId;
  },
  { immediate: true, flush: "sync" },
);

const splitQueryTabs = computed(() => {
  if (!settingsStore.editorSettings.splitQueryResults || queryStore.groups.length < 2) return [];
  const visibleTabs = new Set(queryStore.groups.map((group) => group.activeTabId));
  return queryStore.tabs.filter((tab) => tab.mode === "query" && visibleTabs.has(tab.id));
});
const resultFullscreen = ref(false);
const showResultsInGroups = computed(() => splitQueryTabs.value.length > 1 && !resultFullscreen.value);

const sharedResultTab = computed<QueryTab | undefined>(() => {
  if (showResultsInGroups.value) return undefined;
  if (activeQueryTab.value) return activeQueryTab.value;
  if (focusedTab.value?.mode !== "data" || queryStore.groups.length < 2) return undefined;
  const visibleTabIds = new Set(queryStore.groups.map((group) => group.activeTabId));
  const queries = queryStore.tabs.filter((tab) => tab.mode === "query" && visibleTabIds.has(tab.id) && hasQueryOutput(tab) && !isObjectDependencySection(tab));
  return queries.find((tab) => tab.id === lastFocusedQueryTabId.value) ?? queries[0];
});
const sharedResultConnection = computed<ContentAreaSurfaceProps["activeConnection"]>(() => {
  const tab: QueryTab | undefined = sharedResultTab.value;
  if (!tab) return undefined;
  return tab.id === queryStore.activeTabId ? props.activeConnection : useConnectionStore().getConfig(tab.connectionId);
});
const sharedResultOutputView = computed<ContentAreaSurfaceProps["activeOutputView"]>(() => (activeQueryTab.value ? props.activeOutputView : (sharedResultTab.value?.uiState?.activeOutputView ?? "result")));
const resultSurfaceBindings = computed(() => ({
  ...surfaceProps.value,
  ...contentEmits,
  activeTab: sharedResultTab.value!,
  activeConnection: sharedResultConnection.value,
  activeOutputView: sharedResultOutputView.value,
}));
const hasSharedOutput = computed(() => hasQueryOutput(sharedResultTab.value));

function focusSharedResultOwner() {
  const tab = sharedResultTab.value;
  if (tab && tab.id !== queryStore.activeTabId) queryStore.activateTab(tab.id);
}

function sharedResultOwnsTarget(target: Element | null): boolean {
  // A cell-detail editor is portaled to the body. Its originating grid had
  // focus when it opened, so the focused tab disambiguates the two grids.
  return !showResultsInGroups.value && (!!target?.closest("[data-shared-result-surface]") || (!!activeQueryTab.value && !!target?.closest("[data-cell-detail-editor-root]")));
}

const SHARED_RESULT_PANE_MIN_SIZE = 12;
const SHARED_RESULT_PANE_MAX_SIZE = 80;
const SHARED_RESULT_PANE_DEFAULT_SIZE = 32;
const SHARED_RESULT_PANE_STORAGE_KEY = "dbx-shared-results-pane-size";
const storedResultPaneSize = Number(safeLocalStorageGet(SHARED_RESULT_PANE_STORAGE_KEY));
const resultPaneSize = ref(Number.isFinite(storedResultPaneSize) && storedResultPaneSize >= SHARED_RESULT_PANE_MIN_SIZE && storedResultPaneSize <= SHARED_RESULT_PANE_MAX_SIZE ? storedResultPaneSize : SHARED_RESULT_PANE_DEFAULT_SIZE);
const showResultPane = computed({
  get: () => sharedResultTab.value?.uiState?.resultPaneOpen ?? true,
  set: (open: boolean) => {
    const tab = sharedResultTab.value;
    if (tab) queryStore.updateTabUiState(tab.id, { resultPaneOpen: open });
  },
});
const isResultPaneVisible = computed(() => hasSharedOutput.value && showResultPane.value && !isObjectDependencySection(sharedResultTab.value!));
provide(
  QUERY_SEARCH_SCOPE,
  createQuerySearchScope((tabId) => {
    if (props.contentSuppressed || resultFullscreen.value) return false;
    if (showResultsInGroups.value) return splitQueryTabs.value.some((tab) => tab.id === tabId && hasQueryOutput(tab) && tab.uiState?.resultPaneOpen !== false);
    return isResultPaneVisible.value && sharedResultTab.value?.id === tabId;
  }),
);
let resultFullscreenButton: HTMLElement | undefined;
let resultFullscreenTabId: string | undefined;

function closeResultFullscreen(restoreFocus = false) {
  resultFullscreen.value = false;
  const button = resultFullscreenButton;
  resultFullscreenButton = undefined;
  resultFullscreenTabId = undefined;
  if (restoreFocus) {
    void nextTick(() => {
      if (button?.isConnected) button.focus({ preventScroll: true });
      else activeEditorGroup()?.focusSqlEditor();
    });
  }
}

function toggleResultFullscreen(button: HTMLElement) {
  if (resultFullscreen.value) {
    closeResultFullscreen(true);
  } else if (isResultPaneVisible.value || showResultsInGroups.value) {
    const tab = showResultsInGroups.value ? activeQueryTab.value : sharedResultTab.value;
    if (!tab) return;
    resultFullscreenButton = button;
    resultFullscreenTabId = tab.id;
    resultFullscreen.value = true;
    void nextTick(() => {
      const focusTarget = button.isConnected ? button : document.querySelector<HTMLElement>("[data-shared-result-surface] [data-result-fullscreen-toggle]");
      focusTarget?.focus({ preventScroll: true });
    });
  }
}

function onResultEscape(event: KeyboardEvent) {
  if (!resultFullscreen.value || event.defaultPrevented) return;
  event.preventDefault();
  event.stopPropagation();
  closeResultFullscreen(true);
}

function withResultFullscreenClosed(action: () => boolean): boolean {
  if (!resultFullscreen.value) return action();
  closeResultFullscreen();
  void nextTick(action);
  return true;
}

watch([() => sharedResultTab.value?.id, isResultPaneVisible, () => props.contentSuppressed], ([tabId, visible, suppressed]) => {
  if (resultFullscreen.value && (tabId !== resultFullscreenTabId || !visible || suppressed)) closeResultFullscreen();
});

// Keep the pane mounted, but apply its target size immediately so available
// results never wait for an expansion animation before becoming visible.
const resultPaneTargetSize = computed(() => (isResultPaneVisible.value ? resultPaneSize.value : 0));
const editorPaneSize = computed(() => 100 - resultPaneTargetSize.value);

/**
 * Single toggle entry point for the shared result pane. Reached from the
 * keyboard shortcut (exposed toggleResultsPane) and from the shared surface's
 * "hide results" chevron, which bubbles a toggleResultsPane event up through
 * ContentArea → QueryResultSurface. Non-query tabs (data etc.) render a plain
 * ContentArea and keep their own per-tab resultsPaneOpen collapse behavior.
 */
function toggleSharedResultsPane(): boolean {
  if (!hasSharedOutput.value) return false;
  showResultPane.value = !showResultPane.value;
  return true;
}

let copyRequest = 0;
function copyActiveResult(): boolean {
  const tab = activeQueryTab.value;
  if (props.contentSuppressed || !tab || !hasFocusableQueryResult(tab) || isObjectDependencySection(tab)) return false;
  const request = ++copyRequest;
  const result = tab.result;
  const generation = tab.resultViewGeneration;
  const isValid = () => request === copyRequest && !props.contentSuppressed && activeQueryTab.value?.id === tab.id && activeQueryTab.value.result === result && activeQueryTab.value.resultViewGeneration === generation;
  if (showResultsInGroups.value) return activeEditorGroup()?.copyActiveResult(isValid) ?? false;
  // A collapsed pane is unmounted. Restore it without focusing the grid or
  // synthesizing a selection in either the editor or the result table.
  showResultPane.value = true;
  void nextTick(() => {
    if (isValid()) resultSurfaceRef.value?.copyActiveResult(isValid);
  });
  return true;
}
watch([() => activeQueryTab.value?.id, () => activeQueryTab.value?.result, () => activeQueryTab.value?.resultViewGeneration, () => props.contentSuppressed], () => ++copyRequest, { flush: "sync" });
onBeforeUnmount(() => ++copyRequest);

let focusRequest = 0;
function focusResultGrid(): boolean {
  const tab = activeQueryTab.value;
  if (props.contentSuppressed || !tab || !hasFocusableQueryResult(tab) || isObjectDependencySection(tab)) return false;
  const request = ++focusRequest;
  if (showResultsInGroups.value) return activeEditorGroup()?.focusResultGrid() ?? false;
  const result = tab.result;
  showResultPane.value = true;
  void nextTick(() => {
    if (request === focusRequest && activeQueryTab.value?.id === tab.id && activeQueryTab.value.result === result && isResultPaneVisible.value) {
      resultSurfaceRef.value?.focusResultGrid();
    }
  });
  return true;
}

function focusSqlEditor(): boolean {
  if (props.contentSuppressed) return false;
  ++focusRequest;
  resultSurfaceRef.value?.cancelResultGridFocus();
  if (showResultsInGroups.value) activeEditorGroup()?.cancelResultGridFocus();
  return withResultFullscreenClosed(() => activeEditorGroup()?.focusSqlEditor() ?? false);
}

function focusActiveTabSurface(tabId: string): boolean {
  if (props.contentSuppressed || queryStore.activeTabId !== tabId) return false;
  ++focusRequest;
  resultSurfaceRef.value?.cancelResultGridFocus();
  return withResultFullscreenClosed(() => queryStore.activeTabId === tabId && (activeEditorGroup()?.focusActiveSurface() ?? false));
}

// Restores the pre-split "running a query re-expands the results pane"
// behavior (see issue #6193): a collapsed shared pane comes back when the
// active tab starts executing.
watch(
  () => [sharedResultTab.value?.id, sharedResultTab.value?.isExecuting, sharedResultTab.value?.isExplaining] as const,
  ([, isExecuting, isExplaining]) => {
    if (isExecuting || isExplaining) showResultPane.value = true;
  },
);
// Entrance choreography is hydration-gated: groups present at first render
// never animate (no load choreography); only groups created later — by a
// split — materialize from their owner's side of the divider.
const hydrated = ref(false);
const initialGroupIds = new Set(queryStore.groups.map((group) => group.id));
onMounted(() => {
  void nextTick(() => {
    hydrated.value = true;
  });
});
function paneEnterClass(groupId: string): string | undefined {
  if (!hydrated.value || initialGroupIds.has(groupId)) {
    return undefined;
  }
  return queryStore.orientation === "horizontal" ? "workspace-pane-enter workspace-pane-enter--from-top" : "workspace-pane-enter workspace-pane-enter--from-left";
}
let splitterDragging = false;
let editorFocusedBeforeResize: HTMLElement | null = null;
const splitterEndEvents = ["mouseup", "touchend", "touchcancel", "pointerup", "pointercancel"] as const;
function onWorkspaceSplitterStart(event: MouseEvent | TouchEvent) {
  const splitter = event.target instanceof Element ? event.target.closest(".splitpanes__splitter") : null;
  if (!splitter?.parentElement?.matches(".sql-editor-workspace-split, .sql-editor-groups") || splitterDragging) return;
  if (event.type === "mousedown") {
    event.preventDefault();
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.matches(".cm-content") && splitter.closest(".sql-editor-workspace-split")?.contains(focused)) {
      // Splitpanes clears the native selection during a drag. If CodeMirror
      // still has focus, it can read that change back into its editor state.
      editorFocusedBeforeResize = focused;
      focused.blur();
    }
  }
  splitterDragging = true;
  beginPanelResize();
  for (const eventName of splitterEndEvents) document.addEventListener(eventName, onWorkspaceSplitterEnd, true);
  window.addEventListener("blur", onWorkspaceSplitterEnd);
}

function onWorkspaceSplitterEnd() {
  if (!splitterDragging) return;
  splitterDragging = false;
  for (const eventName of splitterEndEvents) document.removeEventListener(eventName, onWorkspaceSplitterEnd, true);
  window.removeEventListener("blur", onWorkspaceSplitterEnd);
  endPanelResize();
  const editor = editorFocusedBeforeResize;
  editorFocusedBeforeResize = null;
  if (editor) {
    // Splitpanes clears the native selection again on mouseup. Restore
    // focus only after that handler and only if focus has stayed on the body.
    queueMicrotask(() => {
      if (editor.isConnected && document.hasFocus() && document.activeElement === document.body) editor.focus({ preventScroll: true });
    });
  }
}

onBeforeUnmount(onWorkspaceSplitterEnd);
watch(() => props.contentSuppressed, onWorkspaceSplitterEnd);

function onSharedResultResized(payload: { panes: { size: number }[] }) {
  const resultPane = payload.panes[1];
  if (resultPane?.size != null && resultPane.size >= SHARED_RESULT_PANE_MIN_SIZE && resultPane.size <= SHARED_RESULT_PANE_MAX_SIZE) {
    resultPaneSize.value = resultPane.size;
    safeLocalStorageSet(SHARED_RESULT_PANE_STORAGE_KEY, String(resultPane.size));
  }
}
const groupRefs = new Map<string, InstanceType<typeof EditorGroup>>();
const resultSurfaceRef = ref<InstanceType<typeof QueryResultSurface> | null>(null);
function setGroupRef(groupId: string, el: unknown) {
  if (el) {
    groupRefs.set(groupId, el as InstanceType<typeof EditorGroup>);
  } else {
    groupRefs.delete(groupId);
  }
}
function activeEditorGroup() {
  const group = queryStore.groups.find((item) => item.id === queryStore.focusedGroupId) ?? queryStore.groups[0];
  return group ? (groupRefs.get(group.id) ?? null) : null;
}
function editorGroupForTab(tabId?: string): InstanceType<typeof EditorGroup> | null {
  if (!tabId) return activeEditorGroup();
  const group = queryStore.groups.find((item) => item.activeTabId === tabId);
  return group ? (groupRefs.get(group.id) ?? null) : null;
}
function groupForElement(element: Element | null): InstanceType<typeof EditorGroup> | null {
  const groupElement = element?.closest<HTMLElement>("[data-group-id]");
  const groupId = groupElement?.dataset.groupId;
  return groupId ? (groupRefs.get(groupId) ?? null) : null;
}

/**
 * Resolves the command target element for a global keyboard command: the
 * caller-supplied event target when available, otherwise the live focus.
 */
function commandTargetElement(target: Element | null): Element | null {
  if (target) {
    return target;
  }
  return document.activeElement instanceof Element ? document.activeElement : null;
}
function handlePreviewStatement(tabId: string, range: StatementRange | null): boolean {
  for (const group of groupRefs.values()) {
    if (group.previewStatementRange(tabId, range)) {
      return true;
    }
  }
  return false;
}
function handleFocusStatement(tabId: string, range: StatementRange | null): boolean {
  for (const group of groupRefs.values()) {
    if (group.focusStatementRange(tabId, range)) {
      return true;
    }
  }
  return false;
}
function handleFocusErrorOffset(tabId: string, offset: number): boolean {
  for (const group of groupRefs.values()) {
    if (group.focusErrorPosition(tabId, offset)) {
      return true;
    }
  }
  return false;
}
</script>

<template>
  <div
    class="sql-editor-workspace relative flex min-h-0 min-w-0 overflow-hidden"
    :class="[verticalTabsWithSuppressedContent ? 'h-full flex-none' : contentSuppressed ? 'h-auto' : 'h-full flex-1', workspaceClass, settingsStore.editorSettings.tabPlacement === 'right' ? 'flex-row-reverse' : 'flex-row']"
  >
    <div v-show="isVerticalTabLayout && showTabNavigation !== false" data-workspace-tab-navigation class="flex min-h-0 shrink-0 flex-col overflow-hidden" :style="tabNavigationStyle">
      <div v-for="group in queryStore.groups" :key="group.id" :ref="(element) => setTabBarTarget(group.id, element)" :data-workspace-tab-target="group.id" class="flex min-h-0 min-w-0 flex-1" @pointerdown.capture="queryStore.focusGroup(group.id)" @focusin="queryStore.focusGroup(group.id)" />
    </div>
    <div data-workspace-content class="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" :class="{ hidden: verticalTabsWithSuppressedContent }">
      <!-- Suppressed mode: a plugin workbench tab owns the layout. Render the
           groups' tab strips directly (no Splitpanes, no shared result pane) so
           App.vue's always-mounted plugin layer can fill the remaining column
           while the strips stay visible and switchable. -->
      <template v-if="contentSuppressed">
        <EditorGroup
          v-for="group in queryStore.groups"
          :key="group.id"
          :ref="(el: unknown) => setGroupRef(group.id, el)"
          :group-id="group.id"
          :tab-ids="group.tabIds"
          :active-tab-id="group.activeTabId"
          :tab-bar-width="tabBarWidth"
          :tab-bar-collapsed="tabBarCollapsed"
          :can-detach-tabs="canDetachTabs"
          :detached-drop-target="detachedDropTarget"
          :content-suppressed="true"
          :show-tab-navigation="showTabNavigation"
          v-bind="editorGroupBindings"
          @focus-group="queryStore.focusGroup($event)"
          @activate-tab="queryStore.activateTabInGroup(group.id, $event)"
          @toggle-zen-mode="emit('toggle-zen-mode')"
          @start-resize="emit('start-resize', $event)"
          @toggle-collapse="emit('toggle-collapse')"
          @detach-tab="emit('detach-tab', $event)"
        />
      </template>
      <Splitpanes
        v-else
        :horizontal="!settingsStore.editorSettings.queryResultsOnRight"
        class="sql-editor-workspace-split flex-1 min-h-0"
        :class="{ 'result-pane-collapsed': resultPaneTargetSize === 0 }"
        @mousedown.capture="onWorkspaceSplitterStart"
        @touchstart.capture="onWorkspaceSplitterStart"
        @resized="onSharedResultResized"
      >
        <Pane class="min-h-0 min-w-0" :size="editorPaneSize" :min-size="100 - SHARED_RESULT_PANE_MAX_SIZE">
          <Splitpanes
            :horizontal="queryStore.orientation === 'horizontal'"
            class="sql-editor-groups h-full min-h-0"
            @resized="
              (event: { panes: Array<{ size: number }> }) => {
                queryStore.sizes = event.panes.map((pane) => pane.size);
              }
            "
          >
            <Pane v-for="group in queryStore.groups" :key="group.id" :size="queryStore.sizes[queryStore.groups.indexOf(group)] ?? undefined" :min-size="10" class="min-h-0 min-w-0" :class="paneEnterClass(group.id)">
              <EditorGroup
                :ref="(el: unknown) => setGroupRef(group.id, el)"
                :group-id="group.id"
                :tab-ids="group.tabIds"
                :active-tab-id="group.activeTabId"
                :show-tab-navigation="showTabNavigation"
                :show-query-results="showResultsInGroups"
                @open-result-fullscreen="toggleResultFullscreen"
                :tab-bar-width="tabBarWidth"
                :tab-bar-collapsed="tabBarCollapsed"
                :can-detach-tabs="canDetachTabs"
                :detached-drop-target="detachedDropTarget"
                class="h-full"
                v-bind="editorGroupBindings"
                @focus-group="queryStore.focusGroup($event)"
                @activate-tab="queryStore.activateTabInGroup(group.id, $event)"
                @toggle-zen-mode="emit('toggle-zen-mode')"
                @start-resize="emit('start-resize', $event)"
                @toggle-collapse="emit('toggle-collapse')"
                @detach-tab="emit('detach-tab', $event)"
              >
                <template #empty><slot name="empty" /></template>
              </EditorGroup>
            </Pane>
          </Splitpanes>
        </Pane>
        <Pane class="min-h-0 min-w-0" :size="resultPaneTargetSize" :min-size="resultPaneTargetSize > 0 ? SHARED_RESULT_PANE_MIN_SIZE : 0" :max-size="SHARED_RESULT_PANE_MAX_SIZE">
          <Teleport v-if="isResultPaneVisible" to="body" :disabled="!resultFullscreen">
            <FocusScope as-child :present="resultFullscreen" :trapped="resultFullscreen" :loop="resultFullscreen" @mount-auto-focus.prevent @unmount-auto-focus.prevent>
              <div
                data-shared-result-surface
                class="h-full min-h-0 overflow-hidden"
                :class="resultFullscreen ? 'fixed inset-0 z-40 bg-background' : undefined"
                :role="resultFullscreen ? 'dialog' : undefined"
                :aria-modal="resultFullscreen || undefined"
                :aria-label="resultFullscreen ? t('editor.fullscreenResultsPane') : undefined"
                @pointerdown.capture="focusSharedResultOwner"
                @focusin="focusSharedResultOwner"
                @keydown.esc="onResultEscape"
              >
                <QueryResultSurface
                  ref="resultSurfaceRef"
                  v-bind="resultSurfaceBindings"
                  :fullscreen="resultFullscreen"
                  class="h-full"
                  @toggle-results-pane="toggleSharedResultsPane"
                  @toggle-result-fullscreen="toggleResultFullscreen"
                  @preview-statement="(tabId, range) => handlePreviewStatement(tabId, range)"
                  @focus-statement="(tabId, range) => withResultFullscreenClosed(() => handleFocusStatement(tabId, range))"
                  @focus-error-offset="(tabId, offset) => withResultFullscreenClosed(() => handleFocusErrorOffset(tabId, offset))"
                />
              </div>
            </FocusScope>
          </Teleport>
        </Pane>
      </Splitpanes>
      <!-- The shared surface unmounts when collapsed, so the mouse re-show
         affordance lives here, outside the collapsible pane. -->
      <Button
        v-if="hasSharedOutput && !showResultPane"
        type="button"
        variant="secondary"
        size="sm"
        class="absolute bottom-3 right-3 z-20 h-7 gap-1.5 rounded-full border bg-background/95 px-3 text-xs shadow-lg hover:bg-accent"
        :title="t('editor.showResultsPane')"
        :aria-label="t('editor.showResultsPane')"
        @click="showResultPane = true"
      >
        {{ t("editor.showResultsPane") }}
      </Button>
    </div>
  </div>
</template>
