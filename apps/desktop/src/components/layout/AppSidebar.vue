<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { translateBackendError } from "@/i18n/backend-errors";
import { Upload, Download, ArrowDownUp, FolderPlus, FolderOpen, RefreshCw, ChevronsLeft, ChevronsDownUp, Trash2, FolderInput, Check, Minus, Square, X, Server } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import LightDropdown from "@/components/ui/LightDropdown.vue";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import { formatShortcut } from "@/lib/editor/shortcutRegistry";
import PluginShortcutBar from "@/components/plugins/PluginShortcutBar.vue";
import { useSettingsStore } from "@/stores/settingsStore";
import ConnectionTree from "@/components/sidebar/ConnectionTree.vue";
import { applyConnectionMultiSelection, emptyConnectionMultiSelection, isExitConnectionMultiSelectionShortcut } from "@/lib/sidebar/sidebarConnectionMultiSelect";
import { connectionGroupDestinationRows, connectionIdsUnderGroup } from "@/lib/sidebar/sidebarLayout";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useToast } from "@/composables/useToast";
import type { QueryTab, TreeNode } from "@/types/database";
import type { ObjectDependencyTarget } from "@/lib/database/objectDependencyDetails";
import type { SqlObjectNavigationTarget } from "@/lib/sql/sqlNavigation";

defineProps<{
  sidebarWidth: number;
  classicLayout?: boolean;
  resizeEnabled?: boolean;
}>();

const emit = defineEmits<{
  import: [source: "dbx" | "navicat" | "dbeaver" | "datagrip" | "sqlark" | "rdm" | "another-redis"];
  export: [];
  startResize: [event: PointerEvent];
  collapse: [];
  "open-settings": [initialTab: string];
  "open-connection-settings": [connectionId: string];
  "add-to-ai": [nodes: TreeNode | TreeNode[]];
  "open-dependency-object": [context: ObjectDependencyTarget, target: SqlObjectNavigationTarget];
}>();

type ImportSource = "dbx" | "navicat" | "dbeaver" | "datagrip" | "sqlark" | "rdm" | "another-redis";

const { t } = useI18n();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();
const settingsStore = useSettingsStore();
const { toast } = useToast();
const connectionTreeRef = ref<InstanceType<typeof ConnectionTree>>();
const showDeleteSelectedConfirm = ref(false);
const showCreateSelectedGroupDialog = ref(false);
const selectedGroupName = ref("");
const UNGROUPED_GROUP_VALUE = "__ungrouped";
const importSourceItems = computed(() => [
  { value: "dbx", label: t("sidebar.importDbx") },
  { value: "navicat", label: t("sidebar.importNavicat") },
  { value: "dbeaver", label: t("sidebar.importDbeaver") },
  { value: "datagrip", label: t("sidebar.importDatagrip") },
  { value: "sqlark", label: t("sidebar.importSqlark"), tooltip: "SQLark" },
  { value: "rdm", label: t("sidebar.importRdm"), tooltip: "RedisDesktopManager" },
  { value: "another-redis", label: t("sidebar.importAnotherRedis"), tooltip: "Another Redis Desktop Manager" },
]);
const connectionTransferItems = computed(() => [
  ...importSourceItems.value.map((item) => ({
    ...item,
    value: `import:${item.value}`,
    icon: Download,
  })),
  {
    value: "export",
    label: t("sidebar.export"),
    icon: Upload,
    separatorBefore: true,
  },
]);
const connectionTransferLabel = computed(() => t("sidebar.importExport"));
const activeWindowConnection = computed(() => {
  const tab = queryStore.tabs.find((item) => item.id === queryStore.activeTabId);
  const connectionId = tab?.connectionId || connectionStore.activeConnectionId;
  return connectionId ? connectionStore.getConfig(connectionId) : undefined;
});
const activeConnectionEndpoint = computed(() => {
  const connection = activeWindowConnection.value;
  if (!connection) return "";
  const host = connection.host?.trim();
  return host ? `${host}:${connection.port}` : "";
});
const projectId = ref("");
const projects = computed(() => connectionGroupDestinationRows(connectionStore.sidebarLayout).filter((group) => group.depth === 0));
const projectItems = computed(() => [
  { value: "", label: t("sidebar.allProjects"), role: "menuitemradio" as const },
  { value: UNGROUPED_GROUP_VALUE, label: t("sidebar.globalConnections"), role: "menuitemradio" as const },
  ...projects.value.map(({ id, name }) => ({ value: id, label: name, icon: FolderOpen, role: "menuitemradio" as const })),
]);
const currentProjectLabel = computed(() => projectItems.value.find((item) => item.value === projectId.value)?.label);
watch(projects, (groups) => {
  if (projectId.value && !groups.some((group) => group.id === projectId.value)) projectId.value = UNGROUPED_GROUP_VALUE;
});
const project = computed<{ id: string; ids: ReadonlySet<string> } | undefined>((previous) => {
  if (!projectId.value) return undefined;
  const layout = connectionStore.sidebarLayout;
  // 一级分组是项目，未分组的连接在各项目共用，不另存连接副本。
  const ids = new Set(connectionIdsUnderGroup(layout, projectId.value));
  for (const item of layout.order) if (item.type === "connection") ids.add(item.id);
  // 折叠、改名和排序不改变项目成员，保留搜索范围以免重新请求索引。
  if (previous?.id === projectId.value && previous.ids.size === ids.size && [...ids].every((id) => previous.ids.has(id))) return previous;
  return { id: projectId.value, ids };
});
const allConnectionIds = computed(() => connectionStore.connections.map((connection) => connection.id).filter((id) => !project.value || project.value.ids.has(id)));
const connectionIdSet = computed(() => new Set(allConnectionIds.value));
const selectedConnectionIds = computed(() => (connectionStore.connectionMultiSelectActive ? connectionStore.selectedTreeNodeIds.filter((id) => connectionIdSet.value.has(id)) : []));
const selectedConnectionCount = computed(() => selectedConnectionIds.value.length);
const showConnectionMultiSelectToolbar = computed(() => connectionStore.connectionMultiSelectActive && selectedConnectionCount.value > 0);
const allConnectionsSelected = computed(() => allConnectionIds.value.length > 0 && selectedConnectionCount.value === allConnectionIds.value.length);
const selectAllIcon = computed(() => (allConnectionsSelected.value ? Check : selectedConnectionCount.value > 0 ? Minus : Square));
const selectAllLabel = computed(() => (allConnectionsSelected.value ? t("connectionGroup.deselectAllConnections") : t("connectionGroup.selectAllConnections")));
const moveGroupItems = computed(() => [
  ...connectionGroupDestinationRows(connectionStore.sidebarLayout).map((group) => ({
    value: group.id,
    label: group.name,
    title: group.path.join(" / "),
    icon: FolderOpen,
    indentLevel: group.depth,
  })),
  {
    value: UNGROUPED_GROUP_VALUE,
    label: t("connectionGroup.ungrouped"),
    separatorBefore: connectionStore.sidebarLayout.groups.length > 0,
  },
]);

async function refreshTree() {
  try {
    await connectionStore.reloadFromDisk();
    await connectionStore.refreshAllTree();
  } catch (e: any) {
    toast(t("connection.connectFailed", { message: translateBackendError(t, e) }), 5000);
  }
}

function createNewGroup() {
  return connectionTreeRef.value?.createNewGroup();
}

function selectImportSource(source: string) {
  emit("import", source as ImportSource);
}

function selectConnectionTransferAction(action: string) {
  if (action === "export") {
    emit("export");
    return;
  }
  if (action.startsWith("import:")) selectImportSource(action.slice("import:".length));
}

function collapseAllTreeNodes() {
  connectionTreeRef.value?.collapseAllTreeNodes();
}

function focusSearch(target: Element | null = null): boolean {
  return connectionTreeRef.value?.focusSearch(target) ?? false;
}

function locateTabInSidebar(tab: QueryTab) {
  return connectionTreeRef.value?.locateTabInSidebar(tab);
}

function disconnectAllActiveConnections() {
  return connectionTreeRef.value?.disconnectAllActiveConnections();
}

function clearConnectionMultiSelection() {
  applyConnectionMultiSelection(connectionStore, emptyConnectionMultiSelection());
}

function isEditableSidebarTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable || !!target.closest("[contenteditable='true'], [role='textbox']");
}

function onSidebarKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || !connectionStore.connectionMultiSelectActive || !isExitConnectionMultiSelectionShortcut(event) || isEditableSidebarTarget(event.target)) return;
  event.preventDefault();
  event.stopPropagation();
  clearConnectionMultiSelection();
}

function toggleAllConnectionsSelected() {
  if (allConnectionsSelected.value) {
    clearConnectionMultiSelection();
    return;
  }

  const ids = allConnectionIds.value;
  connectionStore.connectionMultiSelectActive = ids.length > 0;
  connectionStore.selectedTreeNodeIds = ids;
  connectionStore.selectedTreeNodeId = ids[0] ?? null;
  connectionStore.treeSelectionAnchorId = ids[0] ?? null;
}

async function confirmDeleteSelectedConnections() {
  const ids = selectedConnectionIds.value;
  if (ids.length === 0) return;
  try {
    await connectionStore.removeConnections(ids);
    for (const connectionId of ids) {
      // 页签已由 removeConnections 按「删除连接」策略处理，这里只清会话。
      // 删除是终态，不该留下"用户已关闭"标记（配置都没了）。
      connectionStore.disconnect(connectionId, { skipTabHandling: true, markClosedByUser: false }).catch((error) => {
        console.warn("[DBX][connection:delete:disconnect-failed]", { connectionId, error });
      });
    }
    clearConnectionMultiSelection();
    showDeleteSelectedConfirm.value = false;
    toast(t("connection.deletedSelected", { count: ids.length }), 2000);
  } catch (e: any) {
    toast(t("connection.saveFailed", { message: e?.message || String(e) }), 5000);
  }
}

function moveSelectedConnectionsToGroup(value: string) {
  const groupId = value === UNGROUPED_GROUP_VALUE ? null : value;
  const ids = selectedConnectionIds.value;
  for (const connectionId of ids) {
    connectionStore.moveConnectionToGroup(connectionId, groupId);
  }
  // The moved connections stay selected otherwise, so the next batch would be
  // moved together with them (issue #5758).
  clearConnectionMultiSelection();
}

function openCreateSelectedGroupDialog() {
  selectedGroupName.value = "";
  showCreateSelectedGroupDialog.value = true;
}

function confirmCreateSelectedGroup() {
  const name = selectedGroupName.value.trim();
  const ids = selectedConnectionIds.value;
  if (!name || ids.length === 0) return;
  const groupId = connectionStore.createConnectionGroup(name);
  for (const connectionId of ids) {
    connectionStore.moveConnectionToGroup(connectionId, groupId);
  }
  clearConnectionMultiSelection();
  showCreateSelectedGroupDialog.value = false;
  void connectionTreeRef.value?.revealCreatedRootGroup(groupId);
}

function openTableStructureForSelection(): boolean {
  return connectionTreeRef.value?.openTableStructureForSelection?.() ?? false;
}

const refreshShortcutLabel = computed(() => formatShortcut(settingsStore.editorSettings.shortcuts.refreshData));

function refreshSidebar(): boolean {
  return connectionTreeRef.value?.refreshSidebar?.() ?? false;
}

async function focusSelectedNode() {
  await connectionTreeRef.value?.focusSelectedNode?.();
}

defineExpose({ focusSearch, locateTabInSidebar, disconnectAllActiveConnections, focusSelectedNode, openTableStructureForSelection, refreshSidebar, refreshTree });
</script>

<template>
  <div data-app-sidebar class="app-sidebar-panel h-full shrink-0 relative select-none max-w-full" :class="classicLayout ? '' : 'dbx-panel bg-background'" :style="{ width: sidebarWidth + 'px' }" @keydown="onSidebarKeydown">
    <div class="h-full flex flex-col overflow-hidden rounded-[inherit]">
      <div class="app-sidebar-toolbar flex items-center gap-px px-3 text-xs font-medium text-muted-foreground border-b bg-muted/20" :class="classicLayout ? 'h-9' : 'h-10'">
        <span v-if="showConnectionMultiSelectToolbar" class="flex min-w-0 self-stretch items-center" data-tauri-drag-region>
          <span class="truncate" data-tauri-drag-region>{{ t("sidebar.connections") }}</span>
          <span class="ml-1.5 shrink-0 text-[11px] font-normal text-muted-foreground/80" data-connection-selection-count>
            {{ t("connectionGroup.selectedConnections", { count: selectedConnectionCount }) }}
          </span>
        </span>
        <LightDropdown
          v-else
          model-value=""
          :items="connectionTransferItems"
          :aria-label="connectionTransferLabel"
          :trigger-title="connectionTransferLabel"
          :trigger-icon="ArrowDownUp"
          :trigger-label="connectionTransferLabel"
          trigger-class="inline-flex h-7 min-w-0 items-center gap-1 rounded-md px-1 outline-none hover:bg-muted hover:text-foreground focus-visible:ring-0"
          trigger-icon-class="h-3.5 w-3.5 shrink-0"
          item-icon-class="h-3.5 w-3.5"
          content-class="w-48"
          :show-trigger-label="true"
          :show-chevron="true"
          :highlight-selected="false"
          check-position="none"
          align="start"
          @update:model-value="selectConnectionTransferAction"
        />
        <span class="flex-1 self-stretch" data-tauri-drag-region />
        <template v-if="showConnectionMultiSelectToolbar">
          <LightTooltip :text="t('connectionGroup.createGroup')" side="bottom" :delay="0" :close-delay="0" nowrap>
            <Button variant="ghost" size="icon" class="h-5 w-5" @click="openCreateSelectedGroupDialog">
              <FolderPlus class="h-3 w-3" />
            </Button>
          </LightTooltip>
          <LightTooltip :text="t('connectionGroup.moveToGroup')" side="bottom" :delay="0" :close-delay="0" nowrap>
            <span class="inline-flex">
              <LightDropdown
                model-value=""
                :items="moveGroupItems"
                :aria-label="t('connectionGroup.moveToGroup')"
                :trigger-icon="FolderInput"
                trigger-class="inline-flex h-5 w-5 items-center justify-center rounded-md outline-none hover:bg-muted hover:text-foreground focus-visible:ring-0"
                trigger-icon-class="h-3.5 w-3.5"
                content-class="w-44"
                :show-trigger-label="false"
                :show-chevron="false"
                :highlight-selected="false"
                check-position="none"
                align="end"
                @update:model-value="moveSelectedConnectionsToGroup"
              />
            </span>
          </LightTooltip>
          <LightTooltip :text="t('contextMenu.deleteSelectedConnections', { count: selectedConnectionCount })" side="bottom" :delay="0" :close-delay="0" nowrap>
            <Button variant="ghost" size="icon" class="h-5 w-5 text-destructive hover:text-destructive" @click="showDeleteSelectedConfirm = true">
              <Trash2 class="h-3 w-3" />
            </Button>
          </LightTooltip>
          <LightTooltip :text="selectAllLabel" side="bottom" :delay="0" :close-delay="0" nowrap>
            <Button variant="ghost" size="icon" class="h-5 w-5" @click="toggleAllConnectionsSelected">
              <component :is="selectAllIcon" class="h-3 w-3" />
            </Button>
          </LightTooltip>
          <LightTooltip :text="t('connectionGroup.exitMultiSelect')" side="bottom" :delay="0" :close-delay="0" nowrap>
            <Button variant="ghost" size="icon" class="h-5 w-5" @click="clearConnectionMultiSelection">
              <X class="h-3 w-3" />
            </Button>
          </LightTooltip>
        </template>
        <template v-else>
          <span data-sidebar-toolbar-actions class="flex shrink-0 items-center gap-0.5">
            <LightTooltip :text="t('sidebar.collapseAll')" side="bottom" :delay="0" :close-delay="0" nowrap>
              <Button variant="ghost" size="icon" class="h-5 w-5" @click="collapseAllTreeNodes">
                <ChevronsDownUp class="h-3 w-3" />
              </Button>
            </LightTooltip>
            <LightTooltip :text="t('connectionGroup.createGroup')" side="bottom" :delay="0" :close-delay="0" nowrap>
              <Button variant="ghost" size="icon" class="h-5 w-5" @click="createNewGroup">
                <FolderPlus class="h-3 w-3" />
              </Button>
            </LightTooltip>
            <LightTooltip :text="t('contextMenu.refreshChildren')" side="bottom" :delay="0" :close-delay="0" nowrap>
              <Button variant="ghost" size="icon" class="h-5 w-5" :aria-keyshortcuts="refreshShortcutLabel || undefined" @click="refreshTree">
                <RefreshCw class="h-3 w-3" />
              </Button>
            </LightTooltip>
            <LightTooltip :text="t('sidebar.collapse')" side="bottom" :delay="0" :close-delay="0" nowrap>
              <Button variant="ghost" size="icon" class="h-6 w-6" @click="emit('collapse')">
                <ChevronsLeft class="h-3.5 w-3.5" />
              </Button>
            </LightTooltip>
          </span>
        </template>
      </div>
      <div v-if="projects.length || project" data-sidebar-project class="shrink-0 border-b border-border px-2 py-1">
        <LightDropdown
          v-model="projectId"
          :items="projectItems"
          :aria-label="currentProjectLabel"
          :trigger-title="t('sidebar.projectHint')"
          :label="t('sidebar.projectHint')"
          content-class="w-60"
          label-class="px-1.5 py-1 text-xs leading-5 text-muted-foreground"
          :trigger-icon="FolderOpen"
          trigger-class="flex h-6 w-full min-w-0 items-center gap-1.5 rounded px-1 text-xs hover:bg-muted"
          trigger-icon-class="h-3.5 w-3.5 shrink-0 text-muted-foreground"
        >
          <template #trigger-label>
            <span class="flex-1 truncate text-left">{{ currentProjectLabel }}</span>
          </template>
        </LightDropdown>
      </div>
      <div data-sidebar-connection-tree class="flex-1 min-h-0">
        <ConnectionTree
          ref="connectionTreeRef"
          :project="project"
          @show-all-projects="projectId = ''"
          @open-settings="(initialTab) => emit('open-settings', initialTab)"
          @open-connection-settings="(connectionId) => emit('open-connection-settings', connectionId)"
          @add-to-ai="(nodes) => emit('add-to-ai', nodes)"
          @open-dependency-object="(context, target) => emit('open-dependency-object', context, target)"
        />
      </div>
      <div v-if="activeConnectionEndpoint" data-sidebar-connection-endpoint class="flex shrink-0 items-center gap-1.5 border-t border-border/60 px-2.5 py-1.5 text-[11px] leading-none text-muted-foreground" :title="activeWindowConnection?.name">
        <Server class="h-3 w-3 shrink-0" />
        <span class="min-w-0 truncate font-mono">{{ activeConnectionEndpoint }}</span>
      </div>
      <PluginShortcutBar v-if="settingsStore.editorSettings.pluginShortcuts.enabled && settingsStore.editorSettings.pluginShortcuts.position === 'sidebar-bottom'" position="sidebar-bottom" />
    </div>
    <div v-if="resizeEnabled !== false" class="panel-resize-handle panel-resize-handle--right" @pointerdown="emit('startResize', $event)" />
    <Dialog v-model:open="showDeleteSelectedConfirm">
      <DialogContent class="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle>{{ t("contextMenu.confirmDeleteTitle") }}</DialogTitle>
        </DialogHeader>
        <p class="text-sm text-muted-foreground">
          {{ t("contextMenu.confirmDeleteSelectedMessage", { count: selectedConnectionCount }) }}
        </p>
        <DialogFooter>
          <Button variant="outline" @click="showDeleteSelectedConfirm = false">{{ t("dangerDialog.cancel") }}</Button>
          <Button variant="destructive" @click="confirmDeleteSelectedConnections">{{ t("contextMenu.deleteSelectedConnections", { count: selectedConnectionCount }) }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog v-model:open="showCreateSelectedGroupDialog">
      <DialogContent class="sm:max-w-[360px]">
        <DialogHeader>
          <DialogTitle>{{ t("connectionGroup.createGroup") }}</DialogTitle>
        </DialogHeader>
        <Input v-model="selectedGroupName" :placeholder="t('connectionGroup.groupNamePlaceholder')" @keydown.enter.prevent="confirmCreateSelectedGroup" />
        <DialogFooter>
          <Button variant="outline" @click="showCreateSelectedGroupDialog = false">{{ t("dangerDialog.cancel") }}</Button>
          <Button :disabled="!selectedGroupName.trim()" @click="confirmCreateSelectedGroup">{{ t("connectionGroup.createGroup") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>
