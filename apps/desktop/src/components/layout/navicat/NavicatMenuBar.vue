<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import {
  ArrowLeftRight,
  BookMarked,
  Bot,
  CalendarClock,
  ChevronUp,
  CloudDownload,
  DatabaseZap,
  FileCode,
  FilePlus2,
  FolderOpen,
  FolderTree,
  GitCompareArrows,
  History,
  LayoutPanelLeft,
  LogOut,
  Moon,
  Package,
  PanelLeft,
  PanelTopClose,
  Pin,
  PinOff,
  PlugZap,
  RefreshCw,
  Settings,
  Sun,
  SunMoon,
  TableProperties,
  Waypoints,
} from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import LightDropdown, { type LightDropdownItem } from "@/components/ui/LightDropdown.vue";
import WindowControls from "@/components/layout/WindowControls.vue";
import AppLogo from "@/components/icons/AppLogo.vue";
import { macTrafficLightInsetPaddingForScale, shouldReserveMacTrafficLightInset } from "@/composables/useWindowControls";
import { useSettingsStore } from "@/stores/settingsStore";
import type { AppThemeMode } from "@/lib/app/appTheme";
import { CONSOLIDATE_WORKSPACE_WINDOWS, GithubGlyphIcon, buildWorkspaceWindowDropdownItems, createNavicatWindowDragHandlers, resolveNavicatText, type NavicatHeaderShellProps, type NavicatWindowControlState } from "./navicatToolbarContract";

interface NavicatMenuBarProps extends NavicatHeaderShellProps {
  windowState: NavicatWindowControlState;
  trafficLightInsetPx?: number | null;
}

const props = defineProps<NavicatMenuBarProps>();

const emit = defineEmits<{
  "expand-sidebar": [];
  "toggle-sidebar": [];
  "toggle-menu-bar": [];
  "switch-to-dbx-shell": [];
  "new-connection": [];
  "new-query": [];
  "open-sql-editor-file": [];
  "open-sql-file": [];
  "toggle-sql-file-panel": [];
  "toggle-sql-library": [];
  "open-bookmarks": [];
  "toggle-history": [];
  "open-settings": [];
  "set-theme-mode": [mode: AppThemeMode];
  "immediate-sync": [];
  "open-backups": [];
  "open-transfer": [];
  "open-schema-diff": [];
  "open-data-compare": [];
  "open-driver-store": [];
  "open-plugin-center": [];
  "toggle-ai": [];
  "open-mcp-settings": [];
  "check-updates": [];
  "open-github": [];
  "focus-workspace-window": [label: string];
  "refresh-workspace-windows": [];
  "consolidate-workspace-windows": [];
  "request-rename-workspace-window": [label: string];
  "open-recent-closed-tabs": [];
  "toggle-always-on-top": [];
  minimize: [];
  "toggle-maximize": [];
  close: [];
  logout: [];
}>();

const { t, te } = useI18n();
const settingsStore = useSettingsStore();

function labelFor(primaryKey: string, fallbackText: string, secondaryKey?: string, params?: Record<string, unknown>): string {
  return resolveNavicatText(t, te, primaryKey, fallbackText, params, secondaryKey);
}

const drag = createNavicatWindowDragHandlers({
  isDesktop: props.windowState.isDesktop,
  onToggleMaximize: () => emit("toggle-maximize"),
});

const shouldReserveTrafficLight = computed(() => shouldReserveMacTrafficLightInset(props.windowState.isMac, props.windowState.isFullscreen, props.windowState.isDesktop));

const menuBarStyle = computed(() => {
  if (!shouldReserveTrafficLight.value) return undefined;
  const fallbackInset = parseInt(macTrafficLightInsetPaddingForScale(settingsStore.editorSettings.uiScale), 10);
  return {
    paddingLeft: `${props.trafficLightInsetPx ?? fallbackInset}px`,
  };
});

const menuTriggerClass = "navicat-menubar-trigger inline-flex h-[24px] shrink-0 items-center rounded-[2px] px-2 text-[12px] leading-none text-[var(--navicat-fg,var(--foreground))] transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring";

const menuContentClass = "min-w-48 rounded-[3px] border border-[var(--navicat-border,var(--border))] py-1 text-[12px]";
const menuItemClass = "rounded-[2px] px-2 py-1 text-[12px]";

const workspaceWindowMenuEnabled = computed(() => {
  if (!props.windowState.isDesktop || !props.workspaceWindowLabel) return false;
  if (props.workspaceWindowLabel === "main" && !settingsStore.editorSettings.crossWindowTabDragPreviewEnabled) return false;
  return props.workspaceWindowLabel !== "main" || (props.workspaceWindowTargets?.length ?? 0) > 0;
});

// 1. File menu
const fileMenuItems = computed<LightDropdownItem[]>(() => {
  const items: LightDropdownItem[] = [
    {
      value: "new-connection",
      label: labelFor("navicat.newConnection", "New Connection", "toolbar.newConnection"),
      icon: DatabaseZap,
    },
    {
      value: "new-query",
      label: labelFor("navicat.newQuery", "New Query", "toolbar.newQuery"),
      icon: FilePlus2,
      disabled: !props.canNewQuery,
    },
    {
      value: "open-sql-editor-file",
      label: labelFor("navicat.openSqlFile", "Open SQL File", "toolbar.openSql"),
      icon: FolderOpen,
      separatorBefore: true,
    },
    {
      value: "toggle-sql-file-panel",
      label: labelFor("navicat.sqlFiles", "SQL Files Panel", "sqlFileTree.title"),
      icon: FolderTree,
      role: "menuitemcheckbox",
    },
    {
      value: "open-sql-file",
      label: t("sqlFile.title"),
      icon: FileCode,
      disabled: !props.hasSqlFileConnections,
    },
  ];

  if (props.hasClosedTabs) {
    items.push({
      value: "recent-closed-tabs",
      label: labelFor("navicat.recentClosedTabs", "Recent Closed Tabs", "tabs.recentClosedTitle"),
      icon: History,
      separatorBefore: true,
    });
  }

  if (props.showLogout) {
    items.push({
      value: "logout",
      label: labelFor("navicat.logout", "Log Out", "auth.logout"),
      icon: LogOut,
      separatorBefore: true,
    });
  }

  return items;
});

const fileSelectedValues = computed(() => (props.showSqlFilePanel ? ["toggle-sql-file-panel"] : []));

function onFileSelect(value: string) {
  switch (value) {
    case "new-connection":
      emit("new-connection");
      break;
    case "new-query":
      emit("new-query");
      break;
    case "open-sql-editor-file":
      emit("open-sql-editor-file");
      break;
    case "toggle-sql-file-panel":
      emit("toggle-sql-file-panel");
      break;
    case "open-sql-file":
      emit("open-sql-file");
      break;
    case "recent-closed-tabs":
      emit("open-recent-closed-tabs");
      break;
    case "logout":
      emit("logout");
      break;
  }
}

// 2. Edit menu
const editMenuItems = computed<LightDropdownItem[]>(() => [
  {
    value: "toggle-sql-library",
    label: labelFor("navicat.sqlLibrary", "SQL Library", "sqlLibrary.title"),
    icon: BookMarked,
    role: "menuitemcheckbox",
  },
  {
    value: "open-bookmarks",
    label: labelFor("navicat.bookmarks", "Bookmarks", "editor.bookmarks.workspaceTitle"),
    icon: BookMarked,
  },
  {
    value: "toggle-history",
    label: labelFor("navicat.history", "Query History", "history.title"),
    icon: History,
    role: "menuitemcheckbox",
  },
  {
    value: "open-settings",
    label: labelFor("navicat.settings", "Settings", "settings.title"),
    icon: Settings,
    separatorBefore: true,
  },
]);

const editSelectedValues = computed(() => {
  const selected: string[] = [];
  if (props.showSqlLibrary) selected.push("toggle-sql-library");
  if (props.showHistory) selected.push("toggle-history");
  return selected;
});

function onEditSelect(value: string) {
  switch (value) {
    case "toggle-sql-library":
      emit("toggle-sql-library");
      break;
    case "open-bookmarks":
      emit("open-bookmarks");
      break;
    case "toggle-history":
      emit("toggle-history");
      break;
    case "open-settings":
      emit("open-settings");
      break;
  }
}

// 3. View menu
const effectiveSidebarOpen = computed(() => {
  if (typeof props.sidebarOpen === "boolean") return props.sidebarOpen;
  return !props.showSidebarExpand;
});

const viewMenuItems = computed<LightDropdownItem[]>(() => [
  {
    value: "toggle-sidebar",
    label: labelFor("navicat.toggleSidebar", effectiveSidebarOpen.value ? "Hide Sidebar" : "Show Sidebar", effectiveSidebarOpen.value ? "sidebar.collapse" : "sidebar.expand"),
    icon: PanelLeft,
    role: "menuitemcheckbox",
  },
  {
    value: "toggle-menu-bar",
    label: labelFor("navicat.hideMenuBar", "Hide Menu Bar"),
    icon: PanelTopClose,
  },
  {
    value: "theme:light",
    label: t("toolbar.themeLight"),
    icon: Sun,
    role: "menuitemradio",
    separatorBefore: true,
  },
  {
    value: "theme:dark",
    label: t("toolbar.themeDark"),
    icon: Moon,
    role: "menuitemradio",
  },
  {
    value: "theme:system",
    label: t("toolbar.themeSystem"),
    icon: SunMoon,
    role: "menuitemradio",
  },
  {
    value: "switch-to-dbx-shell",
    label: labelFor("navicat.switchToDbxShell", "Switch to DBX Native Shell"),
    icon: LayoutPanelLeft,
    separatorBefore: true,
  },
]);

const viewSelectedValues = computed(() => {
  const selected = [`theme:${props.themeMode}`];
  if (effectiveSidebarOpen.value) selected.push("toggle-sidebar");
  return selected;
});

function onViewSelect(value: string) {
  switch (value) {
    case "toggle-sidebar":
      emit("toggle-sidebar");
      break;
    case "toggle-menu-bar":
      emit("toggle-menu-bar");
      break;
    case "theme:light":
      emit("set-theme-mode", "light");
      break;
    case "theme:dark":
      emit("set-theme-mode", "dark");
      break;
    case "theme:system":
      emit("set-theme-mode", "system");
      break;
    case "switch-to-dbx-shell":
      emit("switch-to-dbx-shell");
      break;
  }
}

// 4. Connection menu
const connectionMenuItems = computed<LightDropdownItem[]>(() => [
  {
    value: "new-connection",
    label: labelFor("navicat.newConnection", "New Connection", "toolbar.newConnection"),
    icon: DatabaseZap,
  },
  {
    value: "immediate-sync",
    label: labelFor("navicat.sync", "Immediate Sync", "toolbar.immediateSync"),
    icon: RefreshCw,
    disabled: props.immediateSyncing,
    separatorBefore: true,
  },
  {
    value: "open-backups",
    label: labelFor("navicat.backups", "Backups", "databaseBackup.title"),
    icon: CalendarClock,
  },
]);

function onConnectionSelect(value: string) {
  switch (value) {
    case "new-connection":
      emit("new-connection");
      break;
    case "immediate-sync":
      emit("immediate-sync");
      break;
    case "open-backups":
      emit("open-backups");
      break;
  }
}

// 5. Tools menu
const toolsMenuItems = computed<LightDropdownItem[]>(() => [
  {
    value: "open-transfer",
    label: labelFor("navicat.transfer", "Data Transfer", "transfer.dataTransfer"),
    icon: ArrowLeftRight,
    disabled: !props.hasConnections,
  },
  {
    value: "open-schema-diff",
    label: labelFor("navicat.schemaDiff", "Schema Diff", "diff.title"),
    icon: GitCompareArrows,
    disabled: !props.hasConnections,
  },
  {
    value: "open-data-compare",
    label: labelFor("navicat.dataCompare", "Data Compare", "dataCompare.title"),
    icon: TableProperties,
    disabled: !props.hasConnections,
  },
  {
    value: "open-driver-store",
    label: props.agentDriverUpdateCount > 0 ? `${labelFor("navicat.drivers", "Driver Store", "toolbar.driverManager")} (${props.agentDriverUpdateCount})` : labelFor("navicat.drivers", "Driver Store", "toolbar.driverManager"),
    icon: Package,
    separatorBefore: true,
  },
  {
    value: "open-plugin-center",
    label: labelFor("navicat.plugins", "Plugin Center", "toolbar.pluginCenter"),
    icon: PlugZap,
  },
  {
    value: "toggle-ai",
    label: labelFor("navicat.ai", "AI Assistant"),
    icon: Bot,
    role: "menuitemcheckbox",
    separatorBefore: true,
  },
  {
    value: "open-mcp-settings",
    label: labelFor("navicat.mcpSettings", "MCP Settings", "settings.openMcpSettings"),
    icon: Waypoints,
  },
]);

const toolsSelectedValues = computed(() => (props.showAiPanel ? ["toggle-ai"] : []));

function onToolsSelect(value: string) {
  switch (value) {
    case "open-transfer":
      emit("open-transfer");
      break;
    case "open-schema-diff":
      emit("open-schema-diff");
      break;
    case "open-data-compare":
      emit("open-data-compare");
      break;
    case "open-driver-store":
      emit("open-driver-store");
      break;
    case "open-plugin-center":
      emit("open-plugin-center");
      break;
    case "toggle-ai":
      emit("toggle-ai");
      break;
    case "open-mcp-settings":
      emit("open-mcp-settings");
      break;
  }
}

// 6. Window menu
const windowMenuItems = computed<LightDropdownItem[]>(() => {
  const items: LightDropdownItem[] = [];

  if (props.windowState.isDesktop) {
    items.push({
      value: "toggle-always-on-top",
      label: props.windowState.isAlwaysOnTop ? t("toolbar.alwaysOnTopOff") : t("toolbar.alwaysOnTop"),
      icon: props.windowState.isAlwaysOnTop ? Pin : PinOff,
      role: "menuitemcheckbox",
    });
  }

  if (workspaceWindowMenuEnabled.value) {
    const workspaceItems = buildWorkspaceWindowDropdownItems(props.workspaceWindowLabel, props.workspaceWindowTargets, props.workspaceWindowNames, t);
    workspaceItems.forEach((item, index) => {
      items.push({
        ...item,
        value: item.value === CONSOLIDATE_WORKSPACE_WINDOWS ? CONSOLIDATE_WORKSPACE_WINDOWS : `window:${item.value}`,
        separatorBefore: index === 0 ? items.length > 0 : item.separatorBefore,
      });
    });
  }

  items.push({
    value: "recent-closed-tabs",
    label: labelFor("navicat.recentClosedTabs", "Recent Closed Tabs", "tabs.recentClosedTitle"),
    icon: History,
    disabled: !props.hasClosedTabs,
    separatorBefore: items.length > 0,
  });

  return items;
});

const windowSelectedValues = computed(() => {
  const selected: string[] = [];
  if (props.windowState.isAlwaysOnTop) selected.push("toggle-always-on-top");
  return selected;
});

function onWindowMenuOpenChange(open: boolean) {
  if (open && workspaceWindowMenuEnabled.value) {
    emit("refresh-workspace-windows");
  }
}

function onWindowSelect(value: string) {
  if (value === "toggle-always-on-top") {
    emit("toggle-always-on-top");
    return;
  }
  if (value === "recent-closed-tabs") {
    emit("open-recent-closed-tabs");
    return;
  }
  if (value === CONSOLIDATE_WORKSPACE_WINDOWS) {
    emit("consolidate-workspace-windows");
    return;
  }
  if (value.startsWith("window:")) {
    emit("focus-workspace-window", value.slice("window:".length));
  }
}

function onWindowItemAction(value: string) {
  if (value.startsWith("window:")) {
    emit("request-rename-workspace-window", value.slice("window:".length));
  }
}

// 7. Help menu
const helpMenuItems = computed<LightDropdownItem[]>(() => [
  {
    value: "check-updates",
    label: props.hasUpdateAvailable && props.updateVersion ? `${labelFor("navicat.checkUpdates", "Check for Updates", "updates.check")} (${props.updateVersion})` : labelFor("navicat.checkUpdates", "Check for Updates", "updates.check"),
    icon: CloudDownload,
  },
  {
    value: "open-github",
    label: labelFor("navicat.github", "GitHub"),
    icon: GithubGlyphIcon,
  },
]);

function onHelpSelect(value: string) {
  if (value === "check-updates") emit("check-updates");
  else if (value === "open-github") emit("open-github");
}

const hideMenuBarLabel = computed(() => labelFor("navicat.hideMenuBar", "Hide Menu Bar"));
</script>

<template>
  <div
    data-navicat-menubar
    role="menubar"
    class="navicat-menubar relative z-10 flex h-[30px] shrink-0 items-center overflow-hidden px-2 text-[12px] select-none"
    :style="menuBarStyle"
    :data-tauri-drag-region="drag.nativeDragRegion"
    @pointerdown="drag.onPointerDown"
    @pointermove="drag.onPointerMove"
    @pointerup="drag.clearDrag"
    @pointercancel="drag.clearDrag"
    @lostpointercapture="drag.clearDrag"
    @dblclick="drag.onDoubleClick"
  >
    <div class="flex shrink-0 items-center gap-0.5">
      <span class="mr-1.5 inline-flex shrink-0 items-center justify-center" aria-hidden="true">
        <AppLogo class="h-4 w-4 rounded-[2px] pointer-events-none" />
      </span>

      <LightDropdown
        model-value=""
        :items="fileMenuItems"
        :selected-values="fileSelectedValues"
        :trigger-label="labelFor('navicat.file', 'File')"
        :aria-label="labelFor('navicat.file', 'File')"
        :trigger-class="menuTriggerClass"
        :content-class="menuContentClass"
        :item-class="menuItemClass"
        item-icon-class="h-3.5 w-3.5"
        :show-trigger-label="true"
        :show-chevron="false"
        :highlight-selected="false"
        check-position="left"
        :match-trigger-width="false"
        align="start"
        @update:model-value="onFileSelect"
      />

      <LightDropdown
        model-value=""
        :items="editMenuItems"
        :selected-values="editSelectedValues"
        :trigger-label="labelFor('navicat.edit', 'Edit')"
        :aria-label="labelFor('navicat.edit', 'Edit')"
        :trigger-class="menuTriggerClass"
        :content-class="menuContentClass"
        :item-class="menuItemClass"
        item-icon-class="h-3.5 w-3.5"
        :show-trigger-label="true"
        :show-chevron="false"
        :highlight-selected="false"
        check-position="left"
        :match-trigger-width="false"
        align="start"
        @update:model-value="onEditSelect"
      />

      <LightDropdown
        model-value=""
        :items="viewMenuItems"
        :selected-values="viewSelectedValues"
        :trigger-label="labelFor('navicat.view', 'View')"
        :aria-label="labelFor('navicat.view', 'View')"
        :trigger-class="menuTriggerClass"
        :content-class="menuContentClass"
        :item-class="menuItemClass"
        item-icon-class="h-3.5 w-3.5"
        :show-trigger-label="true"
        :show-chevron="false"
        :highlight-selected="false"
        check-position="left"
        :match-trigger-width="false"
        align="start"
        @update:model-value="onViewSelect"
      />

      <LightDropdown
        model-value=""
        :items="connectionMenuItems"
        :trigger-label="labelFor('navicat.connection', 'Connection')"
        :aria-label="labelFor('navicat.connection', 'Connection')"
        :trigger-class="menuTriggerClass"
        :content-class="menuContentClass"
        :item-class="menuItemClass"
        item-icon-class="h-3.5 w-3.5"
        :show-trigger-label="true"
        :show-chevron="false"
        :highlight-selected="false"
        check-position="none"
        :match-trigger-width="false"
        align="start"
        @update:model-value="onConnectionSelect"
      />

      <LightDropdown
        model-value=""
        :items="toolsMenuItems"
        :selected-values="toolsSelectedValues"
        :trigger-label="labelFor('navicat.tools', 'Tools')"
        :aria-label="labelFor('navicat.tools', 'Tools')"
        :trigger-class="menuTriggerClass"
        :content-class="menuContentClass"
        :item-class="menuItemClass"
        item-icon-class="h-3.5 w-3.5"
        :show-trigger-label="true"
        :show-chevron="false"
        :highlight-selected="false"
        check-position="left"
        :match-trigger-width="false"
        align="start"
        @update:model-value="onToolsSelect"
      />

      <LightDropdown
        model-value=""
        :items="windowMenuItems"
        :selected-values="windowSelectedValues"
        :trigger-label="labelFor('navicat.window', 'Window')"
        :aria-label="labelFor('navicat.window', 'Window')"
        :trigger-class="menuTriggerClass"
        :content-class="menuContentClass"
        :item-class="menuItemClass"
        item-icon-class="h-3.5 w-3.5"
        :show-trigger-label="true"
        :show-chevron="false"
        :highlight-selected="false"
        check-position="left"
        :match-trigger-width="false"
        align="start"
        @update:open="onWindowMenuOpenChange"
        @update:model-value="onWindowSelect"
        @item-action="onWindowItemAction"
      />

      <LightDropdown
        model-value=""
        :items="helpMenuItems"
        :trigger-label="labelFor('navicat.help', 'Help')"
        :aria-label="labelFor('navicat.help', 'Help')"
        :trigger-class="menuTriggerClass"
        :content-class="menuContentClass"
        :item-class="menuItemClass"
        item-icon-class="h-3.5 w-3.5"
        :show-trigger-label="true"
        :show-chevron="false"
        :highlight-selected="false"
        check-position="none"
        :match-trigger-width="false"
        align="start"
        @update:model-value="onHelpSelect"
      />
    </div>

    <div data-navicat-drag-surface class="flex-1 min-w-[40px] self-stretch" :data-tauri-drag-region="drag.nativeDragRegion" />

    <div class="flex shrink-0 items-center gap-1">
      <Tooltip>
        <TooltipTrigger as-child>
          <Button
            data-navicat-collapse-menubar
            variant="ghost"
            size="icon"
            class="h-6 w-6 rounded-[2px] text-[var(--navicat-muted-fg,var(--muted-foreground))] hover:bg-[var(--navicat-hover,var(--accent))] hover:text-[var(--navicat-fg,var(--foreground))]"
            :aria-label="hideMenuBarLabel"
            @click="emit('toggle-menu-bar')"
          >
            <ChevronUp class="h-3.5 w-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{{ hideMenuBarLabel }}</TooltipContent>
      </Tooltip>

      <div v-if="windowState.showControls" class="navicat-menubar-window-controls flex shrink-0 items-stretch">
        <WindowControls :is-maximized="windowState.isMaximized" @minimize="emit('minimize')" @toggle-maximize="emit('toggle-maximize')" @close="emit('close')" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.navicat-menubar {
  background: var(--navicat-menubar-bg, var(--dbx-chrome, var(--muted)));
  border-bottom: 1px solid var(--navicat-border, var(--border));
  color: var(--navicat-fg, var(--foreground));
}

.navicat-menubar :deep(.navicat-menubar-trigger:hover),
.navicat-menubar :deep(.navicat-menubar-trigger[aria-expanded="true"]) {
  background: var(--navicat-hover, var(--accent));
}

.navicat-menubar-window-controls :deep(button) {
  height: 30px;
}

.navicat-menubar-window-controls :deep(.dbx-gnome-window-button) {
  height: 22px;
  width: 22px;
}
</style>
