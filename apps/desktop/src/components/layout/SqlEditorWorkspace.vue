<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowReactive, useAttrs, watch } from "vue";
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
import { createContentSurfaceEventForwarders, type ContentSurfaceEventForwarders } from "@/lib/tabs/contentSurfaceEvents";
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
    const result = resultSurfaceForElement(element);
    if (result) return result.focusSearch(element);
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
    const result = resultSurfaceForElement(element);
    if (result) return result.refreshData();
    const group = groupForElement(element) ?? activeEditorGroup();
    return group?.refreshData() ?? resultSurfaceForTab(sharedResultTab.value)?.refreshData() ?? false;
  },
  toggleResultsPane: () => {
    const tab = usesSideBySideResults.value ? activeQueryTab.value : sharedResultTab.value;
    return tab ? toggleResultsForTab(tab) : (activeEditorGroup()?.toggleResultsPane() ?? false);
  },
  refreshQueryEditorCompletionCache: () => activeEditorGroup()?.refreshQueryEditorCompletionCache() ?? false,
  handleModRTarget: (target: Element) => {
    const result = resultSurfaceForElement(target);
    if (result) return result.handleModRTarget(target);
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
const connectionStore = useConnectionStore();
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

const usesSideBySideResults = computed(() => queryStore.groups.length > 1 && queryStore.orientation === "vertical");
const groupQueryTabs = computed(() => {
  if (!usesSideBySideResults.value) return new Map<string, QueryTab>();
  const tabsById = new Map(queryStore.tabs.map((tab) => [tab.id, tab]));
  const visibleQueries = new Map<string, QueryTab>();
  for (const group of queryStore.groups) {
    const tab = group.activeTabId ? tabsById.get(group.activeTabId) : undefined;
    if (tab?.mode === "query") visibleQueries.set(group.id, tab);
  }
  return visibleQueries;
});
const SHARED_RESULT_HOST = "shared";
const resultTargets = shallowReactive(new Map<string, HTMLElement>());
const resultSurfaces = new Map<string, InstanceType<typeof QueryResultSurface>>();
const localResultPaneSizes = shallowReactive(new Map<string, number>());

const sharedResultTab = computed<QueryTab | undefined>(() => {
  if (usesSideBySideResults.value) return undefined;
  if (activeQueryTab.value) return activeQueryTab.value;
  if (focusedTab.value?.mode !== "data" || queryStore.groups.length < 2) return undefined;
  const visibleTabIds = new Set(queryStore.groups.map((group) => group.activeTabId));
  const queries = queryStore.tabs.filter((tab) => tab.mode === "query" && visibleTabIds.has(tab.id) && hasQueryOutput(tab) && !isObjectDependencySection(tab));
  return queries.find((tab) => tab.id === lastFocusedQueryTabId.value) ?? queries[0];
});
function resultSurfaceBindings(tab: QueryTab): ContentAreaSurfaceProps & ContentSurfaceEventForwarders {
  const focused = tab.id === queryStore.activeTabId;
  return {
    ...surfaceProps.value,
    ...contentEmits,
    activeTab: tab,
    activeConnection: focused ? props.activeConnection : connectionStore.getConfig(tab.connectionId),
    activeOutputView: focused ? props.activeOutputView : (tab.uiState?.activeOutputView ?? "result"),
  };
}

const resultHosts = computed<Array<{ key: string; tab: QueryTab; target: HTMLElement | undefined }>>(() => {
  if (props.contentSuppressed) return [];
  if (usesSideBySideResults.value) {
    return Array.from(groupQueryTabs.value, ([key, tab]) => ({ key, tab, target: resultTargets.get(key) }));
  }
  const tab = sharedResultTab.value;
  return tab ? [{ key: SHARED_RESULT_HOST, tab, target: resultTargets.get(SHARED_RESULT_HOST) }] : [];
});

function setResultTarget(key: string, target: unknown) {
  if (target instanceof HTMLElement) resultTargets.set(key, target);
  else resultTargets.delete(key);
}

function setResultSurface(key: string, surface: unknown) {
  if (surface) resultSurfaces.set(key, surface as InstanceType<typeof QueryResultSurface>);
  else resultSurfaces.delete(key);
}

function resultSurfaceForTab(tab: QueryTab | undefined) {
  const host = tab && resultHosts.value.find((entry) => entry.tab.id === tab.id);
  return host ? resultSurfaces.get(host.key) : undefined;
}

function resultSurfaceForElement(target: Element | null) {
  const host = target?.closest<HTMLElement>("[data-workspace-result-host]")?.dataset.workspaceResultHost;
  if (host) return resultSurfaces.get(host);
  // A portaled cell editor belongs to the result whose group was focused when
  // it opened, even though its DOM lives beside the workspace.
  if (target?.closest("[data-cell-detail-editor-root]")) return resultSurfaceForTab(activeQueryTab.value);
}

function focusResultOwner(tab: QueryTab) {
  if (tab.id !== queryStore.activeTabId) queryStore.activateTab(tab.id);
}

const SHARED_RESULT_PANE_MIN_SIZE = 12;
const SHARED_RESULT_PANE_MAX_SIZE = 80;
const SHARED_RESULT_PANE_DEFAULT_SIZE = 32;
const SHARED_RESULT_PANE_STORAGE_KEY = "dbx-shared-results-pane-size";
const storedResultPaneSize = Number(safeLocalStorageGet(SHARED_RESULT_PANE_STORAGE_KEY));
const resultPaneSize = ref(Number.isFinite(storedResultPaneSize) && storedResultPaneSize >= SHARED_RESULT_PANE_MIN_SIZE && storedResultPaneSize <= SHARED_RESULT_PANE_MAX_SIZE ? storedResultPaneSize : SHARED_RESULT_PANE_DEFAULT_SIZE);

function resultPaneAvailable(tab?: QueryTab): tab is QueryTab {
  return !!tab && hasQueryOutput(tab) && !isObjectDependencySection(tab);
}

function resultPaneVisible(tab?: QueryTab): boolean {
  return resultPaneAvailable(tab) && tab.uiState?.resultPaneOpen !== false;
}

function toggleResultsForTab(tab: QueryTab): boolean {
  if (!resultPaneAvailable(tab)) return false;
  queryStore.updateTabUiState(tab.id, { resultPaneOpen: !resultPaneVisible(tab) });
  return true;
}

const fullscreenResultTabId = ref<string>();
provide(
  QUERY_SEARCH_SCOPE,
  createQuerySearchScope((tabId) => fullscreenResultTabId.value === undefined && resultHosts.value.some(({ tab }) => tab.id === tabId && resultPaneVisible(tab))),
);
let resultFullscreenButton: HTMLElement | undefined;

function closeResultFullscreen(restoreFocus = false) {
  fullscreenResultTabId.value = undefined;
  const button = resultFullscreenButton;
  resultFullscreenButton = undefined;
  if (restoreFocus) void nextTick(() => button?.focus({ preventScroll: true }));
}

function toggleResultFullscreen(tab: QueryTab, button: HTMLElement) {
  if (fullscreenResultTabId.value === tab.id) {
    closeResultFullscreen(true);
  } else if (resultPaneVisible(tab)) {
    resultFullscreenButton = button;
    fullscreenResultTabId.value = tab.id;
    void nextTick(() => button.focus({ preventScroll: true }));
  }
}

function onResultEscape(event: KeyboardEvent) {
  if (!fullscreenResultTabId.value || event.defaultPrevented) return;
  event.preventDefault();
  event.stopPropagation();
  closeResultFullscreen(true);
}

function withResultFullscreenClosed(action: () => boolean): boolean {
  if (!fullscreenResultTabId.value) return action();
  closeResultFullscreen();
  void nextTick(action);
  return true;
}

watch(
  () => {
    const tabId = fullscreenResultTabId.value;
    if (!tabId) return true;
    const host = resultHosts.value.find(({ tab }) => tab.id === tabId);
    return queryStore.activeTabId === tabId && !!host && resultPaneVisible(host.tab);
  },
  (stillVisible) => {
    if (!stillVisible) closeResultFullscreen();
  },
);

const resultPaneTargetSize = computed(() => (resultPaneVisible(sharedResultTab.value) ? resultPaneSize.value : 0));
const editorPaneSize = computed(() => 100 - resultPaneTargetSize.value);

function localResultPaneSize(groupId: string): number {
  if (!resultPaneVisible(groupQueryTabs.value.get(groupId))) return 0;
  return localResultPaneSizes.get(groupId) ?? resultPaneSize.value;
}

function onLocalResultResized(groupId: string, payload: { panes: { size: number }[] }) {
  const paneSize = payload.panes[1]?.size;
  if (paneSize != null && paneSize >= SHARED_RESULT_PANE_MIN_SIZE && paneSize <= SHARED_RESULT_PANE_MAX_SIZE) {
    localResultPaneSizes.set(groupId, paneSize);
  }
}

watch(
  () => queryStore.groups.map((group) => group.id),
  (ids) => {
    for (const key of localResultPaneSizes.keys()) if (!ids.includes(key)) localResultPaneSizes.delete(key);
  },
);

let copyRequest = 0;
function copyActiveResult(): boolean {
  const tab = activeQueryTab.value;
  if (props.contentSuppressed || !tab || !hasFocusableQueryResult(tab) || isObjectDependencySection(tab)) return false;
  const request = ++copyRequest;
  const result = tab.result;
  const generation = tab.resultViewGeneration;
  const isValid = () => request === copyRequest && !props.contentSuppressed && activeQueryTab.value?.id === tab.id && activeQueryTab.value.result === result && activeQueryTab.value.resultViewGeneration === generation;
  // A collapsed pane is unmounted. Restore it without focusing the grid or
  // synthesizing a selection in either the editor or the result table.
  queryStore.updateTabUiState(tab.id, { resultPaneOpen: true });
  void nextTick(() => {
    if (isValid()) resultSurfaceForTab(tab)?.copyActiveResult(isValid);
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
  const result = tab.result;
  queryStore.updateTabUiState(tab.id, { resultPaneOpen: true });
  void nextTick(() => {
    if (request === focusRequest && activeQueryTab.value?.id === tab.id && activeQueryTab.value.result === result && resultPaneVisible(tab)) {
      resultSurfaceForTab(tab)?.focusResultGrid();
    }
  });
  return true;
}

function focusSqlEditor(): boolean {
  if (props.contentSuppressed) return false;
  ++focusRequest;
  resultSurfaceForTab(activeQueryTab.value)?.cancelResultGridFocus();
  return withResultFullscreenClosed(() => activeEditorGroup()?.focusSqlEditor() ?? false);
}

function focusActiveTabSurface(tabId: string): boolean {
  if (props.contentSuppressed || queryStore.activeTabId !== tabId) return false;
  ++focusRequest;
  resultSurfaceForTab(activeQueryTab.value)?.cancelResultGridFocus();
  return withResultFullscreenClosed(() => queryStore.activeTabId === tabId && (activeEditorGroup()?.focusActiveSurface() ?? false));
}

// Executing a query reopens the pane belonging to that query (#6193).
watch(
  () => resultHosts.value.map(({ tab }) => [tab.id, tab.isExecuting, tab.isExplaining] as const),
  (current, previous) => {
    for (const [id, isExecuting, isExplaining] of current) {
      const prior = previous.find(([priorId]) => priorId === id);
      if ((isExecuting && !prior?.[1]) || (isExplaining && !prior?.[2])) {
        queryStore.updateTabUiState(id, { resultPaneOpen: true });
      }
    }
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
              <Splitpanes horizontal class="sql-editor-workspace-split h-full min-h-0" :class="{ 'result-pane-collapsed': localResultPaneSize(group.id) === 0 }" @resized="(event) => onLocalResultResized(group.id, event)">
                <Pane class="relative min-h-0 min-w-0" :size="100 - localResultPaneSize(group.id)" :min-size="100 - SHARED_RESULT_PANE_MAX_SIZE">
                  <EditorGroup
                    :ref="(el: unknown) => setGroupRef(group.id, el)"
                    :group-id="group.id"
                    :tab-ids="group.tabIds"
                    :active-tab-id="group.activeTabId"
                    :show-tab-navigation="showTabNavigation"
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
                  <Button
                    v-if="resultPaneAvailable(groupQueryTabs.get(group.id)) && localResultPaneSize(group.id) === 0"
                    type="button"
                    variant="secondary"
                    size="sm"
                    class="absolute bottom-3 right-3 z-20 h-7 gap-1.5 rounded-full border bg-background/95 px-3 text-xs shadow-lg hover:bg-accent"
                    :title="t('editor.showResultsPane')"
                    :aria-label="t('editor.showResultsPane')"
                    @click="toggleResultsForTab(groupQueryTabs.get(group.id)!)"
                  >
                    {{ t("editor.showResultsPane") }}
                  </Button>
                </Pane>
                <Pane v-if="usesSideBySideResults" class="min-h-0" :size="localResultPaneSize(group.id)" :min-size="localResultPaneSize(group.id) > 0 ? SHARED_RESULT_PANE_MIN_SIZE : 0" :max-size="SHARED_RESULT_PANE_MAX_SIZE">
                  <div :ref="(target) => setResultTarget(group.id, target)" class="h-full min-h-0" />
                </Pane>
              </Splitpanes>
            </Pane>
          </Splitpanes>
        </Pane>
        <Pane class="min-h-0 min-w-0" :size="resultPaneTargetSize" :min-size="resultPaneTargetSize > 0 ? SHARED_RESULT_PANE_MIN_SIZE : 0" :max-size="SHARED_RESULT_PANE_MAX_SIZE">
          <div :ref="(target) => setResultTarget(SHARED_RESULT_HOST, target)" class="h-full min-h-0" />
        </Pane>
      </Splitpanes>
      <template v-for="host in resultHosts" :key="host.key">
        <Teleport v-if="host.target && resultPaneVisible(host.tab)" :to="fullscreenResultTabId === host.tab.id ? 'body' : host.target">
          <FocusScope as-child :present="fullscreenResultTabId === host.tab.id" :trapped="fullscreenResultTabId === host.tab.id" :loop="fullscreenResultTabId === host.tab.id" @mount-auto-focus.prevent @unmount-auto-focus.prevent>
            <div
              :data-workspace-result-host="host.key"
              :data-shared-result-surface="host.key === SHARED_RESULT_HOST ? '' : undefined"
              class="h-full min-h-0 overflow-hidden"
              :class="fullscreenResultTabId === host.tab.id ? 'fixed inset-0 z-40 bg-background' : undefined"
              :role="fullscreenResultTabId === host.tab.id ? 'dialog' : undefined"
              :aria-modal="fullscreenResultTabId === host.tab.id || undefined"
              :aria-label="fullscreenResultTabId === host.tab.id ? t('editor.fullscreenResultsPane') : undefined"
              @pointerdown.capture="focusResultOwner(host.tab)"
              @focusin="focusResultOwner(host.tab)"
              @keydown.esc="onResultEscape"
            >
              <QueryResultSurface
                :ref="(surface) => setResultSurface(host.key, surface)"
                v-bind="resultSurfaceBindings(host.tab)"
                :fullscreen="fullscreenResultTabId === host.tab.id"
                class="h-full"
                @toggle-results-pane="toggleResultsForTab(host.tab)"
                @toggle-result-fullscreen="(button) => toggleResultFullscreen(host.tab, button)"
                @preview-statement="(tabId, range) => handlePreviewStatement(tabId, range)"
                @focus-statement="(tabId, range) => withResultFullscreenClosed(() => handleFocusStatement(tabId, range))"
                @focus-error-offset="(tabId, offset) => withResultFullscreenClosed(() => handleFocusErrorOffset(tabId, offset))"
              />
            </div>
          </FocusScope>
        </Teleport>
      </template>
      <!-- The shared surface unmounts when collapsed, so the mouse re-show
         affordance lives here, outside the collapsible pane. -->
      <Button
        v-if="resultPaneAvailable(sharedResultTab) && !resultPaneVisible(sharedResultTab)"
        type="button"
        variant="secondary"
        size="sm"
        class="absolute bottom-3 right-3 z-20 h-7 gap-1.5 rounded-full border bg-background/95 px-3 text-xs shadow-lg hover:bg-accent"
        :title="t('editor.showResultsPane')"
        :aria-label="t('editor.showResultsPane')"
        @click="toggleResultsForTab(sharedResultTab!)"
      >
        {{ t("editor.showResultsPane") }}
      </Button>
    </div>
  </div>
</template>
