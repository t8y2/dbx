<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type Component } from "vue";
import { useI18n } from "vue-i18n";
import {
  ArrowLeftRight,
  Bookmark,
  BookMarked,
  Bot,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronsRight,
  CloudDownload,
  DatabaseZap,
  Ellipsis,
  FileCode,
  FilePlus2,
  FolderOpen,
  FolderTree,
  GitCompareArrows,
  History,
  LayoutPanelLeft,
  LogOut,
  Menu,
  Moon,
  Package,
  PanelLeft,
  PanelTopOpen,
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
import ExportProgressPopover from "@/components/export/ExportProgressPopover.vue";
import ToolbarUpdateIcon from "@/components/layout/ToolbarUpdateIcon.vue";
import PluginShortcutToolbar from "@/components/plugins/PluginShortcutToolbar.vue";
import NavicatIcons, { type NavicatIconName } from "./NavicatIcons.vue";
import { macTrafficLightInsetPaddingForScale, shouldReserveMacTrafficLightInset } from "@/composables/useWindowControls";
import { useToast } from "@/composables/useToast";
import { useSettingsStore } from "@/stores/settingsStore";
import { isSystemAppThemeMode, type AppThemeMode } from "@/lib/app/appTheme";
import { formatShortcutTooltip } from "@/lib/editor/shortcutDisplay";
import {
  CONSOLIDATE_WORKSPACE_WINDOWS,
  GithubGlyphIcon,
  NAVICAT_RIBBON_ACTION_SPECS,
  NAVICAT_RIBBON_GROUP_ORDER,
  NAVICAT_RIBBON_HORIZONTAL_PADDING_PX,
  NAVICAT_RIBBON_UTILITY_DEFAULT_WIDTH_PX,
  buildWorkspaceWindowDropdownItems,
  computeNavicatRibbonLayout,
  createNavicatWindowDragHandlers,
  resolveNavicatText,
  type NavicatHeaderShellProps,
  type NavicatRibbonActionKey,
  type NavicatRibbonGroupId,
  type NavicatRibbonUtilityKey,
  type NavicatWindowControlState,
} from "./navicatToolbarContract";

interface NavicatRibbonToolbarProps extends NavicatHeaderShellProps {
  windowState: NavicatWindowControlState;
  trafficLightInsetPx?: number | null;
}

const props = withDefaults(defineProps<NavicatRibbonToolbarProps>(), {
  menuBarCollapsed: false,
  sidebarOpen: undefined,
  trafficLightInsetPx: null,
});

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
const { toast } = useToast();
const settingsStore = useSettingsStore();

function labelFor(primaryKey: string, fallbackText: string, secondaryKey?: string, params?: Record<string, unknown>): string {
  return resolveNavicatText(t, te, primaryKey, fallbackText, params, secondaryKey);
}

const drag = createNavicatWindowDragHandlers({
  isDesktop: props.windowState.isDesktop,
  onToggleMaximize: () => emit("toggle-maximize"),
});

const toolbarItems = computed(() => settingsStore.editorSettings.toolbarItems);
const showPluginShortcutsInToolbar = computed(() => settingsStore.editorSettings.pluginShortcuts.enabled && (settingsStore.editorSettings.pluginShortcuts.position === "toolbar" || settingsStore.editorSettings.pluginShortcuts.position === "plugin-center"));
const showAlwaysOnTopButton = computed(() => props.windowState.isDesktop && (toolbarItems.value.alwaysOnTop || props.windowState.isAlwaysOnTop));

const shouldReserveTrafficLight = computed(() => Boolean(props.menuBarCollapsed) && shouldReserveMacTrafficLightInset(props.windowState.isMac, props.windowState.isFullscreen, props.windowState.isDesktop));

const ribbonStyle = computed(() => {
  if (!shouldReserveTrafficLight.value) return undefined;
  const fallbackInset = parseInt(macTrafficLightInsetPaddingForScale(settingsStore.editorSettings.uiScale), 10);
  return {
    paddingLeft: `${props.trafficLightInsetPx ?? fallbackInset}px`,
  };
});

// SQL Library save feedback state matching AppToolbar.vue
const sqlLibrarySaveFeedbackActive = ref(false);
let sqlLibrarySaveFeedbackTimer = 0;

watch(
  () => props.sqlLibrarySaveFeedbackId,
  async (id, previousId) => {
    if (id <= 0 || id === previousId) return;
    sqlLibrarySaveFeedbackActive.value = false;
    await nextTick();
    sqlLibrarySaveFeedbackActive.value = true;
    window.clearTimeout(sqlLibrarySaveFeedbackTimer);
    sqlLibrarySaveFeedbackTimer = window.setTimeout(() => {
      sqlLibrarySaveFeedbackActive.value = false;
    }, 850);
  },
);

// Theme mode cycling matching AppToolbar.vue
const themeTriggerIcon = computed(() => {
  if (isSystemAppThemeMode(props.themeMode)) return SunMoon;
  return props.isDark ? Moon : Sun;
});

const themeCycle: readonly AppThemeMode[] = ["light", "dark", "system"];

function nextThemeMode(mode: AppThemeMode): AppThemeMode {
  const index = themeCycle.indexOf(mode);
  return themeCycle[(index + 1) % themeCycle.length] ?? themeCycle[0];
}

function themeModeLabel(mode: AppThemeMode): string {
  if (mode === "light") return t("toolbar.themeLight");
  if (mode === "dark") return t("toolbar.themeDark");
  return t("toolbar.themeSystem");
}

function cycleThemeMode() {
  const next = nextThemeMode(props.themeMode);
  emit("set-theme-mode", next);
  toast(`${t("toolbar.theme")}: ${themeModeLabel(next)}`, 1600);
}

// Tooltips with shortcuts matching AppToolbar.vue
const sidebarExpandTooltip = computed(() => formatShortcutTooltip(t("sidebar.expand"), settingsStore.editorSettings.shortcuts.toggleSidebar));
const newQueryTooltip = computed(() => formatShortcutTooltip(labelFor("navicat.newQuery", "New Query", "toolbar.newQuery"), settingsStore.editorSettings.shortcuts.newQuery));
const aiTooltip = computed(() => formatShortcutTooltip(labelFor("navicat.ai", "AI"), settingsStore.editorSettings.shortcuts.toggleAiPanel));
const settingsTooltip = computed(() => (props.hasMcpUpdateAvailable ? t("toolbar.mcpUpdateAvailable") : formatShortcutTooltip(labelFor("navicat.settings", "Settings", "settings.title"), settingsStore.editorSettings.shortcuts.openSettings)));
const updateTooltip = computed(() => {
  if (props.hasUpdateAvailable && props.updateReady) return t("updates.restartRequiredTooltip");
  if (props.hasUpdateAvailable && props.updateReadyToInstall) {
    return t("updates.downloadedReady", { version: props.updateVersion ?? "" });
  }
  return labelFor("navicat.checkUpdates", "Check Updates", "updates.check");
});

interface RibbonActionItem {
  key: NavicatRibbonActionKey;
  group: NavicatRibbonGroupId;
  label: string;
  tooltip: string;
  icon: Component;
  iconAccentClass: string;
  active: boolean;
  disabled: boolean;
  action: () => void;
}

const ribbonActions = computed<RibbonActionItem[]>(() => [
  // Group 1: Core
  {
    key: "newConnection",
    group: "core",
    label: labelFor("navicat.newConnection", "Connection", "toolbar.newConnection"),
    tooltip: labelFor("navicat.newConnection", "New Connection", "toolbar.newConnection"),
    icon: DatabaseZap,
    iconAccentClass: "text-[#006746] dark:text-[#76DCAC]",
    active: false,
    disabled: false,
    action: () => emit("new-connection"),
  },
  {
    key: "newQuery",
    group: "core",
    label: labelFor("navicat.newQuery", "New Query", "toolbar.newQuery"),
    tooltip: newQueryTooltip.value,
    icon: FilePlus2,
    iconAccentClass: "text-[#005BA8] dark:text-[#87C7FF]",
    active: false,
    disabled: !props.canNewQuery,
    action: () => emit("new-query"),
  },
  // Group 2: SQL & Files
  {
    key: "sqlFiles",
    group: "sqlFiles",
    label: labelFor("navicat.sqlFiles", "SQL Files", "sqlFileTree.title"),
    tooltip: labelFor("navicat.sqlFiles", "SQL Files", "sqlFileTree.title"),
    icon: FolderTree,
    iconAccentClass: "text-[#0D7A6E] dark:text-[#6CD4C7]",
    active: props.showSqlFilePanel,
    disabled: false,
    action: () => emit("toggle-sql-file-panel"),
  },
  {
    key: "sqlLibrary",
    group: "sqlFiles",
    label: labelFor("navicat.sqlLibrary", "SQL Library", "sqlLibrary.title"),
    tooltip: labelFor("navicat.sqlLibrary", "SQL Library", "sqlLibrary.title"),
    icon: BookMarked,
    iconAccentClass: "text-[#3F5FB5] dark:text-[#95B3FF]",
    active: props.showSqlLibrary,
    disabled: false,
    action: () => emit("toggle-sql-library"),
  },
  {
    key: "bookmarks",
    group: "sqlFiles",
    label: labelFor("navicat.bookmarks", "Bookmarks", "editor.bookmarks.workspaceTitle"),
    tooltip: labelFor("navicat.bookmarks", "Bookmarks", "editor.bookmarks.workspaceTitle"),
    icon: Bookmark,
    iconAccentClass: "text-[#B57600] dark:text-[#F4C86A]",
    active: false,
    disabled: false,
    action: () => emit("open-bookmarks"),
  },
  // Group 3: Database Tools
  {
    key: "transfer",
    group: "tools",
    label: labelFor("navicat.transfer", "Data Transfer", "transfer.dataTransfer"),
    tooltip: labelFor("navicat.transfer", "Data Transfer", "transfer.dataTransfer"),
    icon: ArrowLeftRight,
    iconAccentClass: "text-[#C25E00] dark:text-[#FFCA80]",
    active: false,
    disabled: !props.hasConnections,
    action: () => emit("open-transfer"),
  },
  {
    key: "schemaDiff",
    group: "tools",
    label: labelFor("navicat.schemaDiff", "Schema Diff", "diff.title"),
    tooltip: labelFor("navicat.schemaDiff", "Schema Diff", "diff.title"),
    icon: GitCompareArrows,
    iconAccentClass: "text-[#6B46C1] dark:text-[#C0A2FF]",
    active: false,
    disabled: !props.hasConnections,
    action: () => emit("open-schema-diff"),
  },
  {
    key: "dataCompare",
    group: "tools",
    label: labelFor("navicat.dataCompare", "Data Compare", "dataCompare.title"),
    tooltip: labelFor("navicat.dataCompare", "Data Compare", "dataCompare.title"),
    icon: TableProperties,
    iconAccentClass: "text-[#0F7490] dark:text-[#7AD2EA]",
    active: false,
    disabled: !props.hasConnections,
    action: () => emit("open-data-compare"),
  },
  {
    key: "backups",
    group: "tools",
    label: labelFor("navicat.backups", "Backups", "databaseBackup.title"),
    tooltip: labelFor("navicat.backups", "Backups", "databaseBackup.title"),
    icon: CalendarClock,
    iconAccentClass: "text-[#2F6F4E] dark:text-[#85D3A8]",
    active: false,
    disabled: false,
    action: () => emit("open-backups"),
  },
  // Group 4: Extensions
  {
    key: "driverStore",
    group: "extensions",
    label: labelFor("navicat.drivers", "Drivers", "toolbar.driverManager"),
    tooltip: props.agentDriverUpdateCount > 0 ? `${labelFor("navicat.drivers", "Driver Store", "toolbar.driverManager")} (${props.agentDriverUpdateCount})` : labelFor("navicat.drivers", "Driver Store", "toolbar.driverManager"),
    icon: Package,
    iconAccentClass: "text-[#8A5300] dark:text-[#F2BA68]",
    active: props.showDriverStore,
    disabled: false,
    action: () => emit("open-driver-store"),
  },
  {
    key: "pluginCenter",
    group: "extensions",
    label: labelFor("navicat.plugins", "Plugins", "toolbar.pluginCenter"),
    tooltip: labelFor("navicat.plugins", "Plugin Center", "toolbar.pluginCenter"),
    icon: PlugZap,
    iconAccentClass: "text-[#7B3FA0] dark:text-[#D5A1F5]",
    active: props.showPluginCenter,
    disabled: false,
    action: () => emit("open-plugin-center"),
  },
  // Group 5: Workspace / AI
  {
    key: "history",
    group: "workspace",
    label: labelFor("navicat.history", "History", "history.title"),
    tooltip: labelFor("navicat.history", "Query History", "history.title"),
    icon: History,
    iconAccentClass: "text-[#475569] dark:text-[#CBD5E1]",
    active: props.showHistory,
    disabled: false,
    action: () => emit("toggle-history"),
  },
  {
    key: "ai",
    group: "workspace",
    label: labelFor("navicat.ai", "AI"),
    tooltip: aiTooltip.value,
    icon: Bot,
    iconAccentClass: "text-[#005BA8] dark:text-[#87C7FF]",
    active: props.showAiPanel,
    disabled: false,
    action: () => emit("toggle-ai"),
  },
]);

const RIBBON_DUOTONE_ICON_MAP: Record<NavicatRibbonActionKey, NavicatIconName> = {
  newConnection: "connection",
  newQuery: "newQuery",
  sqlFiles: "sqlFiles",
  sqlLibrary: "sqlLibrary",
  bookmarks: "bookmarks",
  transfer: "transfer",
  schemaDiff: "schemaDiff",
  dataCompare: "dataCompare",
  backups: "backups",
  driverStore: "driverStore",
  pluginCenter: "pluginCenter",
  history: "history",
  ai: "ai",
};

const ribbonActionByKey = computed(() => {
  const map = new Map<NavicatRibbonActionKey, RibbonActionItem>();
  for (const item of ribbonActions.value) {
    map.set(item.key, item);
  }
  return map;
});

// ──────────── Responsive ResizeObserver layout measurement ────────────

const ribbonEl = ref<HTMLElement | null>(null);
const leftFixedEl = ref<HTMLElement | null>(null);
const rightUtilityEl = ref<HTMLElement | null>(null);
const moreTriggerWrapEl = ref<HTMLElement | null>(null);

const containerWidth = ref(0);
const leftFixedWidth = ref(0);
const rightUtilityWidth = ref(0);
const horizontalPaddingPx = ref(NAVICAT_RIBBON_HORIZONTAL_PADDING_PX);
const measuredMoreButtonWidth = ref(0);
const measuredItemWidths = new Map<NavicatRibbonActionKey, number>();
const measuredUtilityWidths = new Map<NavicatRibbonUtilityKey, number>();
const measurementVersion = ref(0);
const itemElementRefs = new Map<NavicatRibbonActionKey, HTMLElement>();
const utilityElementRefs = new Map<NavicatRibbonUtilityKey, HTMLElement>();

function registerRibbonItemEl(key: NavicatRibbonActionKey, el: unknown) {
  if (el instanceof HTMLElement) {
    itemElementRefs.set(key, el);
  } else {
    itemElementRefs.delete(key);
  }
}

function registerUtilityEl(key: NavicatRibbonUtilityKey, el: unknown) {
  if (el instanceof HTMLElement) {
    utilityElementRefs.set(key, el);
  } else {
    utilityElementRefs.delete(key);
  }
}

function resolveRibbonHorizontalPadding(ribbon: HTMLElement): number {
  const computedStyle = typeof getComputedStyle === "function" ? getComputedStyle(ribbon) : null;
  const parsedLeft = computedStyle ? Number.parseFloat(computedStyle.paddingLeft) : Number.NaN;
  const parsedRight = computedStyle ? Number.parseFloat(computedStyle.paddingRight) : Number.NaN;
  const fallbackLeft = shouldReserveTrafficLight.value ? (props.trafficLightInsetPx ?? parseInt(macTrafficLightInsetPaddingForScale(settingsStore.editorSettings.uiScale), 10)) : 8;
  const fallbackRight = 8;
  const padLeft = Number.isFinite(parsedLeft) && parsedLeft > 0 ? parsedLeft : fallbackLeft;
  const padRight = Number.isFinite(parsedRight) && parsedRight > 0 ? parsedRight : fallbackRight;
  return Math.ceil(padLeft + padRight);
}

let layoutRaf = 0;
let resizeObserver: ResizeObserver | null = null;
let lastOverflowedUtilityKeys: readonly NavicatRibbonUtilityKey[] = [];

function measureLayoutNow() {
  const ribbon = ribbonEl.value;
  if (!ribbon) return;
  containerWidth.value = ribbon.clientWidth;
  leftFixedWidth.value = leftFixedEl.value?.offsetWidth ?? 0;
  rightUtilityWidth.value = rightUtilityEl.value?.offsetWidth ?? 0;
  horizontalPaddingPx.value = resolveRibbonHorizontalPadding(ribbon);

  let changed = false;
  if (!ribbonLayout.value.compactMode) {
    for (const [key, el] of itemElementRefs) {
      const width = Math.ceil(el.getBoundingClientRect().width);
      if (width > 0 && measuredItemWidths.get(key) !== width) {
        measuredItemWidths.set(key, width);
        changed = true;
      }
    }
    const moreWidth = Math.ceil(moreTriggerWrapEl.value?.getBoundingClientRect().width ?? 0);
    if (moreWidth > 0 && measuredMoreButtonWidth.value !== moreWidth) {
      measuredMoreButtonWidth.value = moreWidth;
      changed = true;
    }
  }
  for (const [key, el] of utilityElementRefs) {
    const width = Math.ceil(el.getBoundingClientRect().width);
    // Include the 2px gap-0.5 flex gap in the reclaimed width budget.
    const totalWidth = width > 0 ? width + 2 : 0;
    if (totalWidth > 0 && measuredUtilityWidths.get(key) !== totalWidth) {
      measuredUtilityWidths.set(key, totalWidth);
      changed = true;
    }
  }
  if (changed) {
    measurementVersion.value++;
  }
}

function scheduleMeasureLayout() {
  if (layoutRaf) return;
  layoutRaf = requestAnimationFrame(() => {
    layoutRaf = 0;
    measureLayoutNow();
  });
}

onMounted(() => {
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(scheduleMeasureLayout);
    if (ribbonEl.value) resizeObserver.observe(ribbonEl.value);
    if (leftFixedEl.value) resizeObserver.observe(leftFixedEl.value);
    if (rightUtilityEl.value) resizeObserver.observe(rightUtilityEl.value);
  }
  window.addEventListener("resize", scheduleMeasureLayout);
  document.fonts?.addEventListener("loadingdone", scheduleMeasureLayout);
  scheduleMeasureLayout();
});

onBeforeUnmount(() => {
  if (layoutRaf) cancelAnimationFrame(layoutRaf);
  window.clearTimeout(sqlLibrarySaveFeedbackTimer);
  resizeObserver?.disconnect();
  window.removeEventListener("resize", scheduleMeasureLayout);
  document.fonts?.removeEventListener("loadingdone", scheduleMeasureLayout);
});

watch(
  () => [props.menuBarCollapsed, props.showSidebarExpand, props.hasUpdateAvailable, props.showLogout, props.trafficLightInsetPx, props.windowState.showControls, showAlwaysOnTopButton.value, showPluginShortcutsInToolbar.value, settingsStore.editorSettings.uiScale],
  () => {
    void nextTick(scheduleMeasureLayout);
  },
);

watch(
  toolbarItems,
  () => {
    void nextTick(scheduleMeasureLayout);
  },
  { deep: true },
);

function isRibbonActionEnabled(key: NavicatRibbonActionKey): boolean {
  const prefs = toolbarItems.value;
  switch (key) {
    case "newConnection":
      return prefs.newConnection !== false;
    case "newQuery":
      return prefs.newQuery !== false;
    case "sqlFiles":
      return prefs.sqlFileTree !== false;
    case "sqlLibrary":
      return prefs.sqlLibrary !== false;
    case "bookmarks":
      return true;
    case "transfer":
      return prefs.dataTransfer !== false;
    case "schemaDiff":
      return prefs.schemaDiff !== false;
    case "dataCompare":
      return prefs.dataCompare !== false;
    case "backups":
      return prefs.databaseBackups !== false;
    case "driverStore":
      return prefs.driverManager !== false;
    case "pluginCenter":
      return prefs.pluginCenter !== false;
    case "history":
      return prefs.history !== false;
    case "ai":
      return prefs.ai !== false;
  }
}

const enabledRibbonKeys = computed<NavicatRibbonActionKey[]>(() => NAVICAT_RIBBON_ACTION_SPECS.map((spec) => spec.key).filter(isRibbonActionEnabled));

const enabledSecondaryUtilityKeys = computed<NavicatRibbonUtilityKey[]>(() => {
  const keys: NavicatRibbonUtilityKey[] = [];
  if (toolbarItems.value.immediateSync) keys.push("immediateSync");
  if (showAlwaysOnTopButton.value) keys.push("alwaysOnTop");
  if (toolbarItems.value.theme !== false) keys.push("theme");
  if (toolbarItems.value.checkUpdates) keys.push("checkUpdates");
  return keys;
});

const ribbonLayout = computed(() => {
  // Depend on measurementVersion so measured widths trigger recomputation.
  void measurementVersion.value;
  // Re-add currently hidden utility widths so overflowing utilities into "More"
  // does not shrink rightUtilityWidth and oscillate back and forth.
  const hiddenUtilityWidth = lastOverflowedUtilityKeys.reduce((sum, key) => sum + (measuredUtilityWidths.get(key) ?? NAVICAT_RIBBON_UTILITY_DEFAULT_WIDTH_PX), 0);
  const result = computeNavicatRibbonLayout({
    containerWidth: containerWidth.value,
    leftFixedWidth: leftFixedWidth.value,
    rightUtilityWidth: rightUtilityWidth.value + hiddenUtilityWidth,
    hasAlwaysMoreItems: true,
    enabledKeys: enabledRibbonKeys.value,
    measuredWidths: measuredItemWidths,
    horizontalPaddingPx: horizontalPaddingPx.value,
    moreButtonWidthPx: measuredMoreButtonWidth.value || undefined,
    secondaryUtilityKeys: enabledSecondaryUtilityKeys.value,
    measuredUtilityWidths,
  });
  lastOverflowedUtilityKeys = result.overflowedUtilityKeys;
  return result;
});

const overflowedUtilitySet = computed(() => new Set<NavicatRibbonUtilityKey>(ribbonLayout.value.overflowedUtilityKeys));

interface VisibleRibbonGroup {
  id: NavicatRibbonGroupId;
  items: RibbonActionItem[];
}

const visibleRibbonGroups = computed<VisibleRibbonGroup[]>(() => {
  const groups: VisibleRibbonGroup[] = [];
  for (const groupId of NAVICAT_RIBBON_GROUP_ORDER) {
    const items = ribbonActions.value.filter((item) => item.group === groupId && ribbonLayout.value.visibleKeys.has(item.key));
    if (items.length > 0) {
      groups.push({ id: groupId, items });
    }
  }
  return groups;
});

// ──────────── "More" dropdown (overflowed ribbon items + secondary actions) ────────────

interface ExecutableDropdownItem extends LightDropdownItem {
  action: () => void;
}

const moreActionItems = computed<ExecutableDropdownItem[]>(() => {
  const items: ExecutableDropdownItem[] = [];

  for (const key of ribbonLayout.value.overflowedKeys) {
    const item = ribbonActionByKey.value.get(key);
    if (!item) continue;
    items.push({
      value: `ribbon:${item.key}`,
      label: item.key === "driverStore" && props.agentDriverUpdateCount > 0 ? `${item.label} (${props.agentDriverUpdateCount})` : item.label,
      icon: item.icon,
      iconClass: item.iconAccentClass,
      disabled: item.disabled,
      action: item.action,
    });
  }

  const hasOverflowedRibbon = items.length > 0;
  let addedSecondary = false;
  const pushSecondary = (item: ExecutableDropdownItem) => {
    items.push({
      ...item,
      separatorBefore: !addedSecondary ? hasOverflowedRibbon : item.separatorBefore,
    });
    addedSecondary = true;
  };

  if (toolbarItems.value.openSql !== false) {
    pushSecondary({
      value: "open-sql-editor-file",
      label: labelFor("navicat.openSqlFile", "Open SQL File", "toolbar.openSql"),
      icon: FolderOpen,
      action: () => emit("open-sql-editor-file"),
    });
  }

  if (toolbarItems.value.sqlFile !== false) {
    pushSecondary({
      value: "open-sql-file",
      label: t("sqlFile.title"),
      icon: FileCode,
      disabled: !props.hasSqlFileConnections,
      action: () => emit("open-sql-file"),
    });
  }

  if (props.hasClosedTabs && toolbarItems.value.recentClosedTabs !== false) {
    pushSecondary({
      value: "recent-closed-tabs",
      label: labelFor("navicat.recentClosedTabs", "Recent Closed Tabs", "tabs.recentClosedTitle"),
      icon: History,
      action: () => emit("open-recent-closed-tabs"),
    });
  }

  let addedMeta = false;
  const pushMeta = (item: ExecutableDropdownItem) => {
    items.push({
      ...item,
      separatorBefore: !addedMeta && items.length > 0 ? true : item.separatorBefore,
    });
    addedMeta = true;
  };

  if (toolbarItems.value.mcpSettings !== false) {
    pushMeta({
      value: "open-mcp-settings",
      label: labelFor("navicat.mcpSettings", "MCP Settings", "settings.openMcpSettings"),
      icon: Waypoints,
      action: () => emit("open-mcp-settings"),
    });
  }

  if (toolbarItems.value.github !== false) {
    pushMeta({
      value: "open-github",
      label: labelFor("navicat.github", "GitHub"),
      icon: GithubGlyphIcon,
      action: () => emit("open-github"),
    });
  }

  // Overflowed right-side secondary utilities in ultra-narrow / 200% zoom mode
  let addedOverflowedUtility = false;
  const pushOverflowedUtility = (item: ExecutableDropdownItem) => {
    items.push({
      ...item,
      separatorBefore: !addedOverflowedUtility && items.length > 0 ? true : item.separatorBefore,
    });
    addedOverflowedUtility = true;
  };

  if (overflowedUtilitySet.value.has("immediateSync")) {
    pushOverflowedUtility({
      value: "utility:immediate-sync",
      label: labelFor("navicat.sync", "Immediate Sync", "toolbar.immediateSync"),
      icon: RefreshCw,
      disabled: props.immediateSyncing,
      action: () => emit("immediate-sync"),
    });
  }

  if (overflowedUtilitySet.value.has("alwaysOnTop")) {
    pushOverflowedUtility({
      value: "utility:always-on-top",
      label: props.windowState.isAlwaysOnTop ? t("toolbar.alwaysOnTopOff") : t("toolbar.alwaysOnTop"),
      icon: props.windowState.isAlwaysOnTop ? Pin : PinOff,
      action: () => emit("toggle-always-on-top"),
    });
  }

  if (overflowedUtilitySet.value.has("theme")) {
    pushOverflowedUtility({
      value: "utility:theme",
      label: `${t("toolbar.theme")}: ${themeModeLabel(props.themeMode)}`,
      icon: themeTriggerIcon.value,
      action: cycleThemeMode,
    });
  }

  if (overflowedUtilitySet.value.has("checkUpdates")) {
    pushOverflowedUtility({
      value: "utility:check-updates",
      label: props.hasUpdateAvailable ? t("updates.updateAction") : labelFor("navicat.checkUpdates", "Check Updates", "updates.check"),
      icon: CloudDownload,
      action: () => emit("check-updates"),
    });
  }

  return items;
});

function onMoreSelect(value: string) {
  const target = moreActionItems.value.find((item) => item.value === value);
  target?.action();
}

// ──────────── Collapsed Menu Bar compact "Menu" dropdown ────────────

const workspaceWindowMenuEnabled = computed(() => {
  if (!props.windowState.isDesktop || !props.workspaceWindowLabel) return false;
  if (props.workspaceWindowLabel === "main" && !settingsStore.editorSettings.crossWindowTabDragPreviewEnabled) return false;
  return props.workspaceWindowLabel !== "main" || (props.workspaceWindowTargets?.length ?? 0) > 0;
});

const effectiveSidebarOpen = computed(() => {
  if (typeof props.sidebarOpen === "boolean") return props.sidebarOpen;
  return !props.showSidebarExpand;
});

const collapsedMenuItems = computed<LightDropdownItem[]>(() => {
  const items: LightDropdownItem[] = [
    {
      value: "show-menu-bar",
      label: labelFor("navicat.showMenuBar", "Show Menu Bar"),
      icon: PanelTopOpen,
    },
    {
      value: "toggle-sidebar",
      label: labelFor("navicat.toggleSidebar", effectiveSidebarOpen.value ? "Hide Sidebar" : "Show Sidebar", effectiveSidebarOpen.value ? "sidebar.collapse" : "sidebar.expand"),
      icon: PanelLeft,
    },
    {
      value: "switch-to-dbx-shell",
      label: labelFor("navicat.switchToDbxShell", "Switch to DBX Native Shell"),
      icon: LayoutPanelLeft,
    },
    {
      value: "new-connection",
      label: labelFor("navicat.newConnection", "New Connection", "toolbar.newConnection"),
      icon: DatabaseZap,
      separatorBefore: true,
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
    },
    {
      value: "open-sql-file",
      label: t("sqlFile.title"),
      icon: FileCode,
      disabled: !props.hasSqlFileConnections,
    },
    {
      value: "open-mcp-settings",
      label: labelFor("navicat.mcpSettings", "MCP Settings", "settings.openMcpSettings"),
      icon: Waypoints,
      separatorBefore: true,
    },
    {
      value: "open-settings",
      label: labelFor("navicat.settings", "Settings", "settings.title"),
      icon: Settings,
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

  if (workspaceWindowMenuEnabled.value) {
    const windowItems = buildWorkspaceWindowDropdownItems(props.workspaceWindowLabel, props.workspaceWindowTargets, props.workspaceWindowNames, t);
    windowItems.forEach((item, index) => {
      items.push({
        ...item,
        value: item.value === CONSOLIDATE_WORKSPACE_WINDOWS ? CONSOLIDATE_WORKSPACE_WINDOWS : `window:${item.value}`,
        separatorBefore: index === 0 ? true : item.separatorBefore,
      });
    });
  }

  items.push(
    {
      value: "check-updates",
      label: labelFor("navicat.checkUpdates", "Check for Updates", "updates.check"),
      icon: CloudDownload,
      separatorBefore: true,
    },
    {
      value: "open-github",
      label: labelFor("navicat.github", "GitHub"),
      icon: GithubGlyphIcon,
    },
  );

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

function onCollapsedMenuOpenChange(open: boolean) {
  if (open && workspaceWindowMenuEnabled.value) {
    emit("refresh-workspace-windows");
  }
}

function onCollapsedMenuSelect(value: string) {
  switch (value) {
    case "show-menu-bar":
      emit("toggle-menu-bar");
      break;
    case "toggle-sidebar":
      emit("toggle-sidebar");
      break;
    case "switch-to-dbx-shell":
      emit("switch-to-dbx-shell");
      break;
    case "new-connection":
      emit("new-connection");
      break;
    case "new-query":
      emit("new-query");
      break;
    case "open-sql-editor-file":
      emit("open-sql-editor-file");
      break;
    case "open-sql-file":
      emit("open-sql-file");
      break;
    case "open-mcp-settings":
      emit("open-mcp-settings");
      break;
    case "open-settings":
      emit("open-settings");
      break;
    case "recent-closed-tabs":
      emit("open-recent-closed-tabs");
      break;
    case CONSOLIDATE_WORKSPACE_WINDOWS:
      emit("consolidate-workspace-windows");
      break;
    case "check-updates":
      emit("check-updates");
      break;
    case "open-github":
      emit("open-github");
      break;
    case "logout":
      emit("logout");
      break;
    default:
      if (value.startsWith("window:")) {
        emit("focus-workspace-window", value.slice("window:".length));
      }
      break;
  }
}

function onCollapsedMenuItemAction(value: string) {
  if (value.startsWith("window:")) {
    emit("request-rename-workspace-window", value.slice("window:".length));
  }
}

const showMenuBarLabel = computed(() => labelFor("navicat.showMenuBar", "Show Menu Bar"));
const moreLabel = computed(() => labelFor("navicat.more", "More", "common.more"));
const menuLabel = computed(() => labelFor("navicat.menu", "Menu"));
const dropdownContentClass = "min-w-48 rounded-[3px] border border-[var(--navicat-border,var(--border))] py-1 text-[12px]";
const dropdownItemClass = "rounded-[2px] px-2 py-1 text-[12px]";
</script>

<template>
  <div
    ref="ribbonEl"
    data-navicat-ribbon
    role="toolbar"
    class="navicat-ribbon relative z-10 flex h-[64px] shrink-0 flex-nowrap items-center overflow-hidden px-2 select-none"
    :style="ribbonStyle"
    :data-tauri-drag-region="menuBarCollapsed ? drag.nativeDragRegion : undefined"
    @pointerdown="menuBarCollapsed ? drag.onPointerDown($event) : undefined"
    @pointermove="menuBarCollapsed ? drag.onPointerMove($event) : undefined"
    @pointerup="menuBarCollapsed ? drag.clearDrag($event) : undefined"
    @pointercancel="menuBarCollapsed ? drag.clearDrag($event) : undefined"
    @lostpointercapture="menuBarCollapsed ? drag.clearDrag($event) : undefined"
    @dblclick="menuBarCollapsed ? drag.onDoubleClick($event) : undefined"
  >
    <!-- Left fixed cluster: collapsed menu trigger, show menu bar expand button, sidebar expand button -->
    <div ref="leftFixedEl" class="flex shrink-0 items-center gap-1">
      <template v-if="menuBarCollapsed">
        <LightDropdown
          model-value=""
          :items="collapsedMenuItems"
          :trigger-icon="Menu"
          :trigger-label="menuLabel"
          :aria-label="menuLabel"
          trigger-class="navicat-ribbon-button inline-flex h-[56px] min-w-[46px] shrink-0 flex-col items-center justify-center gap-1 rounded-[2px] px-1.5 text-[12px] leading-tight whitespace-nowrap text-[var(--navicat-fg,var(--foreground))] transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring"
          trigger-icon-class="h-5 w-5 shrink-0 text-[var(--navicat-muted-fg,var(--muted-foreground))]"
          :content-class="dropdownContentClass"
          :item-class="dropdownItemClass"
          item-icon-class="h-3.5 w-3.5"
          :show-trigger-label="!ribbonLayout.compactMode"
          :show-chevron="false"
          :highlight-selected="false"
          check-position="none"
          :match-trigger-width="false"
          align="start"
          @update:open="onCollapsedMenuOpenChange"
          @update:model-value="onCollapsedMenuSelect"
          @item-action="onCollapsedMenuItemAction"
        />

        <Tooltip>
          <TooltipTrigger as-child>
            <Button
              data-navicat-expand-menubar
              variant="ghost"
              size="icon"
              class="h-7 w-7 shrink-0 rounded-[2px] text-[var(--navicat-muted-fg,var(--muted-foreground))] hover:bg-[var(--navicat-hover,var(--accent))] hover:text-[var(--navicat-fg,var(--foreground))]"
              :aria-label="showMenuBarLabel"
              @click="emit('toggle-menu-bar')"
            >
              <ChevronDown class="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ showMenuBarLabel }}</TooltipContent>
        </Tooltip>

        <span class="mx-1 h-9 w-px shrink-0 bg-[var(--navicat-border,var(--border))]" aria-hidden="true" />
      </template>

      <Tooltip v-if="showSidebarExpand">
        <TooltipTrigger as-child>
          <Button
            data-navicat-expand-sidebar
            variant="ghost"
            size="icon"
            class="mr-1 h-8 w-8 shrink-0 rounded-[2px] text-[var(--navicat-muted-fg,var(--muted-foreground))] hover:bg-[var(--navicat-hover,var(--accent))] hover:text-[var(--navicat-fg,var(--foreground))]"
            :aria-label="t('sidebar.expand')"
            @click="emit('expand-sidebar')"
          >
            <ChevronsRight class="h-4 w-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{{ sidebarExpandTooltip }}</TooltipContent>
      </Tooltip>
    </div>

    <!-- Main Ribbon Action Groups -->
    <div class="flex shrink-0 flex-nowrap items-center gap-2">
      <template v-for="(group, groupIndex) in visibleRibbonGroups" :key="group.id">
        <span v-if="groupIndex > 0" class="h-7 w-px shrink-0 bg-[var(--navicat-border,var(--border))] opacity-55" aria-hidden="true" />
        <div class="flex shrink-0 flex-nowrap items-center gap-1" :data-navicat-ribbon-group="group.id">
          <Tooltip v-for="item in group.items" :key="item.key">
            <TooltipTrigger as-child>
              <button
                :ref="(el) => registerRibbonItemEl(item.key, el)"
                type="button"
                :data-navicat-ribbon-item="item.key"
                :disabled="item.disabled"
                :aria-label="item.tooltip"
                :aria-pressed="item.active || undefined"
                class="navicat-ribbon-button relative inline-flex h-[56px] shrink-0 flex-col items-center justify-center gap-1 rounded-[4px] px-1.5 text-[12px] leading-tight whitespace-nowrap transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                :class="[ribbonLayout.compactMode ? 'min-w-[38px]' : 'min-w-[60px]', item.active ? 'navicat-ribbon-button--active' : '', item.key === 'sqlLibrary' && sqlLibrarySaveFeedbackActive ? 'navicat-sql-library-saved' : '']"
                @click="item.action()"
              >
                <span class="relative inline-flex h-7 w-7 shrink-0 items-center justify-center">
                  <NavicatIcons :name="RIBBON_DUOTONE_ICON_MAP[item.key]" :size="26" class="transition-transform duration-150" />
                  <!-- SQL Library save feedback checkmark badge -->
                  <span v-if="item.key === 'sqlLibrary' && sqlLibrarySaveFeedbackActive" class="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-[#006746] text-white shadow-xs dark:bg-[#76DCAC] dark:text-slate-950" aria-hidden="true">
                    <Check class="h-2.5 w-2.5" :stroke-width="3" />
                  </span>
                  <!-- Driver Store update dot -->
                  <span
                    v-if="item.key === 'driverStore' && agentDriverUpdateCount > 0"
                    class="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-red-500 ring-1 ring-[var(--navicat-ribbon-bg,var(--background))]"
                    :aria-label="t('toolbar.updatableDriverCount')"
                    :title="t('toolbar.updatableDriverCount')"
                  />
                  <!-- AI Assistant awaiting confirmation (amber) / active run (primary) badge -->
                  <span
                    v-if="item.key === 'ai' && awaitingAiRunCount > 0"
                    class="navicat-ai-awaiting-badge bg-amber-500 absolute -right-1.5 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-[#874900] px-0.5 text-[9px] font-semibold leading-none text-white dark:bg-[#FFCA80] dark:text-[#1E2227]"
                    :aria-label="t('ai.toolbarAwaitingConfirmation', { count: awaitingAiRunCount })"
                    :title="t('ai.toolbarAwaitingConfirmation', { count: awaitingAiRunCount })"
                  >
                    {{ awaitingAiRunCount > 9 ? "9+" : awaitingAiRunCount }}
                  </span>
                  <span v-else-if="item.key === 'ai' && activeAiRunCount > 0" class="absolute -right-1.5 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-[9px] font-semibold leading-none text-primary-foreground">
                    {{ activeAiRunCount > 9 ? "9+" : activeAiRunCount }}
                  </span>
                </span>
                <span v-if="!ribbonLayout.compactMode" class="max-w-[78px] truncate text-[12px] leading-tight text-[var(--navicat-fg,var(--foreground))]">
                  {{ item.label }}
                </span>
              </button>
            </TooltipTrigger>
            <TooltipContent>{{ item.tooltip }}</TooltipContent>
          </Tooltip>
        </div>
      </template>

      <!-- Overflow / More dropdown (always accessible for secondary + overflowed items) -->
      <template v-if="moreActionItems.length > 0">
        <span v-if="visibleRibbonGroups.length > 0" class="h-9 w-px shrink-0 bg-[var(--navicat-border,var(--border))]" aria-hidden="true" />
        <span ref="moreTriggerWrapEl" class="inline-flex shrink-0">
          <LightDropdown
            model-value=""
            :items="moreActionItems"
            :trigger-icon="Ellipsis"
            :trigger-label="moreLabel"
            :aria-label="moreLabel"
            :trigger-class="
              [
                'navicat-ribbon-button relative inline-flex h-[56px] shrink-0 flex-col items-center justify-center gap-1 rounded-[2px] px-1.5 text-[12px] leading-tight whitespace-nowrap text-[var(--navicat-fg,var(--foreground))] transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
                ribbonLayout.compactMode ? 'min-w-[36px]' : 'min-w-[52px]',
              ].join(' ')
            "
            trigger-icon-class="h-5 w-5 shrink-0 text-[var(--navicat-muted-fg,var(--muted-foreground))]"
            :content-class="dropdownContentClass"
            :item-class="dropdownItemClass"
            item-icon-class="h-3.5 w-3.5"
            :show-trigger-label="!ribbonLayout.compactMode"
            :show-chevron="false"
            :highlight-selected="false"
            check-position="none"
            :match-trigger-width="false"
            align="start"
            @update:model-value="onMoreSelect"
          />
        </span>
      </template>
    </div>

    <!-- Flexible drag spacer (>= 40px preserved) -->
    <div data-navicat-drag-surface class="flex-1 min-w-[40px] self-stretch" :data-tauri-drag-region="menuBarCollapsed ? drag.nativeDragRegion : undefined" />

    <!-- Right compact utility cluster -->
    <div ref="rightUtilityEl" data-navicat-ribbon-utilities class="flex shrink-0 flex-nowrap items-center gap-0.5">
      <PluginShortcutToolbar v-if="showPluginShortcutsInToolbar" :dropdown-only="settingsStore.editorSettings.pluginShortcuts.position === 'plugin-center'" @layout-change="scheduleMeasureLayout" />

      <span v-if="toolbarItems.immediateSync && !overflowedUtilitySet.has('immediateSync')" :ref="(el) => registerUtilityEl('immediateSync', el)" class="inline-flex shrink-0">
        <Tooltip>
          <TooltipTrigger as-child>
            <Button variant="ghost" size="icon" class="h-7 w-7 shrink-0 rounded-[2px]" :aria-label="labelFor('navicat.sync', 'Immediate Sync', 'toolbar.immediateSync')" :aria-busy="immediateSyncing" :disabled="immediateSyncing" @click="emit('immediate-sync')">
              <RefreshCw class="h-4 w-4" :class="{ 'animate-spin': immediateSyncing }" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ labelFor("navicat.sync", "Immediate Sync", "toolbar.immediateSync") }}</TooltipContent>
        </Tooltip>
      </span>

      <span v-if="toolbarItems.checkUpdates && !overflowedUtilitySet.has('checkUpdates')" :ref="(el) => registerUtilityEl('checkUpdates', el)" class="inline-flex shrink-0">
        <Tooltip>
          <TooltipTrigger as-child>
            <Button
              data-toolbar-update-trigger
              :data-toolbar-update-action="hasUpdateAvailable ? '' : undefined"
              :variant="hasUpdateAvailable ? 'default' : 'ghost'"
              :size="hasUpdateAvailable ? 'sm' : 'icon'"
              class="shrink-0 rounded-[2px]"
              :class="hasUpdateAvailable ? 'h-7 gap-1 px-2 text-xs' : 'h-7 w-7'"
              :aria-label="hasUpdateAvailable ? t('updates.updateAction') : labelFor('navicat.checkUpdates', 'Check Updates', 'updates.check')"
              @click="emit('check-updates')"
            >
              <template v-if="hasUpdateAvailable">
                <CloudDownload class="h-3.5 w-3.5" />
                <span>{{ t("updates.updateAction") }}</span>
              </template>
              <ToolbarUpdateIcon v-else :available="false" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ updateTooltip }}</TooltipContent>
        </Tooltip>
      </span>

      <div v-if="toolbarItems.exportProgress !== false" class="inline-flex shrink-0">
        <ExportProgressPopover />
      </div>

      <span v-if="showAlwaysOnTopButton && !overflowedUtilitySet.has('alwaysOnTop')" :ref="(el) => registerUtilityEl('alwaysOnTop', el)" class="inline-flex shrink-0">
        <Tooltip>
          <TooltipTrigger as-child>
            <Button
              variant="ghost"
              size="icon"
              class="h-7 w-7 shrink-0 rounded-[2px]"
              :class="{ 'bg-accent text-accent-foreground': windowState.isAlwaysOnTop }"
              :aria-pressed="windowState.isAlwaysOnTop"
              :aria-label="windowState.isAlwaysOnTop ? t('toolbar.alwaysOnTopOff') : t('toolbar.alwaysOnTop')"
              @click="emit('toggle-always-on-top')"
            >
              <Pin v-if="windowState.isAlwaysOnTop" class="h-4 w-4 fill-current" />
              <PinOff v-else class="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ windowState.isAlwaysOnTop ? t("toolbar.alwaysOnTopOff") : t("toolbar.alwaysOnTop") }}</TooltipContent>
        </Tooltip>
      </span>

      <span v-if="toolbarItems.theme !== false && !overflowedUtilitySet.has('theme')" :ref="(el) => registerUtilityEl('theme', el)" class="inline-flex shrink-0">
        <Tooltip>
          <TooltipTrigger as-child>
            <Button variant="ghost" size="icon" class="h-7 w-7 shrink-0 rounded-[2px]" :aria-label="t('toolbar.theme')" @click="cycleThemeMode">
              <component :is="themeTriggerIcon" :key="themeMode" class="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ `${t("toolbar.theme")}: ${themeModeLabel(themeMode)}` }}</TooltipContent>
        </Tooltip>
      </span>

      <Tooltip v-if="toolbarItems.settings !== false">
        <TooltipTrigger as-child>
          <Button data-navicat-ribbon-settings variant="ghost" size="icon" class="relative h-7 w-7 shrink-0 rounded-[2px]" :class="{ 'bg-accent text-accent-foreground': showSettingsPage }" :aria-label="labelFor('navicat.settings', 'Settings', 'settings.title')" @click="emit('open-settings')">
            <Settings class="h-4 w-4" />
            <span v-if="hasMcpUpdateAvailable" class="absolute right-1 top-1 h-2 w-2 rounded-full bg-red-500 ring-1 ring-[var(--navicat-ribbon-bg,var(--background))]" :aria-label="t('toolbar.mcpUpdateAvailable')" :title="t('toolbar.mcpUpdateAvailable')" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{{ settingsTooltip }}</TooltipContent>
      </Tooltip>

      <Tooltip v-if="showLogout && toolbarItems.logout !== false">
        <TooltipTrigger as-child>
          <Button variant="ghost" size="icon" class="h-7 w-7 shrink-0 rounded-[2px]" :aria-label="labelFor('navicat.logout', 'Log Out', 'auth.logout')" @click="emit('logout')">
            <LogOut class="h-4 w-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{{ labelFor("navicat.logout", "Log Out", "auth.logout") }}</TooltipContent>
      </Tooltip>

      <div v-if="menuBarCollapsed && windowState.showControls" class="navicat-ribbon-window-controls ml-1 flex shrink-0 self-start">
        <WindowControls :is-maximized="windowState.isMaximized" @minimize="emit('minimize')" @toggle-maximize="emit('toggle-maximize')" @close="emit('close')" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.navicat-ribbon {
  background: var(--navicat-ribbon-bg, var(--dbx-chrome, var(--background)));
  border-bottom: 1px solid var(--navicat-border, var(--border));
  color: var(--navicat-fg, var(--foreground));
}

.navicat-ribbon-button:hover:not(:disabled) {
  background: var(--navicat-hover, var(--accent));
}

.navicat-ribbon-button:active:not(:disabled) {
  background: var(--navicat-active, color-mix(in srgb, var(--accent) 85%, var(--foreground) 15%));
}

.navicat-ribbon-button--active {
  background: var(--navicat-active, var(--accent));
  box-shadow: inset 0 -2px 0 0 var(--navicat-accent, var(--primary));
}

.navicat-sql-library-saved {
  box-shadow: inset 0 0 0 1px color-mix(in srgb, #006746 45%, transparent);
}

.navicat-ai-awaiting-badge {
  background-color: #874900;
  color: #ffffff;
}

:global(html.dark) .navicat-ai-awaiting-badge {
  background-color: #ffca80;
  color: #1e2227;
}

.navicat-ribbon-window-controls :deep(button) {
  height: 32px;
}

.navicat-ribbon-window-controls :deep(.dbx-gnome-window-button) {
  height: 24px;
  width: 24px;
}
</style>
