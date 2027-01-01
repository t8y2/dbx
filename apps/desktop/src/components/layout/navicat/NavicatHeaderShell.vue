<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MAC_TRAFFIC_LIGHT_X, shouldReserveMacTrafficLightInset, useWindowControls } from "@/composables/useWindowControls";
import { useSettingsStore } from "@/stores/settingsStore";
import NavicatMenuBar from "./NavicatMenuBar.vue";
import NavicatRibbonToolbar from "./NavicatRibbonToolbar.vue";
import { collectWorkspaceWindowLabels, defaultWorkspaceWindowName, getDetachedWorkspaceWindowLabels, resolveWorkspaceWindowName, type NavicatHeaderShellEmits, type NavicatHeaderShellProps, type NavicatWindowControlState } from "./navicatToolbarContract";

const RecentClosedTabsDialog = defineAsyncComponent(() => import("@/components/tabs/RecentClosedTabsDialog.vue"));

const props = withDefaults(defineProps<NavicatHeaderShellProps>(), {
  menuBarCollapsed: false,
});

const emit = defineEmits<NavicatHeaderShellEmits>();

const { t } = useI18n();
const settingsStore = useSettingsStore();

const { isMac, isDesktop, showControls, isMaximized, isFullscreen, isAlwaysOnTop, minimize, toggleMaximize, toggleAlwaysOnTop, close } = useWindowControls();

const windowState = computed<NavicatWindowControlState>(() => ({
  isMac,
  isDesktop,
  showControls,
  isMaximized: isMaximized.value,
  isFullscreen: isFullscreen.value,
  isAlwaysOnTop: isAlwaysOnTop.value,
}));

// ──────────── Recent Closed Tabs dialog ────────────
const showRecentClosedTabs = ref(false);

// ──────────── Workspace window rename dialog (matching AppToolbar.vue) ────────────
const workspaceWindowLabels = computed(() => collectWorkspaceWindowLabels(props.workspaceWindowLabel, props.workspaceWindowTargets));
const detachedWindowLabels = computed(() => getDetachedWorkspaceWindowLabels(workspaceWindowLabels.value));

function workspaceWindowName(label: string): string {
  return resolveWorkspaceWindowName(label, props.workspaceWindowNames, detachedWindowLabels.value, t);
}

function fallbackWorkspaceWindowName(label: string): string {
  return defaultWorkspaceWindowName(label, detachedWindowLabels.value, t);
}

const workspaceWindowRenameTarget = ref<string | undefined>(undefined);
const workspaceWindowRenameDraft = ref("");

function openWorkspaceWindowRename(label: string) {
  workspaceWindowRenameDraft.value = workspaceWindowName(label);
  workspaceWindowRenameTarget.value = label;
}

function saveWorkspaceWindowRename() {
  const label = workspaceWindowRenameTarget.value;
  if (label && workspaceWindowLabels.value.includes(label)) {
    const trimmed = workspaceWindowRenameDraft.value.trim();
    emit("rename-workspace-window", label, trimmed === fallbackWorkspaceWindowName(label) ? "" : trimmed);
  }
  workspaceWindowRenameTarget.value = undefined;
}

// ──────────── macOS Traffic Light Synchronization ────────────
interface MacosTrafficLightLayout {
  x: number;
  y: number;
  center_y: number;
  previous_center_y: number;
  reserved_inset: number;
}

const shouldReserveTrafficLight = computed(() => shouldReserveMacTrafficLightInset(isMac, isFullscreen.value, isDesktop));
const measuredTrafficLightInset = ref<number | null>(null);
let lastTrafficLightPosition = "";
let trafficLightSyncRaf = 0;

async function syncTrafficLights() {
  if (!shouldReserveTrafficLight.value) return;
  const scale = settingsStore.editorSettings.uiScale;
  const targetCenterY = props.menuBarCollapsed ? 32 : 15;
  const positionKey = `${targetCenterY}:${scale}`;
  if (lastTrafficLightPosition === positionKey) return;
  lastTrafficLightPosition = positionKey;

  try {
    const layout = await invoke<MacosTrafficLightLayout>("set_macos_traffic_light_position", {
      x: MAC_TRAFFIC_LIGHT_X,
      y: targetCenterY,
      scale,
    });
    measuredTrafficLightInset.value = Math.ceil(layout.reserved_inset / scale);
  } catch (error) {
    lastTrafficLightPosition = "";
    console.warn("[DBX][Navicat] Failed to sync macOS traffic light position", { targetCenterY, error });
  }
}

function scheduleTrafficLightSync() {
  if (!shouldReserveTrafficLight.value) return;
  if (trafficLightSyncRaf) cancelAnimationFrame(trafficLightSyncRaf);
  trafficLightSyncRaf = requestAnimationFrame(() => {
    trafficLightSyncRaf = 0;
    void syncTrafficLights();
  });
}

watch(
  () => [props.menuBarCollapsed, settingsStore.editorSettings.uiScale, shouldReserveTrafficLight.value],
  () => {
    lastTrafficLightPosition = "";
    measuredTrafficLightInset.value = null;
    scheduleTrafficLightSync();
  },
);

onMounted(() => {
  scheduleTrafficLightSync();
});

onBeforeUnmount(() => {
  if (trafficLightSyncRaf) cancelAnimationFrame(trafficLightSyncRaf);
});
</script>

<template>
  <header data-navicat-header-shell class="navicat-header-shell relative z-10 flex shrink-0 flex-col select-none">
    <NavicatMenuBar
      v-if="!menuBarCollapsed"
      v-bind="props"
      :window-state="windowState"
      :traffic-light-inset-px="measuredTrafficLightInset"
      @expand-sidebar="emit('expand-sidebar')"
      @toggle-sidebar="emit('toggle-sidebar')"
      @toggle-menu-bar="emit('toggle-menu-bar')"
      @switch-to-dbx-shell="emit('switch-to-dbx-shell')"
      @new-connection="emit('new-connection')"
      @new-query="emit('new-query')"
      @open-sql-editor-file="emit('open-sql-editor-file')"
      @open-sql-file="emit('open-sql-file')"
      @toggle-sql-file-panel="emit('toggle-sql-file-panel')"
      @toggle-sql-library="emit('toggle-sql-library')"
      @open-bookmarks="emit('open-bookmarks')"
      @toggle-history="emit('toggle-history')"
      @open-settings="emit('open-settings')"
      @set-theme-mode="emit('set-theme-mode', $event)"
      @immediate-sync="emit('immediate-sync')"
      @open-backups="emit('open-backups')"
      @open-transfer="emit('open-transfer')"
      @open-schema-diff="emit('open-schema-diff')"
      @open-data-compare="emit('open-data-compare')"
      @open-driver-store="emit('open-driver-store')"
      @open-plugin-center="emit('open-plugin-center')"
      @toggle-ai="emit('toggle-ai')"
      @open-mcp-settings="emit('open-mcp-settings')"
      @check-updates="emit('check-updates')"
      @open-github="emit('open-github')"
      @focus-workspace-window="emit('focus-workspace-window', $event)"
      @refresh-workspace-windows="emit('refresh-workspace-windows')"
      @consolidate-workspace-windows="emit('consolidate-workspace-windows')"
      @request-rename-workspace-window="openWorkspaceWindowRename"
      @open-recent-closed-tabs="showRecentClosedTabs = true"
      @toggle-always-on-top="toggleAlwaysOnTop"
      @minimize="minimize"
      @toggle-maximize="toggleMaximize"
      @close="close"
      @logout="emit('logout')"
    />

    <NavicatRibbonToolbar
      v-bind="props"
      :menu-bar-collapsed="menuBarCollapsed"
      :window-state="windowState"
      :traffic-light-inset-px="measuredTrafficLightInset"
      @expand-sidebar="emit('expand-sidebar')"
      @toggle-sidebar="emit('toggle-sidebar')"
      @toggle-menu-bar="emit('toggle-menu-bar')"
      @switch-to-dbx-shell="emit('switch-to-dbx-shell')"
      @new-connection="emit('new-connection')"
      @new-query="emit('new-query')"
      @open-sql-editor-file="emit('open-sql-editor-file')"
      @open-sql-file="emit('open-sql-file')"
      @toggle-sql-file-panel="emit('toggle-sql-file-panel')"
      @toggle-sql-library="emit('toggle-sql-library')"
      @open-bookmarks="emit('open-bookmarks')"
      @toggle-history="emit('toggle-history')"
      @open-settings="emit('open-settings')"
      @set-theme-mode="emit('set-theme-mode', $event)"
      @immediate-sync="emit('immediate-sync')"
      @open-backups="emit('open-backups')"
      @open-transfer="emit('open-transfer')"
      @open-schema-diff="emit('open-schema-diff')"
      @open-data-compare="emit('open-data-compare')"
      @open-driver-store="emit('open-driver-store')"
      @open-plugin-center="emit('open-plugin-center')"
      @toggle-ai="emit('toggle-ai')"
      @open-mcp-settings="emit('open-mcp-settings')"
      @check-updates="emit('check-updates')"
      @open-github="emit('open-github')"
      @focus-workspace-window="emit('focus-workspace-window', $event)"
      @refresh-workspace-windows="emit('refresh-workspace-windows')"
      @consolidate-workspace-windows="emit('consolidate-workspace-windows')"
      @request-rename-workspace-window="openWorkspaceWindowRename"
      @open-recent-closed-tabs="showRecentClosedTabs = true"
      @toggle-always-on-top="toggleAlwaysOnTop"
      @minimize="minimize"
      @toggle-maximize="toggleMaximize"
      @close="close"
      @logout="emit('logout')"
    />

    <Dialog :open="!!workspaceWindowRenameTarget" @update:open="!$event && (workspaceWindowRenameTarget = undefined)">
      <DialogContent>
        <DialogHeader class="pr-8">
          <DialogTitle class="wrap-anywhere">
            {{ t("contextMenu.renameWorkspaceWindow", { name: workspaceWindowRenameTarget ? workspaceWindowName(workspaceWindowRenameTarget) : "" }) }}
          </DialogTitle>
        </DialogHeader>
        <form class="grid gap-4" @submit.prevent="saveWorkspaceWindowRename">
          <input
            v-model="workspaceWindowRenameDraft"
            :aria-label="t('contextMenu.workspaceWindowName')"
            :placeholder="workspaceWindowRenameTarget ? fallbackWorkspaceWindowName(workspaceWindowRenameTarget) : undefined"
            maxlength="48"
            class="h-8 w-full rounded-md border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring"
            @focus="($event.target as HTMLInputElement).select()"
          />
          <DialogFooter>
            <Button type="button" variant="outline" @click="workspaceWindowRenameTarget = undefined">
              {{ t("common.cancel") }}
            </Button>
            <Button type="submit">{{ t("common.save") }}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>

    <RecentClosedTabsDialog v-if="showRecentClosedTabs" v-model:open="showRecentClosedTabs" />
  </header>
</template>
