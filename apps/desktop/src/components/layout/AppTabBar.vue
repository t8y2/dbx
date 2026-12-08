<script setup lang="ts">
import { computed, inject, onUnmounted, ref, watch, type CSSProperties } from "vue";
import { useI18n } from "vue-i18n";
import { AlertTriangle } from "@lucide/vue";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useQueryStore, type WorkspaceDraftDiscard } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { GROUP_TAB_BAR_PORTAL } from "./groupTabBarPortal";
import { TAB_WINDOW_TRANSFER } from "@/composables/useTabWindowTransfer";
import TabDragPreviewChip from "./TabDragPreviewChip.vue";
import { tabDisplayTitle, tabDisplayTitles } from "@/lib/tabs/tabPresentation";
import type { QueryTab } from "@/types/database";
import "./appTabBar.css";

const props = defineProps<{
  driverStoreOpen?: boolean;
  driverStoreActive?: boolean;
  pluginCenterOpen?: boolean;
  pluginCenterActive?: boolean;
  settingsPageOpen?: boolean;
  settingsPageActive?: boolean;
  agentDriverUpdateCount?: number;
  detachedDropTarget?: boolean;
  canDetachTabs?: boolean;
  tabBarWidth?: number;
  tabBarCollapsed?: boolean;
}>();

const emit = defineEmits<{
  "activate-driver-store": [];
  "close-driver-store": [];
  "activate-plugin-center": [];
  "close-plugin-center": [];
  "activate-settings-page": [];
  "close-settings-page": [];
  "activate-tab": [tabId: string];
  "save-tab": [tabId: string];
  "discard-tab-close": [discard?: WorkspaceDraftDiscard];
  "save-all-tab-close": [];
  "discard-all-tab-close": [discard?: WorkspaceDraftDiscard];
  "cancel-tab-close": [];
}>();

const { t } = useI18n();
const queryStore = useQueryStore();
const settingsStore = useSettingsStore();
const tabBarPortal = inject(GROUP_TAB_BAR_PORTAL, null);
const tabWindowTransfer = inject(TAB_WINDOW_TRANSFER, null);
const visibleTabWindowPreview = computed(() => tabWindowTransfer?.visibleTabWindowPreview.value);
const isVerticalLayout = computed(() => ["left", "right"].includes(settingsStore.editorSettings.tabPlacement));
const layoutClass = computed(() => {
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
const navigationStyle = computed<CSSProperties>(() => {
  if (!isVerticalLayout.value) return { maxHeight: "50%" };
  const width = props.tabBarCollapsed ? "var(--collapsed-tab-rail-width)" : `${props.tabBarWidth ?? 240}px`;
  return { width, flex: `0 0 ${width}` };
});
function setTabBarTarget(groupId: string, element: unknown) {
  if (element instanceof HTMLElement) tabBarPortal?.targets.set(groupId, element);
  else tabBarPortal?.targets.delete(groupId);
}
const closeConfirmDirtyCount = computed(() => queryStore.closeConfirmDirtyTabIds.length);
const showCloseConfirmBulkActions = computed(() => closeConfirmDirtyCount.value > 1);
const closeConfirmDirtyTabs = computed(() => queryStore.closeConfirmDirtyTabIds.map((id) => queryStore.tabs.find((tab) => tab.id === id)).filter((tab): tab is NonNullable<ReturnType<typeof queryStore.tabs.find>> => !!tab));
const closeHasTypeRecovery = computed(() => closeConfirmDirtyTabs.value.some((tab) => tab.typeManagementDraft && tab.typeManagementDraft.state !== "complete"));
const closeConfirmCurrentTab = computed(() => closeConfirmDirtyTabs.value.find((tab) => tab.id === queryStore.pendingCloseTabId) ?? closeConfirmDirtyTabs.value[0]);
const closeCurrentHasTypeRecovery = computed(() => closeConfirmCurrentTab.value?.typeManagementDraft && closeConfirmCurrentTab.value.typeManagementDraft.state !== "complete");
// Numbered across every open tab so unsaved-change confirmations show the
// same suffixed titles as the tab strip.
const tabTitles = computed(() => tabDisplayTitles(queryStore.tabs, t));
function closeConfirmTabTitle(tab: QueryTab): string {
  return tabTitles.value.get(tab.id) ?? tabDisplayTitle(tab, t);
}
const closeConfirmCurrentTitle = computed(() => {
  const focusedTab = closeConfirmCurrentTab.value;
  return focusedTab ? closeConfirmTabTitle(focusedTab) : "";
});
const closeConfirmMessage = computed(() => {
  const params = {
    count: closeConfirmDirtyCount.value,
    title: closeConfirmCurrentTitle.value,
  };
  if (closeConfirmDirtyCount.value > 1) {
    if (queryStore.closeConfirmContext === "app") {
      return t("editor.unsavedChangesAppCloseMultipleMessage", params);
    }
    return t("editor.unsavedChangesBatchCloseMultipleMessage", params);
  }
  if (queryStore.closeConfirmContext === "app") {
    return t("editor.unsavedChangesAppCloseMessage", params);
  }
  return t("editor.unsavedChangesMessage", params);
});
const closeConfirmListOpen = ref(false);
let closeConfirmListCloseTimer: ReturnType<typeof setTimeout> | null = null;
function openCloseConfirmList() {
  if (closeConfirmListCloseTimer) {
    clearTimeout(closeConfirmListCloseTimer);
    closeConfirmListCloseTimer = null;
  }
  closeConfirmListOpen.value = true;
}

function scheduleCloseConfirmListClose() {
  if (closeConfirmListCloseTimer) {
    clearTimeout(closeConfirmListCloseTimer);
  }
  closeConfirmListCloseTimer = setTimeout(() => {
    closeConfirmListOpen.value = false;
    closeConfirmListCloseTimer = null;
  }, 120);
}

onUnmounted(() => {
  if (closeConfirmListCloseTimer) {
    clearTimeout(closeConfirmListCloseTimer);
    closeConfirmListCloseTimer = null;
  }
});

watch(
  () => queryStore.showCloseConfirm,
  (open) => {
    if (!open) {
      closeConfirmListOpen.value = false;
    }
  },
);

type SpecialRegularSurface = "driverStore" | "pluginCenter" | "settings";

function closeSpecialRegularSurfaces(keep?: SpecialRegularSurface) {
  if (keep !== "driverStore" && props.driverStoreOpen) {
    emit("close-driver-store");
  }
  if (keep !== "pluginCenter" && props.pluginCenterOpen) {
    emit("close-plugin-center");
  }
  if (keep !== "settings" && props.settingsPageOpen) {
    emit("close-settings-page");
  }
  if (keep !== "pluginCenter" && props.pluginCenterOpen) {
    emit("close-plugin-center");
  }
}

// Regular tabs live in editor groups now, so "close other tabs" at App level
// scopes to the focused group (matching the group tabbar's context menu).
function closeOtherActiveTabs() {
  if (props.settingsPageActive) {
    closeSpecialRegularSurfaces("settings");
    return;
  }
  if (props.driverStoreActive) {
    closeSpecialRegularSurfaces("driverStore");
    return;
  }
  if (props.pluginCenterActive) {
    closeSpecialRegularSurfaces("pluginCenter");
    return;
  }

  const activeTabId = queryStore.activeTabId;
  if (!activeTabId) {
    return;
  }
  const ownerGroup = queryStore.groups.find((group) => group.tabIds.includes(activeTabId));
  if (ownerGroup) {
    queryStore.closeOtherTabsInGroup(ownerGroup.id, activeTabId);
    return;
  }
  queryStore.closeTab(activeTabId);
}

function closeAllTabs() {
  closeSpecialRegularSurfaces();
  queryStore.closeAllTabs();
}

defineExpose({ closeOtherActiveTabs, closeAllTabs });

function handleSaveAndClose() {
  const id = queryStore.saveAndClosePendingTab();
  if (id) {
    emit("save-tab", id);
  }
}

// Enter activates whatever holds focus, and Reka focuses the first tabbable node
// on mount - here the dirty-list trigger or Cancel - so Enter used to dismiss the
// confirm. Focus the action that resolves the close instead.
const closeConfirmSaveRef = ref<HTMLElement | { $el?: HTMLElement } | null>(null);
const closeConfirmSaveAllRef = ref<HTMLElement | { $el?: HTMLElement } | null>(null);

function closeConfirmButtonElement(button: HTMLElement | { $el?: HTMLElement } | null): HTMLElement | null {
  if (button instanceof HTMLElement) return button;
  return button?.$el instanceof HTMLElement ? button.$el : null;
}

function closeConfirmPrimaryAction(): HTMLElement | null {
  if (showCloseConfirmBulkActions.value && !closeHasTypeRecovery.value) return closeConfirmButtonElement(closeConfirmSaveAllRef.value);
  if (!closeCurrentHasTypeRecovery.value) return closeConfirmButtonElement(closeConfirmSaveRef.value);
  // Saving is unavailable while a tab still needs type recovery; fall back to
  // Reka's own focus order.
  return null;
}

function handleCloseConfirmOpenAutoFocus(event: Event) {
  const target = closeConfirmPrimaryAction();
  if (!target) return;
  event.preventDefault();
  target.focus({ preventScroll: true });
}

function handleDiscardAndClose() {
  if (queryStore.closeConfirmContext === "app") {
    emit("discard-tab-close", queryStore.stageWorkspaceDraftDiscard(false));
    return;
  }
  queryStore.forceClosePendingTab();
  emit("discard-tab-close");
}

function handleSaveAllAndClose() {
  emit("save-all-tab-close");
}

function handleDiscardAllAndClose() {
  if (queryStore.closeConfirmContext === "app") {
    emit("discard-all-tab-close", queryStore.stageWorkspaceDraftDiscard(true));
    return;
  }
  queryStore.forceCloseAllPendingTabs();
  emit("discard-all-tab-close");
}

function handleCancelClose() {
  queryStore.cancelClosePendingTab();
  emit("cancel-tab-close");
}
</script>

<template>
  <Teleport to="body">
    <TabDragPreviewChip
      v-if="visibleTabWindowPreview"
      :title="tabWindowTransfer?.visibleTabWindowPreviewTitle.value ?? ''"
      class="pointer-events-none fixed z-[9998]"
      :style="{ left: `${visibleTabWindowPreview.left}px`, top: `${visibleTabWindowPreview.top}px`, width: `${visibleTabWindowPreview.width}px`, height: `${visibleTabWindowPreview.height}px` }"
    />
  </Teleport>
  <!-- Targets remain mounted while inactive so the original group bars can
       move here without losing their local presentation state. -->
  <div v-show="driverStoreActive || pluginCenterActive || settingsPageActive" data-special-page-workspace class="flex min-h-0 min-w-0 flex-1 overflow-hidden" :class="layoutClass">
    <div data-special-page-navigation class="flex min-h-0 min-w-0 shrink-0 flex-col overflow-auto" :style="navigationStyle">
      <div v-for="group in queryStore.groups" :key="group.id" :ref="(element) => setTabBarTarget(group.id, element)" :data-special-page-tab-target="group.id" class="flex min-h-0 min-w-0" :class="isVerticalLayout ? 'flex-1' : 'shrink-0'" />
    </div>
    <div data-special-page-content class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <slot />
    </div>
  </div>

  <Dialog
    :open="queryStore.showCloseConfirm"
    @update:open="
      (open) => {
        if (!open) handleCancelClose();
      }
    "
  >
    <DialogContent class="min-w-0 sm:max-w-md" @open-auto-focus="handleCloseConfirmOpenAutoFocus">
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2">
          <AlertTriangle class="h-5 w-5 text-amber-500" />
          {{ t("editor.unsavedChangesTitle") }}
        </DialogTitle>
      </DialogHeader>
      <!-- Grid items use min-content sizing by default; shrink and wrap long file paths before they can displace the footer actions. -->
      <!-- 限制最大高度并允许滚动，确保内容超长时底部操作按钮始终可见可点-->
      <div class="max-h-120 min-h-0 min-w-0 overflow-y-auto space-y-2">
        <p class="wrap-anywhere text-sm text-muted-foreground">{{ closeConfirmMessage }}</p>
        <p v-if="closeHasTypeRecovery" role="alert" class="wrap-anywhere text-sm text-destructive">{{ t("objects.typeManagementCloseWarning") }}</p>
        <Popover v-if="showCloseConfirmBulkActions" :open="closeConfirmListOpen" @update:open="closeConfirmListOpen = $event">
          <PopoverTrigger as-child>
            <button
              type="button"
              class="inline-flex items-center text-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              @mouseenter="openCloseConfirmList"
              @mouseleave="scheduleCloseConfirmListClose"
            >
              {{ t("editor.unsavedChangesViewList", { count: closeConfirmDirtyCount }) }}
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" side="bottom" class="w-72 max-w-[calc(100vw-2rem)] gap-1 p-2" @mouseenter="openCloseConfirmList" @mouseleave="scheduleCloseConfirmListClose" @pointerdown.stop @click.stop @keydown.stop>
            <div class="px-2 pb-1 text-xs font-medium text-muted-foreground">
              {{ t("editor.unsavedChangesListTitle", { count: closeConfirmDirtyCount }) }}
            </div>
            <div class="max-h-48 overflow-y-auto">
              <div v-for="tab in closeConfirmDirtyTabs" :key="tab.id" class="flex min-w-0 items-center gap-2 rounded-[6px] px-2 py-1.5 text-sm" :class="tab.id === queryStore.pendingCloseTabId ? 'bg-muted text-foreground' : 'text-muted-foreground'">
                <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="tab.id === queryStore.pendingCloseTabId ? 'bg-foreground' : 'bg-muted-foreground/50'" />
                <span class="min-w-0 truncate">
                  {{ closeConfirmTabTitle(tab) }}
                </span>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
      <!-- Escape sits apart on the left, then the current-tab actions, a hairline
           divider, and the batch actions. Only the action that resolves the whole
           pending close keeps primary emphasis, so the two save buttons never
           look alike and Enter always matches the emphasised action. -->
      <DialogFooter class="min-w-0 gap-2 sm:flex-wrap sm:items-center">
        <Button variant="ghost" class="min-w-0 text-muted-foreground sm:mr-auto" data-close-confirm-action="cancel" @click="handleCancelClose">{{ t("common.cancel") }}</Button>
        <Button variant="destructive" class="min-w-0" data-close-confirm-action="discard" @click="handleDiscardAndClose">{{ t(closeCurrentHasTypeRecovery ? "objects.typeManagementDiscardClose" : "editor.discardChanges") }}</Button>
        <Button v-if="!closeCurrentHasTypeRecovery" :variant="showCloseConfirmBulkActions ? 'outline' : 'default'" class="min-w-0" data-close-confirm-action="save" @click="handleSaveAndClose" ref="closeConfirmSaveRef">{{ t("savedSql.save") }}</Button>
        <span v-if="showCloseConfirmBulkActions" aria-hidden="true" data-close-confirm-group-divider class="hidden h-6 w-px shrink-0 bg-foreground/20 sm:block" />
        <Button v-if="showCloseConfirmBulkActions" variant="destructive" class="min-w-0" data-close-confirm-action="discard-all" @click="handleDiscardAllAndClose">{{ t("editor.discardAllChanges") }}</Button>
        <Button v-if="showCloseConfirmBulkActions && !closeHasTypeRecovery" class="min-w-0" data-close-confirm-action="save-all" @click="handleSaveAllAndClose" ref="closeConfirmSaveAllRef">{{ t("editor.saveAllChanges") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
