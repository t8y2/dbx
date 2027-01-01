<script setup lang="ts">
import { computed, inject, ref, useAttrs } from "vue";
import { useI18n } from "vue-i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToast } from "@/composables/useToast";
import EditorGroupTabBar from "./EditorGroupTabBar.vue";
import EditorToolbar from "./EditorToolbar.vue";
import QueryEditorSurface from "./QueryEditorSurface.vue";
import TabSurfaceCache from "./TabSurfaceCache";
import ContentArea from "./ContentArea.vue";
import { createNoopEditorToolbarActions, EDITOR_TOOLBAR_ACTIONS } from "./editorToolbarActions";
import { createContentSurfaceEventForwarders } from "@/lib/tabs/contentSurfaceEvents";
import { isPreviewTab } from "@/lib/tabs/tabPresentation";
import { resolveExecutableSql } from "@/lib/sql/sqlExecutionTarget";
import { mayContainDmlStatement } from "@/lib/sql/dmlChangePreview";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { isOracleFamilyTypeSource } from "@/lib/database/databaseObjectCapabilities";
import { usesProvenReadOnlyStickyTransactionState } from "@/lib/database/databaseFeatureSupport";
import { copyToClipboard } from "@/lib/common/clipboard";
import { firstResultCellValue } from "@/lib/query/queryResultFirstValue";
import * as api from "@/lib/backend/api";
import { externalSqlEditorMaxBytes, externalSqlFileOpenErrorMessage } from "@/lib/sql/sqlFileOpen";
import { GROUP_TAB_BAR_PORTAL } from "./groupTabBarPortal";
import type { ContentAreaSurfaceEmits, ContentAreaSurfaceProps, QueryEditorSurfaceHandle, StatementRange } from "./querySurfaces";
import type { QueryTab, TableInfoTab } from "@/types/database";
import type { AiConversationBinding } from "@/lib/ai/aiConversationBinding";

defineOptions({ inheritAttrs: false });

const props = defineProps<
  Omit<ContentAreaSurfaceProps, "activeTab"> & {
    activeTab?: QueryTab;
    showTabNavigation?: boolean;
    groupId: string;
    tabIds: string[];
    activeTabId: string | null;
    tabBarWidth?: number;
    tabBarCollapsed?: boolean;
    canDetachTabs?: boolean;
    detachedDropTarget?: boolean;
    /** Collapse the group to its tab strip while a plugin workbench tab owns the layout. */
    contentSuppressed?: boolean;
    showQueryResults?: boolean;
  }
>();

const emit = defineEmits<
  ContentAreaSurfaceEmits & {
    "focus-group": [groupId: string];
    "activate-tab": [tabId: string];
    "toggle-zen-mode": [];
    "start-resize": [event: PointerEvent];
    "toggle-collapse": [];
    "open-result-fullscreen": [button: HTMLElement];
    "detach-tab": [tab: QueryTab];
  }
>();

const attrs = useAttrs();
const groupClass = computed(() => (typeof attrs.class === "string" ? attrs.class : undefined));
const surfaceProps = computed<ContentAreaSurfaceProps>(() => ({
  activeTab: activeTab.value!,
  activeConnection: activeConnection.value,
  hasExecutableSql: props.hasExecutableSql,
  activeOutputView: props.showQueryResults && activeTab.value?.mode === "query" && activeTab.value.id !== props.activeTab?.id ? (activeTab.value.uiState?.activeOutputView ?? "result") : props.activeOutputView,
  formatSqlRequest: props.formatSqlRequest,
  compressSqlRequest: props.compressSqlRequest,
  keywordCaseRequest: props.keywordCaseRequest,
  blockDangerousRedisCommands: props.blockDangerousRedisCommands,
  zenMode: props.zenMode,
}));
const contentEmits = createContentSurfaceEventForwarders(emit);
const surfaceBindings = computed(() => ({ ...surfaceProps.value, ...contentEmits }));

const activeSurfaceRef = ref<QueryEditorSurfaceHandle | null>(null);
const toolbarRef = ref<InstanceType<typeof EditorToolbar> | null>(null);
const tabBarRef = ref<InstanceType<typeof EditorGroupTabBar> | null>(null);
const tabSurfaceRef = ref<HTMLElement | null>(null);

function focusActiveSurface(): boolean {
  const surface = activeSurfaceRef.value;
  if (surface?.focusSqlEditor() || surface?.focusDataGrid?.()) return true;
  const container = tabSurfaceRef.value;
  if (!container) return false;
  if (!container.contains(document.activeElement)) container.focus({ preventScroll: true });
  return container.contains(document.activeElement);
}

defineExpose({
  tabIdsInDisplayOrder: () => tabBarRef.value?.tabIdsInDisplayOrder ?? props.tabIds,
  copyActiveResult: (isValid: () => boolean) => activeSurfaceRef.value?.copyActiveResult(isValid) ?? false,
  focusResultGrid: () => activeSurfaceRef.value?.focusResultGrid() ?? false,
  cancelResultGridFocus: () => activeSurfaceRef.value?.cancelResultGridFocus(),
  focusSqlEditor: () => activeSurfaceRef.value?.focusSqlEditor() ?? false,
  focusActiveSurface,
  focusSearch: (target: Element | null = null) => activeSurfaceRef.value?.focusSearch(target) ?? false,
  openConnectionPicker: () => toolbarRef.value?.openConnectionPicker() ?? false,
  openDatabasePicker: () => toolbarRef.value?.openDatabasePicker() ?? false,
  openSchemaPicker: () => toolbarRef.value?.openSchemaPicker() ?? false,
  focusWhere: () => activeSurfaceRef.value?.focusWhere() ?? false,
  openGoToColumn: () => activeSurfaceRef.value?.openGoToColumn() ?? false,
  openTableStructureEditor: (initialTab?: TableInfoTab) => activeSurfaceRef.value?.openTableStructureEditor?.(initialTab) ?? false,
  commitTransaction: () => toolbarRef.value?.commitFromToolbar() ?? false,
  copyResultColumn: (column: number) => {
    const cell = firstResultCellValue(activeTab.value?.result, column);
    if (!cell) return false;
    void copyToClipboard(cell.value)
      .then(() => toast(t("grid.resultColumnCopied", { column: cell.column })))
      .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), 5000));
    return true;
  },
  refreshData: () => activeSurfaceRef.value?.refreshData() ?? false,
  toggleResultsPane: () => activeSurfaceRef.value?.toggleResultsPane() ?? false,
  refreshQueryEditorCompletionCache: () => activeSurfaceRef.value?.refreshQueryEditorCompletionCache() ?? false,
  handleModRTarget: (target: Element) => activeSurfaceRef.value?.handleModRTarget(target) ?? false,
  requestQueryEditorExecute: () => activeSurfaceRef.value?.requestQueryEditorExecute() ?? false,
  requestQueryEditorExecuteAll: () => activeSurfaceRef.value?.requestQueryEditorExecuteAll() ?? false,
  captureQueryEditorExecutionSnapshot: () => activeSurfaceRef.value?.captureQueryEditorExecutionSnapshot(),
  requestQueryEditorExecuteInNewResultTab: () => activeSurfaceRef.value?.requestQueryEditorExecuteInNewResultTab() ?? false,
  requestQueryEditorPreviewChanges: async (stackSql?: string) => (await activeSurfaceRef.value?.requestQueryEditorPreviewChanges(stackSql)) ?? false,
  shouldBlockQueryEditorExecutionShortcut: (event: KeyboardEvent) => activeSurfaceRef.value?.shouldBlockQueryEditorExecutionShortcut(event) ?? false,
  cancelQueryEditorExecutionViewport: (requestId: number) => activeSurfaceRef.value?.cancelQueryEditorExecutionViewport(requestId) ?? false,
  acceptQueryEditorExecutionViewport: (requestId: number) => activeSurfaceRef.value?.acceptQueryEditorExecutionViewport(requestId) ?? false,
  pasteClipboardAsSqlInCondition: () => activeSurfaceRef.value?.pasteClipboardAsSqlInCondition() ?? Promise.resolve(false),
  applyTableStructureChanges: () => activeSurfaceRef.value?.applyTableStructureChanges() ?? Promise.resolve(false),
  insertRedisCommand: (command: string, target: AiConversationBinding) => activeSurfaceRef.value?.insertRedisCommand(command, target) ?? Promise.resolve(false),
  executeRedisCommand: (command: string, target: AiConversationBinding) => activeSurfaceRef.value?.executeRedisCommand(command, target) ?? Promise.resolve(false),
  isRedisConsoleReady: (target: AiConversationBinding) => activeSurfaceRef.value?.isRedisConsoleReady(target) ?? false,
  previewStatementRange: (tabId: string, range: StatementRange | null) => (activeTab.value?.id === tabId ? (activeSurfaceRef.value?.previewStatementRange(range) ?? false) : false),
  focusStatementRange: (tabId: string, range: StatementRange | null) => (activeTab.value?.id === tabId ? (activeSurfaceRef.value?.focusStatementRange(range) ?? false) : false),
  focusErrorPosition: (tabId: string, offset: number) => (activeTab.value?.id === tabId ? (activeSurfaceRef.value?.focusErrorPosition(offset) ?? false) : false),
});

const { t } = useI18n();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();
const settingsStore = useSettingsStore();
const { toast } = useToast();
const toolbar = inject(EDITOR_TOOLBAR_ACTIONS, createNoopEditorToolbarActions());
const tabBarPortal = inject(GROUP_TAB_BAR_PORTAL, null);
const tabBarTarget = computed(() => {
  if (!tabBarPortal?.active.value) return undefined;
  return tabBarPortal.targets.get(props.groupId);
});

const groupTabs = computed(() => {
  const byId = new Map(queryStore.tabs.map((tab) => [tab.id, tab]));
  return props.tabIds.map((id) => byId.get(id)).filter((tab): tab is QueryTab => !!tab);
});
const activeTab = computed(() => groupTabs.value.find((tab) => tab.id === props.activeTabId) ?? groupTabs.value[0] ?? null);
const activeConnection = computed(() => (activeTab.value ? connectionStore.getConfig(activeTab.value.connectionId) : undefined));
const showGroupToolbar = computed(() => activeTab.value?.mode === "query" && !activeTab.value.ddlViewer && !isPreviewTab(activeTab.value) && !isOracleFamilyTypeSource(effectiveDatabaseTypeForConnection(activeConnection.value), activeTab.value.objectSource?.objectType));

let encodingRequest = 0;
async function changeExternalSqlEncoding(encoding: NonNullable<QueryTab["externalSqlEncoding"]>) {
  const tab = activeTab.value;
  if (!tab?.externalSqlPath) return;
  const request = ++encodingRequest;
  if (queryStore.isTabDirty(tab) && !window.confirm(t("externalSqlFile.unsavedWarning"))) return;
  const path = tab.externalSqlPath;
  const sql = tab.sql;
  const version = tab.externalSqlFileVersion;
  const stillCurrent = () => request === encodingRequest && queryStore.tabs.includes(tab) && tab.externalSqlPath === path && tab.sql === sql && tab.externalSqlFileVersion === version;
  try {
    const snapshot = tab.externalSqlFolderEntry
      ? await api.readPluginLocalFolderEditorEntry(tab.externalSqlFolderEntry.pluginId, tab.externalSqlFolderEntry.folderHandleId, tab.externalSqlFolderEntry.relativePath, externalSqlEditorMaxBytes(settingsStore.editorSettings.externalSqlEditorMaxMb), encoding)
      : await api.readExternalSqlFileSnapshot(tab.externalSqlPath, externalSqlEditorMaxBytes(settingsStore.editorSettings.externalSqlEditorMaxMb), encoding);
    if (!stillCurrent()) return;
    queryStore.applyExternalSqlFileSnapshot(tab.id, snapshot.content, snapshot.version);
    tab.externalSqlEncoding = snapshot.encoding ?? encoding;
  } catch (error) {
    if (!stillCurrent()) return;
    toast(t("toolbar.sqlOpenFailed", { message: externalSqlFileOpenErrorMessage(error, (key, params) => t(key, params)) }), 5000);
  }
}
const isGroupStickyManualTransaction = computed(() => usesProvenReadOnlyStickyTransactionState(effectiveDatabaseTypeForConnection(activeConnection.value)) && (activeTab.value?.autoCommit ?? true) === false);
// Each group previews the executable SQL of its own active tab (selection
// stored on the tab), not the focused tab's global selection.
// tabPlacement drives each pane's own bar position: the strip sits above,
// below, left, or right of the pane's content, uniformly across panes.
const groupLayoutClass = computed(() => {
  switch (settingsStore.editorSettings.tabPlacement) {
    case "bottom":
      return "flex-col-reverse";
    case "left":
      return "flex-row";
    case "right":
      return "flex-row-reverse";
    default:
      return "flex-col";
  }
});

const groupExecutableSql = computed(() => {
  const tab = activeTab.value;
  if (!tab || tab.mode !== "query") {
    return "";
  }
  const selection = tab.editorSelection;
  const selectedSql = selection && selection.anchor !== selection.head ? tab.sql.slice(Math.min(selection.anchor, selection.head), Math.max(selection.anchor, selection.head)) : "";
  return resolveExecutableSql(tab.sql, selectedSql, {
    mode: settingsStore.editorSettings.executeMode,
    cursorPos: selection?.head ?? 0,
  });
});
// The toolbar only needs these two facts; passing the SQL text itself would re-render it on every keystroke.
const groupHasExecutableSql = computed(() => groupExecutableSql.value.trim().length > 0);
const groupExecutableSqlMayContainDml = computed(() => mayContainDmlStatement(groupExecutableSql.value));
</script>

<template>
  <div class="editor-group flex min-h-0 min-w-0 overflow-hidden" :class="[contentSuppressed ? '' : 'h-full', groupClass, groupLayoutClass]" :data-group-id="groupId" @pointerdown.capture="$emit('focus-group', groupId)" @focusin="$emit('focus-group', groupId)">
    <Teleport defer v-if="showTabNavigation !== false" :to="tabBarTarget" :disabled="!tabBarPortal?.active.value || !tabBarTarget">
      <EditorGroupTabBar
        ref="tabBarRef"
        :group-id="groupId"
        :tabs="groupTabs"
        :active-tab-id="activeTabId"
        :tab-bar-width="tabBarWidth"
        :tab-bar-collapsed="tabBarCollapsed"
        :can-detach-tabs="canDetachTabs"
        :detached-drop-target="detachedDropTarget"
        :special-page-tabs="toolbar.specialPageTabs.value"
        @activate-tab="$emit('activate-tab', $event)"
        @locate-tab="$emit('locate-tab', $event)"
        @locate-sql-file="$emit('locate-sql-file', $event)"
        @locate-sql-library-file="$emit('locate-sql-library-file', $event)"
        @toggle-zen-mode="$emit('toggle-zen-mode')"
        @start-resize="$emit('start-resize', $event)"
        @toggle-collapse="$emit('toggle-collapse')"
        @detach-tab="$emit('detach-tab', $event)"
        @activate-settings="toolbar.activateSettingsPage()"
        @close-settings="toolbar.closeSettingsPage()"
        @activate-plugin-center="toolbar.activatePluginCenter()"
        @close-plugin-center="toolbar.closePluginCenter()"
        @activate-driver-store="toolbar.activateDriverStore()"
        @close-driver-store="toolbar.closeDriverStore()"
        @save-all-tabs="toolbar.saveAllTabs()"
      />
    </Teleport>
    <!-- The toolbar stays at the top of the pane's content column in every
         placement; only the tab bar moves around it. While contentSuppressed
         (plugin workbench tab active) the whole column yields to the
         always-mounted plugin layer and the group collapses to its strip. -->
    <div v-show="!contentSuppressed" class="flex min-h-0 min-w-0 flex-1 flex-col">
      <EditorToolbar
        v-if="activeTab && showGroupToolbar"
        ref="toolbarRef"
        :active-tab="activeTab"
        :active-connection="activeConnection"
        :has-executable-sql="groupHasExecutableSql"
        :executable-sql-may-contain-dml="groupExecutableSqlMayContainDml"
        :explain-mode="toolbar.explainMode.value"
        :block-dangerous-redis-commands="toolbar.blockDangerousRedisCommands.value"
        :sql-keyword-case="settingsStore.editorSettings.sqlFormatter.keywordCase"
        :database-required-signal="toolbar.databaseRequiredSignalFor(activeTab.id)"
        :connection-required-signal="toolbar.connectionRequiredSignalFor(activeTab.id)"
        :auto-commit="activeTab.autoCommit ?? true"
        :txn-session-id="activeTab.txnSessionId"
        :txn-auto-rolled-back="activeTab.txnAutoRolledBack"
        :txn-possibly-dirty="activeTab.txnPossiblyDirty"
        :auto-commit-open-transaction="activeTab.autoCommitOpenTransaction"
        :auto-commit-txn-rolled-back="activeTab.autoCommitTxnRolledBack"
        :auto-commit-session-txn-rolled-back="activeTab.autoCommitSessionTxnRolledBack"
        :sticky-proven-read-only-state="isGroupStickyManualTransaction"
        @update:explain-mode="(m: 'explain' | 'autotrace') => (toolbar.explainMode.value = m)"
        @update:block-dangerous-redis-commands="(v: boolean) => (toolbar.blockDangerousRedisCommands.value = v)"
        @update:auto-commit="
          (v: boolean) => {
            if (activeTab) {
              queryStore.setAutoCommit(activeTab.id, v);
            }
          }
        "
        @commit="activeTab && queryStore.commitTransaction(activeTab.id)"
        @rollback="activeTab && queryStore.rollbackTransaction(activeTab.id)"
        @dismiss-txn-rolled-back="activeTab && (activeTab.txnAutoRolledBack = false)"
        @dismiss-auto-commit-txn-rolled-back="activeTab && (activeTab.autoCommitTxnRolledBack = false)"
        @dismiss-auto-commit-session-txn-rolled-back="activeTab && (activeTab.autoCommitSessionTxnRolledBack = false)"
        @execute-pointer-down="toolbar.captureExecutionSnapshot(activeTab.id)"
        @toolbar-execute="toolbar.toolbarExecute($event, activeTab.id)"
        @toolbar-execute-all="toolbar.toolbarExecuteAll($event, activeTab.id)"
        @toolbar-execute-in-new-result-tab="toolbar.toolbarExecuteInNewResultTab($event, activeTab.id)"
        @multi-execute="toolbar.multiExecute()"
        @preview-changes="activeTab && toolbar.previewChanges(activeTab.id)"
        @cancel="activeTab && toolbar.cancelExecution(activeTab.id)"
        @explain="activeTab && toolbar.explain(activeTab.id)"
        @format-sql="activeTab && toolbar.formatSql(activeTab.id)"
        @compress-sql="activeTab && toolbar.compressSql(activeTab.id)"
        @fold-all="activeSurfaceRef?.foldAll?.()"
        @toggle-line-comment="activeSurfaceRef?.toggleLineComment?.()"
        @unfold-all="activeSurfaceRef?.unfoldAll?.()"
        @toggle-sql-keyword-case="activeTab && toolbar.toggleSqlKeywordCase(activeTab.id)"
        @save-sql="(tabId: string) => toolbar.saveSql(tabId)"
        @save-object-source-local="(tabId: string, replaceRoutine?: boolean) => toolbar.saveObjectSourceLocal(tabId, replaceRoutine)"
        @save-object-source-to-library="(tabId: string) => toolbar.saveObjectSourceToLibrary(tabId)"
        @save-routine-to-database="(tabId: string) => toolbar.saveRoutineToDatabase(tabId)"
        @change-encoding="changeExternalSqlEncoding"
        @open-sql="toolbar.openSqlFile()"
        @import-result-archive="toolbar.importResultArchive()"
        @paste-sql-in-condition="toolbar.pasteSqlInCondition()"
        @change-connection="(connectionId: string) => activeTab && toolbar.changeConnection(activeTab.id, connectionId)"
        @change-database="(database: string) => activeTab && toolbar.changeDatabase(activeTab.id, database)"
        @change-catalog="(catalog: string | undefined, database: string) => activeTab && toolbar.changeCatalog(activeTab.id, catalog, database)"
        @change-schema="(schema: string | undefined) => activeTab && toolbar.changeSchema(activeTab.id, schema)"
        @set-default-database="activeTab && toolbar.setDefaultDatabase(activeTab.id)"
        @clear-default-database="activeTab && toolbar.clearDefaultDatabase(activeTab.id)"
      />
      <div ref="tabSurfaceRef" tabindex="-1" class="relative flex-1 min-h-0">
        <TabSurfaceCache v-if="activeTab" :active-id="activeTab.id" :tab-ids="tabIds">
          <QueryEditorSurface
            v-if="activeTab?.mode === 'query'"
            :key="`query:${activeTab.id}`"
            ref="activeSurfaceRef"
            v-bind="surfaceBindings"
            :show-results="showQueryResults"
            :auto-focus="groupId === queryStore.focusedGroupId"
            @open-result-fullscreen="emit('open-result-fullscreen', $event)"
            class="h-full"
          />
          <ContentArea v-else :key="`content:${activeTab.id}`" ref="activeSurfaceRef" v-bind="surfaceBindings" class="h-full" />
        </TabSurfaceCache>
        <slot v-else name="empty">
          <div class="flex h-full items-center justify-center text-sm text-muted-foreground">
            {{ t("tabs.emptyGroup") }}
          </div>
        </slot>
      </div>
    </div>
  </div>
</template>
