<script setup lang="ts">
import { TOOLBAR_ITEM_GROUPS, isToolbarMenuItem, toolbarGroupOrder, orderToolbarItems } from "@/lib/settings/toolbarCustomization";
import { computed, defineAsyncComponent, ref, shallowRef, onMounted, onBeforeUnmount, h, nextTick, watch } from "vue";
import { useI18n } from "vue-i18n";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ChevronsRight,
  DatabaseZap,
  Ellipsis,
  FilePlus2,
  FolderOpen,
  Moon,
  Sun,
  SunMoon,
  History,
  Bot,
  ArrowLeftRight,
  FileCode,
  BookMarked,
  GitCompareArrows,
  TableProperties,
  Settings,
  LogOut,
  CloudDownload,
  Package,
  PlugZap,
  FileDown,
  FolderTree,
  Pin,
  PinOff,
  CalendarClock,
  Waypoints,
  RefreshCw,
  AppWindow,
  PanelsTopLeft,
  Pencil,
  ChevronsLeft,
} from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import LightDropdown, { type LightDropdownItem } from "@/components/ui/LightDropdown.vue";
import WindowControls from "@/components/layout/WindowControls.vue";
import ExportProgressPopover from "@/components/export/ExportProgressPopover.vue";
import ToolbarUpdateIcon from "@/components/layout/ToolbarUpdateIcon.vue";
import PluginShortcutToolbar from "@/components/plugins/PluginShortcutToolbar.vue";
import AppLogo from "@/components/icons/AppLogo.vue";
import { MAC_TRAFFIC_LIGHT_X, macTrafficLightInsetPaddingForScale, shouldReserveMacTrafficLightInset, useWindowControls } from "@/composables/useWindowControls";
import { useToast } from "@/composables/useToast";
import { useSettingsStore } from "@/stores/settingsStore";
import { isSystemAppThemeMode, type AppThemeMode } from "@/lib/app/appTheme";
import { formatShortcutTooltip } from "@/lib/editor/shortcutDisplay";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { isWindows } from "@/lib/backend/platform";

const RecentClosedTabsDialog = defineAsyncComponent(() => import("@/components/tabs/RecentClosedTabsDialog.vue"));
const showRecentClosedTabs = ref(false);

const GithubIcon = {
  render() {
    return h("svg", { class: "h-4 w-4", viewBox: "0 0 24 24", fill: "currentColor" }, [
      h("path", {
        d: "M12 0C5.37 0 0 5.37 0 12c0 5.3 3.438 9.8 8.205 11.387.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.09-.745.083-.729.083-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 21.795 24 17.295 24 12 24 5.37 18.627 0 12 0z",
      }),
    ]);
  },
};

const props = defineProps<{
  isDark: boolean;
  themeMode: AppThemeMode;
  workspaceWindowLabel?: string;
  workspaceWindowTargets?: Array<{ label: string; title: string }>;
  workspaceWindowNames?: Readonly<Record<string, string>>;
  showSidebarExpand?: boolean;
  showAiPanel: boolean;
  activeAiRunCount: number;
  /** Runs awaiting a write confirmation; the badge turns amber to outrank the
   *  plain active count (parent PRD §4 line 71). */
  awaitingAiRunCount: number;
  showHistory: boolean;
  showSqlLibrary: boolean;
  sqlLibrarySaveFeedbackId: number;
  showSqlFilePanel: boolean;
  showDriverStore: boolean;
  showPluginCenter: boolean;
  showSettingsPage: boolean;
  checkingUpdates: boolean;
  updateVersion?: string;
  hasUpdateAvailable: boolean;
  isDownloadingUpdate: boolean;
  downloadProgress: number | null;
  updateReadyToInstall: boolean;
  updateReady: boolean;
  agentDriverUpdateCount: number;
  hasMcpUpdateAvailable: boolean;
  hasConnections: boolean;
  hasClosedTabs?: boolean;
  canNewQuery: boolean;
  hasSqlFileConnections: boolean;
  immediateSyncing: boolean;
  showLogout?: boolean;
}>();

const emit = defineEmits<{
  "expand-sidebar": [];
  "new-connection": [];
  "new-query": [];
  "open-sql-editor-file": [];
  "set-theme-mode": [mode: AppThemeMode];
  "toggle-ai": [];
  "toggle-history": [];
  "toggle-sql-library": [];
  "toggle-sql-file-panel": [];
  "open-bookmarks": [];
  "open-github": [];
  "open-settings": [];
  "open-driver-store": [];
  "open-plugin-center": [];
  "check-updates": [];
  "open-transfer": [];
  "open-sql-file": [];
  "open-schema-diff": [];
  "open-data-compare": [];
  "open-backups": [];
  "open-mcp-settings": [];
  "focus-workspace-window": [label: string];
  "refresh-workspace-windows": [];
  "consolidate-workspace-windows": [];
  "rename-workspace-window": [label: string, name: string];
  "immediate-sync": [];
  logout: [];
}>();

const { t } = useI18n();
const { toast } = useToast();

const settingsStore = useSettingsStore();
const CONSOLIDATE_WORKSPACE_WINDOWS = "__consolidate-workspace-windows__";
const toolbarItems = computed(() => settingsStore.editorSettings.toolbarItems);
const orderedToolbarKeys = computed(() => ({
  primary: toolbarGroupOrder(settingsStore.editorSettings.toolbarItemOrder, "left").filter((key) => !isToolbarMenuItem(key) || toolbarItems.value.pinnedMenuItems.includes(key)),
  menu: toolbarGroupOrder(settingsStore.editorSettings.toolbarItemOrder, "menu"),
  right: toolbarGroupOrder(settingsStore.editorSettings.toolbarItemOrder, "right"),
  controls: toolbarGroupOrder(settingsStore.editorSettings.toolbarItemOrder, "controls"),
}));
watch(orderedToolbarKeys, resetToolbarMeasurement, { deep: true });
const webLogoPosition = computed(() => settingsStore.editorSettings.webLogoPosition ?? "left");
const showToolbarUpdateEntry = computed(() => toolbarItems.value.checkUpdates);
const { isMac, isDesktop, showControls, isMaximized, isFullscreen, isAlwaysOnTop, minimize, toggleMaximize, toggleAlwaysOnTop, close } = useWindowControls();
const compactWebToolbarWidth = 760;
const compactWebToolbar = ref(!isDesktop && window.innerWidth <= compactWebToolbarWidth);
const useWindowsToolbarDrag = isDesktop && isWindows();
const nativeToolbarDragRegion = useWindowsToolbarDrag ? undefined : "";
const workspaceWindowLabels = computed(() => [...new Set([props.workspaceWindowLabel, ...(props.workspaceWindowTargets ?? []).map((window) => window.label)])].filter((label): label is string => !!label));
const detachedWindowLabels = computed(() => workspaceWindowLabels.value.filter((label) => label !== "main").sort());
function defaultWorkspaceWindowName(label: string) {
  return label === "main" ? t("contextMenu.mainWindow") : t("contextMenu.detachedWindow", { number: detachedWindowLabels.value.indexOf(label) + 1 });
}
function workspaceWindowName(label: string) {
  return props.workspaceWindowNames?.[label] || defaultWorkspaceWindowName(label);
}
const workspaceWindowCaption = computed(() => (isDesktop && props.workspaceWindowLabel ? workspaceWindowName(props.workspaceWindowLabel) : ""));
const workspaceWindowMenuVisible = computed(() => {
  if (!isDesktop || !props.workspaceWindowLabel) return false;
  if (props.workspaceWindowLabel === "main" && !settingsStore.editorSettings.crossWindowTabDragPreviewEnabled) return false;
  return props.workspaceWindowLabel !== "main" || (props.workspaceWindowTargets?.length ?? 0) > 0;
});
const workspaceWindowItems = computed<LightDropdownItem[]>(() => {
  if (!props.workspaceWindowLabel) return [];
  const items: LightDropdownItem[] = workspaceWindowLabels.value.map((value) => {
    const label = workspaceWindowName(value);
    return {
      label,
      value,
      title: label,
      icon: value === "main" ? AppWindow : PanelsTopLeft,
      disabled: value === props.workspaceWindowLabel,
      trailingAction: { label: t("contextMenu.renameWorkspaceWindow", { name: label }), icon: Pencil },
    };
  });
  if (props.workspaceWindowLabel === "main" && detachedWindowLabels.value.length > 0) {
    items.push({
      label: t("contextMenu.consolidateWorkspaceWindows"),
      value: CONSOLIDATE_WORKSPACE_WINDOWS,
      title: t("contextMenu.consolidateWorkspaceWindows"),
      icon: PanelsTopLeft,
      separatorBefore: true,
    });
  }
  return items;
});
function handleWorkspaceWindowSelection(value: string) {
  if (value === CONSOLIDATE_WORKSPACE_WINDOWS) emit("consolidate-workspace-windows");
  else emit("focus-workspace-window", value);
}
const workspaceWindowRenameTarget = ref<string>();
const workspaceWindowRenameDraft = ref("");

function openWorkspaceWindowRename(label: string) {
  workspaceWindowRenameDraft.value = workspaceWindowName(label);
  workspaceWindowRenameTarget.value = label;
}

function saveWorkspaceWindowRename() {
  const label = workspaceWindowRenameTarget.value;
  if (label && workspaceWindowLabels.value.includes(label)) {
    const name = workspaceWindowRenameDraft.value.trim();
    emit("rename-workspace-window", label, name === defaultWorkspaceWindowName(label) ? "" : name);
  }
  workspaceWindowRenameTarget.value = undefined;
}
// The always-on-top control is opt-in (外观 → 工具栏): the right side of the
// toolbar is the most crowded strip in the app. Keep the command available
// while the window is pinned, even when its toolbar setting is off.
const showAlwaysOnTopButton = computed(() => isDesktop && (toolbarItems.value.alwaysOnTop || isAlwaysOnTop.value));
const alwaysOnTopLabel = computed(() => t(isAlwaysOnTop.value ? "toolbar.alwaysOnTopOff" : "toolbar.alwaysOnTop"));
const updateTooltip = computed(() => {
  if (props.hasUpdateAvailable && props.updateReady) return t("updates.restartRequiredTooltip");
  if (props.hasUpdateAvailable && props.updateReadyToInstall) return t("updates.downloadedReady", { version: props.updateVersion ?? "" });
  return t("updates.check");
});
const sidebarExpandTooltip = computed(() => formatShortcutTooltip(t("sidebar.expand"), settingsStore.editorSettings.shortcuts.toggleSidebar));
const newQueryTooltip = computed(() => formatShortcutTooltip(t("toolbar.newQuery"), settingsStore.editorSettings.shortcuts.newQuery));
const aiTooltip = computed(() => formatShortcutTooltip("AI", settingsStore.editorSettings.shortcuts.toggleAiPanel));
const settingsTooltip = computed(() => (props.hasMcpUpdateAvailable ? t("toolbar.mcpUpdateAvailable") : formatShortcutTooltip(t("settings.title"), settingsStore.editorSettings.shortcuts.openSettings)));

const sqlLibrarySaveFeedbackActive = ref(false);
const SQL_LIBRARY_BOOKMARK_PATH = "M10 2 L10 10 L13 7 L16 10 L16 2";
const SQL_LIBRARY_CHECK_PATH = "M9 9.5 L9 9.5 L11 11.5 L15 7.5 L15 7.5";
type SvgAnimateElement = SVGElement & { beginElement?: () => void };
const sqlLibraryIconPathRef = shallowRef<SVGPathElement | null>(null);
const sqlLibraryMorphToCheckRef = shallowRef<SvgAnimateElement | null>(null);
const sqlLibraryMorphToBookmarkRef = shallowRef<SvgAnimateElement | null>(null);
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

watch(sqlLibrarySaveFeedbackActive, async (active) => {
  await nextTick();
  const path = sqlLibraryIconPathRef.value;
  const animation = active ? sqlLibraryMorphToCheckRef.value : sqlLibraryMorphToBookmarkRef.value;
  const destination = active ? SQL_LIBRARY_CHECK_PATH : SQL_LIBRARY_BOOKMARK_PATH;
  if (!path) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || !animation?.beginElement) {
    path.setAttribute("d", destination);
    return;
  }
  animation.beginElement();
});

const themeTriggerIcon = computed(() => {
  if (isSystemAppThemeMode(props.themeMode)) return SunMoon;
  return props.isDark ? Moon : Sun;
});

const themeCycle: AppThemeMode[] = ["light", "dark", "system"];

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

const toolbarDragThreshold = 4;
let toolbarDragStart: { pointerId: number; x: number; y: number } | undefined;

function toolbarDragTarget(e: MouseEvent): HTMLElement | undefined {
  const { target, currentTarget } = e;
  if (target instanceof HTMLElement && (target === currentTarget || target.hasAttribute("data-toolbar-workspace-spacer"))) {
    return target;
  }
}

function onToolbarPointerDown(e: PointerEvent) {
  if (!useWindowsToolbarDrag || !e.isPrimary || e.button !== 0) return;
  const target = toolbarDragTarget(e);
  if (!target) return;
  toolbarDragStart = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
  target.setPointerCapture?.(e.pointerId);
}

function clearToolbarDrag(e: PointerEvent) {
  if (toolbarDragStart?.pointerId === e.pointerId) toolbarDragStart = undefined;
}

function onToolbarPointerMove(e: PointerEvent) {
  const start = toolbarDragStart;
  if (start?.pointerId !== e.pointerId) return;
  if ((e.buttons & 1) === 0) {
    clearToolbarDrag(e);
    return;
  }
  if (Math.max(Math.abs(e.clientX - start.x), Math.abs(e.clientY - start.y)) < toolbarDragThreshold) return;

  // On Windows a quick activation click can end before Tauri enters its native move loop.
  clearToolbarDrag(e);
  void getCurrentWindow()
    .startDragging()
    .catch(() => {});
}

function onToolbarDblClick(e: MouseEvent) {
  if (isDesktop) {
    if (useWindowsToolbarDrag && toolbarDragTarget(e)) void toggleMaximize();
    return;
  }
  const target = e.target as HTMLElement;
  if (target.closest("button, [role='button'], a")) return;
  toggleMaximize();
}

const toolbarEl = ref<HTMLElement>();
const newConnectionIconEl = shallowRef<HTMLElement>();
const toolbarCollapsed = ref(false);
const showPrimaryLabels = computed(() => toolbarItems.value.showPrimaryLabels && !compactWebToolbar.value && !toolbarCollapsed.value);
let primaryToolbarExpandedRequiredWidth: number | null = null;
const pluginCenterGroup = shallowRef<HTMLElement | null>(null);
const showPluginCenterShortcuts = computed(() => settingsStore.editorSettings.pluginShortcuts.enabled && settingsStore.editorSettings.pluginShortcuts.position === "plugin-center");
const shouldReserveTrafficLightInset = computed(() => shouldReserveMacTrafficLightInset(isMac, isFullscreen.value, isDesktop));

function checkToolbarWidth() {
  const el = toolbarEl.value;
  if (!el) return;
  const width = el.clientWidth;
  if (!isDesktop && width > 0) compactWebToolbar.value = width <= compactWebToolbarWidth;
  if (toolbarCollapsed.value && primaryToolbarExpandedRequiredWidth !== null && width >= primaryToolbarExpandedRequiredWidth + rightToolbarLabelsRestoreSlack) {
    toolbarCollapsed.value = false;
    primaryToolbarExpandedRequiredWidth = null;
  }
}

// ──────────── Right-side overflow detection ────────────

const rightWrapper = ref<HTMLElement>();
const rightOverflowCount = ref(0);
const rightToolbarLabelsKey = "dbx-right-toolbar-labels";
const rightToolbarLabelsRestoreSlack = 24;
const showRightToolbarLabels = ref(safeLocalStorageGet(rightToolbarLabelsKey) === "true");
// Keep the saved preference separate from the mode that fits the current window.
// A narrow window may temporarily hide labels without changing the preference.
const effectiveRightToolbarLabels = ref<"true" | "partial" | "false">("false");
let collapsedRightLabelCount = 0;
let toolbarLayoutRaf = 0;
let trafficLightSyncRaf = 0;
let settlingRightOverflow = false;
let pendingRightOverflowSettle = false;
const toolbarWidthMeasurements = new Map<string, number>();
const toolbarLabelMeasurements = new Map<boolean, { buttons: HTMLButtonElement[]; requiredWidths: number[] }>();
let lastTrafficLightPosition = "";
let pluginToolbarSignature = "";
const measuredTrafficLightInset = ref<number | null>(null);

type MacosTrafficLightLayout = {
  x: number;
  y: number;
  center_y: number;
  previous_center_y: number;
  reserved_inset: number;
};

/** Ordered list of right-side item keys that can overflow into "More".
 *  Items earlier in the list overflow first when space shrinks. */
const collapsibleRightItemDefs = computed(() => {
  interface ItemDef {
    key: string;
    label: string;
    icon: any;
    action: () => void;
    disabled: boolean;
  }
  const items: ItemDef[] = [];
  if (toolbarItems.value.immediateSync) {
    items.push({
      key: "immediateSync",
      label: t("toolbar.immediateSync"),
      icon: RefreshCw,
      action: () => emit("immediate-sync"),
      disabled: props.immediateSyncing,
    });
  }
  if (showToolbarUpdateEntry.value) {
    items.push({
      key: "checkUpdates",
      label: t("updates.check"),
      icon: CloudDownload,
      action: () => emit("check-updates"),
      disabled: false,
    });
  }
  if (toolbarItems.value.exportProgress !== false) {
    items.push({
      key: "exportProgress",
      label: t("exportProgress.tooltip"),
      icon: FileDown,
      action: () => {},
      disabled: false,
    });
  }
  if (toolbarItems.value.sqlLibrary) {
    items.push({
      key: "sqlLibrary",
      label: t("sqlLibrary.title"),
      icon: BookMarked,
      action: () => emit("toggle-sql-library"),
      disabled: false,
    });
  }
  if (toolbarItems.value.sqlFileTree) {
    items.push({
      key: "sqlFileTree",
      label: t("sqlFileTree.title"),
      icon: FolderTree,
      action: () => emit("toggle-sql-file-panel"),
      disabled: false,
    });
  }
  if (toolbarItems.value.history) {
    items.push({
      key: "history",
      label: t("history.title"),
      icon: History,
      action: () => emit("toggle-history"),
      disabled: false,
    });
  }
  if (toolbarItems.value.ai) {
    items.push({
      key: "ai",
      label: "AI",
      icon: Bot,
      action: () => emit("toggle-ai"),
      disabled: false,
    });
  }
  if (toolbarItems.value.theme) {
    items.push({
      key: "theme",
      label: t("toolbar.theme"),
      icon: themeTriggerIcon.value,
      action: cycleThemeMode,
      disabled: false,
    });
  }
  if (toolbarItems.value.github) {
    items.push({
      key: "github",
      label: "GitHub",
      icon: GithubIcon,
      action: () => emit("open-github"),
      disabled: false,
    });
  }
  if (showAlwaysOnTopButton.value) {
    items.push({
      key: "alwaysOnTop",
      label: alwaysOnTopLabel.value,
      icon: isAlwaysOnTop.value ? Pin : PinOff,
      action: toggleAlwaysOnTop,
      disabled: false,
    });
  }
  const order = orderedToolbarKeys.value.right;
  const unchanged = order.every((key, index) => key === TOOLBAR_ITEM_GROUPS.right[index]);
  return unchanged ? items : orderToolbarItems(items, order, (item) => item.key);
});

const overflowedRightKeys = computed(() => {
  const defs = collapsibleRightItemDefs.value;
  const overflowKeys = defs.slice(0, rightOverflowCount.value).map((d) => d.key);
  return new Set(overflowKeys);
});

/** Overflowed right items to show in the "More" dropdown. */
const overflowRightMenuItems = computed(() => {
  const defs = collapsibleRightItemDefs.value;
  return defs.slice(0, rightOverflowCount.value).map((d) => ({
    value: d.key,
    label: d.label,
    icon: d.icon,
    action: d.action,
    disabled: d.disabled,
  }));
});

function withToolbarMeasurement<T>(measure: (copy: HTMLElement) => T): T | undefined {
  const toolbar = toolbarEl.value;
  if (!toolbar?.parentElement || toolbar.clientWidth <= 0) return;
  // Cache intrinsic widths independently of the live window and animation.
  const copy = toolbar.cloneNode(true) as HTMLElement;
  copy.inert = true;
  copy.setAttribute("aria-hidden", "true");
  copy.dataset.toolbarMeasuring = "";
  Object.assign(copy.style, { position: "fixed", left: "-100000px", top: "0", width: "max-content", minWidth: "0", maxWidth: "none", visibility: "hidden", pointerEvents: "none" });
  toolbar.parentElement.appendChild(copy);
  try {
    return measure(copy);
  } finally {
    copy.remove();
  }
}

function measuredToolbarContentWidth(toolbar: HTMLElement): number {
  const wrapper = toolbar.querySelector<HTMLElement>("[data-toolbar-right-actions]");
  return Math.max(toolbar.scrollWidth, toolbar.clientWidth + (wrapper ? wrapper.scrollWidth - wrapper.clientWidth : 0));
}

function applyMeasuredRightOverflow(copy: HTMLElement, count: number) {
  collapsibleRightItemDefs.value.forEach(({ key }, index) => {
    const item = copy.querySelector<HTMLElement>(`[data-toolbar-item="${key}"]`);
    if (item) item.style.display = index < count ? "none" : "";
  });
  const menu = toolbarCollapsed.value ? collapsedItems.value : moreItems.value;
  const needsMore = count > 0 || menu.some((item) => !item.value.startsWith("right-"));
  const more = copy.querySelector<HTMLElement>(".app-toolbar-more");
  if (!needsMore) more?.remove();
  else if (!more) {
    const trigger = document.createElement("button");
    trigger.className = toolbarDropdownTriggerClass.value;
    const icon = document.createElement("span");
    if (showPrimaryLabels.value) trigger.textContent = t("common.more");
    icon.className = showPrimaryLabels.value ? "size-3 shrink-0" : toolbarMoreIconClass;
    trigger.appendChild(icon);
    copy.insertBefore(trigger, copy.querySelector("[data-toolbar-workspace-spacer]"));
  }
}

function toolbarMeasurementKey(overflow: number, collapsed: number) {
  return `${toolbarCollapsed.value}:${overflow}:${collapsed}`;
}

function rightToolbarContentWidth(overflow = rightOverflowCount.value): number {
  const key = toolbarMeasurementKey(overflow, collapsedRightLabelCount);
  const cached = toolbarWidthMeasurements.get(key);
  if (cached !== undefined) return cached;
  const width =
    withToolbarMeasurement((copy) => {
      applyMeasuredRightOverflow(copy, overflow);
      return measuredToolbarContentWidth(copy);
    }) ?? 0;
  if (width > 0) toolbarWidthMeasurements.set(key, width);
  return width;
}

function visibleToolbarLabelButtons(toolbar: HTMLElement): HTMLButtonElement[] {
  return Array.from(toolbar.querySelectorAll<HTMLButtonElement>("button[data-right-toolbar-label]")).filter((button) => {
    for (let element: HTMLElement | null = button; element && element !== toolbar; element = element.parentElement) {
      if (getComputedStyle(element).display === "none") return false;
    }
    return true;
  });
}

function handlePluginToolbarLayout() {
  const signature = Array.from(toolbarEl.value?.querySelectorAll<HTMLElement>("[data-plugin-shortcut-toolbar]") ?? [])
    .map(
      (element) =>
        `${element.style.width}:${Array.from(element.querySelectorAll<HTMLElement>("[data-shortcut-id]"))
          .map((entry) => entry.dataset.shortcutId)
          .join(",")}`,
    )
    .join("|");
  if (signature === pluginToolbarSignature) return;
  pluginToolbarSignature = signature;
  resetToolbarMeasurement();
}

async function settleRightToolbarLabels() {
  const toolbar = toolbarEl.value;
  if (!toolbar || toolbar.clientWidth <= 0) return;

  let metrics = toolbarLabelMeasurements.get(toolbarCollapsed.value);
  if (!metrics) {
    const measured = withToolbarMeasurement((copy) => {
      applyMeasuredRightOverflow(copy, 0);
      const copies = visibleToolbarLabelButtons(copy);
      copies.forEach((button) => {
        button.dataset.rightToolbarLabelVisible = "true";
      });
      const widths = copies.map((button) => getComputedStyle(button, "::after").width);
      const requiredWidths: number[] = [];
      for (let collapsed = 0; collapsed <= copies.length; collapsed++) {
        copies.forEach((button, index) => {
          button.dataset.rightToolbarLabelVisible = String(index >= collapsed);
        });
        const width = measuredToolbarContentWidth(copy);
        requiredWidths.push(width);
        toolbarWidthMeasurements.set(toolbarMeasurementKey(0, collapsed), width);
      }
      return { widths, requiredWidths };
    });
    if (!measured) return;
    const visibleButtons = new Set(visibleToolbarLabelButtons(toolbar));
    const buttons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>("button[data-right-toolbar-label]")).filter((button) => {
      const item = button.closest<HTMLElement>("[data-toolbar-item]");
      return (item && collapsibleRightItemDefs.value.some(({ key }) => item.dataset.toolbarItem === key)) || visibleButtons.has(button);
    });
    buttons.forEach((button, index) => {
      if (measured.widths[index]) button.style.setProperty("--toolbar-label-width", measured.widths[index]);
    });
    metrics = { buttons, requiredWidths: measured.requiredWidths };
    toolbarLabelMeasurements.set(toolbarCollapsed.value, metrics);
  }
  const { buttons, requiredWidths } = metrics;
  let collapsed = showRightToolbarLabels.value ? 0 : buttons.length;
  for (; collapsed < buttons.length; collapsed++) {
    const slack = collapsed < collapsedRightLabelCount ? rightToolbarLabelsRestoreSlack : 0;
    if (requiredWidths[collapsed] + slack <= toolbar.clientWidth + 1) break;
  }
  collapsedRightLabelCount = collapsed;
  buttons.forEach((button, index) => {
    const visible = String(showRightToolbarLabels.value && index >= collapsed);
    if (button.dataset.rightToolbarLabelVisible !== visible) button.dataset.rightToolbarLabelVisible = visible;
  });
  effectiveRightToolbarLabels.value = !showRightToolbarLabels.value || collapsed >= buttons.length ? "false" : collapsed === 0 ? "true" : "partial";
}

async function settleRightOverflowOnce() {
  const toolbar = toolbarEl.value;
  if (!toolbar) return;
  const defsLength = collapsibleRightItemDefs.value.length;
  let count = Math.min(rightOverflowCount.value, defsLength);
  while (count < defsLength && rightToolbarContentWidth(count) > toolbar.clientWidth + 1) count++;
  while (count > 0 && rightToolbarContentWidth(count - 1) + rightToolbarLabelsRestoreSlack <= toolbar.clientWidth) count--;
  if (count !== rightOverflowCount.value) {
    rightOverflowCount.value = count;
    await nextTick();
  }
}

async function settleRightOverflow() {
  if (settlingRightOverflow) {
    pendingRightOverflowSettle = true;
    return;
  }

  settlingRightOverflow = true;
  try {
    do {
      pendingRightOverflowSettle = false;
      await nextTick();
      await settleRightToolbarLabels();
      await nextTick();
      await settleRightOverflowOnce();
      const toolbar = toolbarEl.value;
      if (!toolbarCollapsed.value && toolbar && rightToolbarContentWidth() > toolbar.clientWidth + 1) {
        primaryToolbarExpandedRequiredWidth = rightToolbarContentWidth();
        toolbarCollapsed.value = true;
        pendingRightOverflowSettle = true;
      }
    } while (pendingRightOverflowSettle);
  } finally {
    settlingRightOverflow = false;
  }
}

function scheduleToolbarLayout() {
  if (toolbarLayoutRaf) return;
  toolbarLayoutRaf = requestAnimationFrame(() => {
    toolbarLayoutRaf = 0;
    checkToolbarWidth();
    void settleRightOverflow();
  });
}

function scheduleTrafficLightSync() {
  if (!shouldReserveTrafficLightInset.value) return;
  if (trafficLightSyncRaf) cancelAnimationFrame(trafficLightSyncRaf);
  trafficLightSyncRaf = requestAnimationFrame(() => {
    trafficLightSyncRaf = 0;
    void syncTrafficLightsToToolbar();
  });
}

async function syncTrafficLightsToToolbar() {
  if (!shouldReserveTrafficLightInset.value) return;
  const toolbarRect = toolbarEl.value?.getBoundingClientRect();
  const targetEl = newConnectionIconEl.value;
  const targetRect = targetEl?.getBoundingClientRect();
  if (!toolbarRect || !targetRect) return;
  const targetCenterY = targetRect.top - toolbarRect.top + targetRect.height / 2;
  const positionKey = `${targetCenterY}:${settingsStore.editorSettings.uiScale}`;
  if (lastTrafficLightPosition === positionKey) return;
  lastTrafficLightPosition = positionKey;
  try {
    const layout = await invoke<MacosTrafficLightLayout>("set_macos_traffic_light_position", {
      x: MAC_TRAFFIC_LIGHT_X,
      y: targetCenterY,
      scale: settingsStore.editorSettings.uiScale,
    });
    measuredTrafficLightInset.value = Math.ceil(layout.reserved_inset / settingsStore.editorSettings.uiScale);
  } catch (error) {
    lastTrafficLightPosition = "";
    console.warn("[DBX] Failed to sync macOS traffic light position", { targetCenterY, error });
  }
}

function handleWindowResize() {
  scheduleToolbarLayout();
}

function resetRightToolbarMeasurement() {
  toolbarWidthMeasurements.clear();
  toolbarLabelMeasurements.clear();
  collapsedRightLabelCount = 0;
  scheduleToolbarLayout();
}
function resetToolbarMeasurement() {
  toolbarCollapsed.value = false;
  primaryToolbarExpandedRequiredWidth = null;
  resetRightToolbarMeasurement();
  scheduleTrafficLightSync();
}
watch(measuredTrafficLightInset, resetRightToolbarMeasurement);
watch(collapsibleRightItemDefs, resetToolbarMeasurement, { flush: "post" });
watch(toolbarItems, resetToolbarMeasurement, { deep: true, flush: "post" });
watch(compactWebToolbar, resetToolbarMeasurement, { flush: "post" });
watch(() => [workspaceWindowMenuVisible.value, workspaceWindowCaption.value, props.hasUpdateAvailable, props.showLogout, props.canNewQuery, props.hasClosedTabs, props.agentDriverUpdateCount], resetToolbarMeasurement, { flush: "post" });
watch(
  showRightToolbarLabels,
  (show) => {
    safeLocalStorageSet(rightToolbarLabelsKey, String(show));
    collapsedRightLabelCount = 0;
    scheduleToolbarLayout();
  },
  { flush: "post" },
);
watch(() => settingsStore.editorSettings.webLogoPosition, resetToolbarMeasurement, { flush: "post" });
watch(() => props.showSidebarExpand, resetToolbarMeasurement, { flush: "post" });
watch(() => settingsStore.editorSettings.uiFontFamily, resetToolbarMeasurement, { flush: "post" });
watch(
  () => settingsStore.editorSettings.uiScale,
  () => {
    measuredTrafficLightInset.value = null;
    resetToolbarMeasurement();
    window.setTimeout(scheduleTrafficLightSync, 120);
  },
);
watch(shouldReserveTrafficLightInset, () => {
  lastTrafficLightPosition = "";
  resetToolbarMeasurement();
});

// ──────────── Resize observer ────────────

let resizeObserver: ResizeObserver | null = null;
let toolbarContentObserver: MutationObserver | null = null;

onMounted(() => {
  resizeObserver = new ResizeObserver(scheduleToolbarLayout);
  if (toolbarEl.value) resizeObserver.observe(toolbarEl.value);
  if (rightWrapper.value) {
    toolbarContentObserver = new MutationObserver(resetToolbarMeasurement);
    toolbarContentObserver.observe(rightWrapper.value, { childList: true, subtree: true });
  }
  document.fonts?.addEventListener("loadingdone", resetToolbarMeasurement);
  window.addEventListener("resize", handleWindowResize);
  scheduleToolbarLayout();
  scheduleTrafficLightSync();
});

onBeforeUnmount(() => {
  if (toolbarLayoutRaf) cancelAnimationFrame(toolbarLayoutRaf);
  if (trafficLightSyncRaf) cancelAnimationFrame(trafficLightSyncRaf);
  window.clearTimeout(sqlLibrarySaveFeedbackTimer);
  resizeObserver?.disconnect();
  toolbarContentObserver?.disconnect();
  document.fonts?.removeEventListener("loadingdone", resetToolbarMeasurement);
  window.removeEventListener("resize", handleWindowResize);
});

// ──────────── Left-side "More" items ────────────

type ToolbarMenuItem = LightDropdownItem & { action: () => void };

const toolbarMenuItemKeys: Record<string, string> = {
  "recent-closed-tabs": "recentClosedTabs",
  "open-sql-editor-file": "openSql",
  transfer: "dataTransfer",
  "driver-store": "driverManager",
  "plugin-center": "pluginCenter",
  "sql-file": "sqlFile",
  "schema-diff": "schemaDiff",
  "data-compare": "dataCompare",
  "database-backups": "databaseBackups",
  "mcp-settings": "mcpSettings",
  "new-connection": "newConnection",
  "new-query": "newQuery",
  settings: "settings",
  logout: "logout",
};
function toolbarMenuItemKey(item: ToolbarMenuItem): string {
  return toolbarMenuItemKeys[item.value] ?? item.value;
}

function buildToolbarMenuItems(includeVisiblePrimaryItems: boolean): ToolbarMenuItem[] {
  const items: ToolbarMenuItem[] = [];
  items.push({ value: "bookmarks", label: t("editor.bookmarks.workspaceTitle"), icon: BookMarked, action: () => emit("open-bookmarks"), disabled: false });

  if (props.hasClosedTabs && toolbarItems.value.recentClosedTabs) {
    items.push({
      value: "recent-closed-tabs",
      label: t("tabs.recentClosedTitle"),
      icon: History,
      action: () => {
        showRecentClosedTabs.value = true;
      },
    });
  }

  if (toolbarItems.value.openSql !== false) {
    items.push({
      value: "open-sql-editor-file",
      label: t("toolbar.openSql"),
      icon: FolderOpen,
      action: () => emit("open-sql-editor-file"),
      disabled: false,
    });
  }
  if (includeVisiblePrimaryItems || !toolbarItems.value.dataTransfer) {
    items.push({
      value: "transfer",
      label: t("transfer.dataTransfer"),
      icon: ArrowLeftRight,
      action: () => emit("open-transfer"),
      disabled: !props.hasConnections,
    });
  }
  if (includeVisiblePrimaryItems || !toolbarItems.value.driverManager) {
    items.push({
      value: "driver-store",
      label: props.agentDriverUpdateCount > 0 ? `${t("toolbar.driverManager")} (${props.agentDriverUpdateCount})` : t("toolbar.driverManager"),
      icon: Package,
      action: () => emit("open-driver-store"),
      disabled: false,
    });
  }
  if (includeVisiblePrimaryItems || !toolbarItems.value.pluginCenter) {
    items.push({ value: "plugin-center", label: t("toolbar.pluginCenter"), icon: PlugZap, action: () => emit("open-plugin-center"), disabled: false });
  }
  if (toolbarItems.value.sqlFile) {
    items.push({
      value: "sql-file",
      label: t("sqlFile.title"),
      icon: FileCode,
      action: () => emit("open-sql-file"),
      disabled: !props.hasSqlFileConnections,
    });
  }
  if (toolbarItems.value.schemaDiff) {
    items.push({
      value: "schema-diff",
      label: t("diff.title"),
      icon: GitCompareArrows,
      action: () => emit("open-schema-diff"),
      disabled: !props.hasConnections,
    });
  }
  if (toolbarItems.value.dataCompare) {
    items.push({
      value: "data-compare",
      label: t("dataCompare.title"),
      icon: TableProperties,
      action: () => emit("open-data-compare"),
      disabled: !props.hasConnections,
    });
  }
  if (toolbarItems.value.databaseBackups !== false) {
    items.push({
      value: "database-backups",
      label: t("databaseBackup.title"),
      icon: CalendarClock,
      action: () => emit("open-backups"),
      disabled: false,
    });
  }
  if (toolbarItems.value.mcpSettings !== false) {
    items.push({
      value: "mcp-settings",
      label: t("settings.openMcpSettings"),
      icon: Waypoints,
      action: () => emit("open-mcp-settings"),
      disabled: false,
    });
  }

  if (toolbarItems.value.newConnection === false) items.push({ value: "new-connection", label: t("toolbar.newConnection"), icon: DatabaseZap, action: () => emit("new-connection"), disabled: false });
  if (toolbarItems.value.newQuery === false && props.canNewQuery) items.push({ value: "new-query", label: t("toolbar.newQuery"), icon: FilePlus2, action: () => emit("new-query"), disabled: false });
  if (toolbarItems.value.settings === false) items.push({ value: "settings", label: t("settings.title"), icon: Settings, action: () => emit("open-settings"), disabled: false });
  if (toolbarItems.value.logout === false && props.showLogout) items.push({ value: "logout", label: t("auth.logout"), icon: LogOut, action: () => emit("logout"), disabled: false });

  for (const item of overflowRightMenuItems.value) {
    items.push({
      value: `right-${item.value}`,
      label: item.label,
      icon: item.icon,
      action: item.action,
      disabled: item.disabled,
    });
  }

  const orderedMenu = orderToolbarItems(items, orderedToolbarKeys.value.menu, toolbarMenuItemKey);
  const orderedPrimary = orderToolbarItems(orderedMenu, orderedToolbarKeys.value.primary, toolbarMenuItemKey);
  return orderToolbarItems(orderedPrimary, orderedToolbarKeys.value.controls, toolbarMenuItemKey);
}

const visibleMenuActions = computed(() => buildToolbarMenuItems(false));
const pinnedMenuActions = computed(() => {
  const actions = new Map<string, ToolbarMenuItem>();
  for (const item of visibleMenuActions.value) {
    const key = toolbarMenuItemKey(item);
    if (isToolbarMenuItem(key) && toolbarItems.value.pinnedMenuItems.includes(key)) actions.set(key, item);
  }
  return actions;
});
const primaryToolbarEntries = computed(() => orderedToolbarKeys.value.primary.map((key) => ({ key, menuAction: pinnedMenuActions.value.get(key) })));
const moreItems = computed(() => visibleMenuActions.value.filter((item) => !pinnedMenuActions.value.has(toolbarMenuItemKey(item))));

const showMoreDropdown = computed(() => moreItems.value.length > 0);

const collapsedItems = computed(() => buildToolbarMenuItems(true));

function runMoreItem(value: string) {
  const item = moreItems.value.find((i) => i.value === value);
  item?.action();
}

function runCollapsedItem(value: string) {
  const item = collapsedItems.value.find((i) => i.value === value);
  item?.action();
}

// Per-item overflow visibility helper
function isRightItemVisible(key: string) {
  return !overflowedRightKeys.value.has(key);
}

const toolbarPrimaryButtonSize = computed(() => (showPrimaryLabels.value ? "sm" : "icon"));
const toolbarPrimaryButtonClass = computed(() => (showPrimaryLabels.value ? "h-8 px-2 text-xs gap-1 leading-none" : "toolbar-action-button relative size-8 shrink-0 p-0"));
const toolbarTextLabelClass = "inline-flex translate-y-px items-center leading-none";
const toolbarMoreIconClass = "size-4 shrink-0";
const toolbarDropdownTriggerClass = computed(() =>
  showPrimaryLabels.value
    ? "app-toolbar-more inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] px-2 text-xs font-medium leading-none hover:bg-muted hover:text-foreground dark:hover:bg-muted/50 transition-colors [&>span:first-child]:translate-y-px [&>svg]:shrink-0"
    : "app-toolbar-more toolbar-action-button inline-flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring transition-colors",
);
const toolbarStyle = computed(() => {
  if (!shouldReserveTrafficLightInset.value) return undefined;
  return {
    paddingLeft: `${measuredTrafficLightInset.value ?? parseInt(macTrafficLightInsetPaddingForScale(settingsStore.editorSettings.uiScale), 10)}px`,
  };
});

function setNewConnectionIconEl(el: unknown): void {
  newConnectionIconEl.value = (el as HTMLElement | null) ?? undefined;
}
function setPluginCenterGroup(el: unknown): void {
  pluginCenterGroup.value = el as HTMLElement | null;
}
function setSqlLibraryIconPathRef(el: unknown): void {
  sqlLibraryIconPathRef.value = el as SVGPathElement | null;
}
function setSqlLibraryMorphToCheckRef(el: unknown): void {
  sqlLibraryMorphToCheckRef.value = el as SvgAnimateElement | null;
}
function setSqlLibraryMorphToBookmarkRef(el: unknown): void {
  sqlLibraryMorphToBookmarkRef.value = el as SvgAnimateElement | null;
}
</script>

<template>
  <div
    ref="toolbarEl"
    class="app-toolbar h-10 flex items-center gap-1 px-2 border-b bg-muted/30 shrink-0 overflow-hidden"
    :style="toolbarStyle"
    :data-right-toolbar-labels="effectiveRightToolbarLabels"
    :data-tauri-drag-region="nativeToolbarDragRegion"
    @pointerdown="onToolbarPointerDown"
    @pointermove="onToolbarPointerMove"
    @pointerup="clearToolbarDrag"
    @pointercancel="clearToolbarDrag"
    @lostpointercapture="clearToolbarDrag"
    @dblclick="onToolbarDblClick"
  >
    <a
      v-if="!isDesktop && webLogoPosition === 'left'"
      href="https://dbxio.com"
      target="_blank"
      rel="noopener noreferrer"
      class="flex items-center gap-1.5 h-8 px-2 rounded-md hover:bg-muted/60 transition-colors shrink-0 select-none mr-0.5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      title="DBX"
      data-testid="web-brand-logo"
    >
      <AppLogo class="h-5 w-5 rounded shrink-0 pointer-events-none" />
      <span class="font-bold text-xs tracking-tight text-foreground/90 translate-y-px max-[760px]:sr-only">DBX</span>
    </a>
    <Tooltip v-if="showSidebarExpand">
      <TooltipTrigger as-child>
        <Button variant="ghost" size="icon" class="toolbar-action-button h-8 w-8 shrink-0" :aria-label="t('sidebar.expand')" @click="emit('expand-sidebar')">
          <ChevronsRight class="h-4 w-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{{ sidebarExpandTooltip }}</TooltipContent>
    </Tooltip>
    <template v-for="{ key: toolbarKey, menuAction } in primaryToolbarEntries" :key="toolbarKey">
      <Button
        data-toolbar-item="newConnection"
        v-if="toolbarKey === 'newConnection' && toolbarItems.newConnection !== false"
        type="button"
        variant="ghost"
        :size="toolbarPrimaryButtonSize"
        :class="toolbarPrimaryButtonClass"
        :aria-label="t('toolbar.newConnection')"
        :title="t('toolbar.newConnection')"
        @click="emit('new-connection')"
      >
        <span :ref="setNewConnectionIconEl" class="inline-flex items-center" aria-hidden="true">
          <DatabaseZap class="h-3.5 w-3.5" />
        </span>
        <span v-if="showPrimaryLabels" :class="toolbarTextLabelClass">{{ t("toolbar.newConnection") }}</span>
      </Button>
      <Tooltip v-if="toolbarKey === 'newQuery' && toolbarItems.newQuery !== false && canNewQuery">
        <TooltipTrigger as-child>
          <Button data-toolbar-item="newQuery" type="button" variant="ghost" :size="toolbarPrimaryButtonSize" :class="toolbarPrimaryButtonClass" :aria-label="t('toolbar.newQuery')" @click="emit('new-query')">
            <FilePlus2 class="h-3.5 w-3.5" aria-hidden="true" />
            <span v-if="showPrimaryLabels" :class="toolbarTextLabelClass">{{ t("toolbar.newQuery") }}</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent>{{ newQueryTooltip }}</TooltipContent>
      </Tooltip>
      <Button
        data-toolbar-item="dataTransfer"
        v-if="toolbarKey === 'dataTransfer' && !toolbarCollapsed && toolbarItems.dataTransfer"
        type="button"
        variant="ghost"
        :size="toolbarPrimaryButtonSize"
        :class="toolbarPrimaryButtonClass"
        :aria-label="t('transfer.dataTransfer')"
        :title="t('transfer.dataTransfer')"
        @click="emit('open-transfer')"
        :disabled="!hasConnections"
      >
        <ArrowLeftRight class="h-3.5 w-3.5" aria-hidden="true" />
        <span v-if="showPrimaryLabels" :class="toolbarTextLabelClass">{{ t("transfer.dataTransfer") }}</span>
      </Button>
      <Button
        data-toolbar-item="driverManager"
        v-if="toolbarKey === 'driverManager' && !toolbarCollapsed && toolbarItems.driverManager"
        type="button"
        variant="ghost"
        :size="toolbarPrimaryButtonSize"
        :class="[toolbarPrimaryButtonClass, { 'bg-accent': showDriverStore }]"
        :aria-label="t('toolbar.driverManager')"
        :title="t('toolbar.driverManager')"
        @click="emit('open-driver-store')"
      >
        <Package class="h-3.5 w-3.5" aria-hidden="true" />
        <span v-if="showPrimaryLabels" :class="toolbarTextLabelClass">{{ t("toolbar.driverManager") }}</span>
        <!-- 小圆点仅提示"有可更新驱动"，具体数量交给对话框内标签页红点展示，避免工具栏长期挂红数字。 -->
        <span v-if="agentDriverUpdateCount > 0" class="inline-block h-2 w-2 rounded-full bg-red-500" :class="showPrimaryLabels ? 'ml-0.5' : 'absolute right-1 top-1'" :aria-label="t('toolbar.updatableDriverCount')" :title="t('toolbar.updatableDriverCount')" />
      </Button>
      <div data-toolbar-item="pluginCenter" v-if="toolbarKey === 'pluginCenter' && !toolbarCollapsed && (toolbarItems.pluginCenter || showPluginCenterShortcuts)" :ref="setPluginCenterGroup" class="flex shrink-0 items-center rounded-md" :class="{ 'bg-accent': showPluginCenter }">
        <Button
          v-if="toolbarItems.pluginCenter"
          type="button"
          variant="ghost"
          :size="toolbarPrimaryButtonSize"
          :class="[toolbarPrimaryButtonClass, { 'rounded-r-none': showPluginCenterShortcuts }]"
          :aria-label="t('toolbar.pluginCenter')"
          :title="t('toolbar.pluginCenter')"
          @click="emit('open-plugin-center')"
        >
          <PlugZap class="h-3.5 w-3.5" aria-hidden="true" />
          <span v-if="showPrimaryLabels" :class="toolbarTextLabelClass">{{ t("toolbar.pluginCenter") }}</span>
        </Button>
        <PluginShortcutToolbar v-if="showPluginCenterShortcuts" dropdown-only :menu-anchor="pluginCenterGroup" @layout-change="handlePluginToolbarLayout" />
      </div>
      <Button v-if="menuAction && !toolbarCollapsed" :data-toolbar-item="toolbarKey" variant="ghost" size="icon" class="toolbar-action-button h-8 w-8 shrink-0" :disabled="menuAction.disabled" :title="menuAction.label" :aria-label="menuAction.label" @click="menuAction.action">
        <component :is="menuAction.icon" class="size-3.5" />
      </Button>
    </template>
    <PluginShortcutToolbar v-if="toolbarCollapsed && showPluginCenterShortcuts" dropdown-only @layout-change="handlePluginToolbarLayout" />
    <LightDropdown
      v-if="toolbarCollapsed ? collapsedItems.length > 0 : showMoreDropdown"
      model-value=""
      :items="toolbarCollapsed ? collapsedItems : moreItems"
      :aria-label="t('common.more')"
      :trigger-title="t('common.more')"
      :trigger-label="t('common.more')"
      :trigger-icon="showPrimaryLabels ? undefined : Ellipsis"
      :trigger-icon-class="toolbarMoreIconClass"
      :trigger-class="toolbarDropdownTriggerClass"
      :show-trigger-label="showPrimaryLabels"
      :show-chevron="showPrimaryLabels"
      check-position="none"
      align="start"
      @update:model-value="toolbarCollapsed ? runCollapsedItem($event) : runMoreItem($event)"
    />

    <div class="flex flex-1 items-center justify-center px-1" :class="workspaceWindowMenuVisible ? 'min-w-max' : 'min-w-0'" data-toolbar-workspace-spacer :data-tauri-drag-region="nativeToolbarDragRegion">
      <span v-if="workspaceWindowMenuVisible" class="shrink-0 whitespace-nowrap" data-workspace-window-identity data-workspace-window-menu @click="emit('refresh-workspace-windows')">
        <LightDropdown
          :model-value="workspaceWindowLabel ?? ''"
          :items="workspaceWindowItems"
          :aria-label="workspaceWindowCaption"
          :trigger-title="workspaceWindowCaption"
          :trigger-label="workspaceWindowCaption"
          trigger-class="flex h-7 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-md px-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          content-class="max-w-[min(18rem,calc(100vw-16px))]"
          :trigger-icon="PanelsTopLeft"
          :show-trigger-label="true"
          :show-chevron="true"
          check-position="none"
          :match-trigger-width="false"
          @update:model-value="handleWorkspaceWindowSelection"
          @item-action="openWorkspaceWindowRename"
        >
          <template #trigger-label>
            <span class="max-w-36 truncate">{{ workspaceWindowCaption }}</span>
          </template>
        </LightDropdown>
      </span>
    </div>

    <Dialog :open="!!workspaceWindowRenameTarget" @update:open="!$event && (workspaceWindowRenameTarget = undefined)">
      <DialogContent>
        <DialogHeader class="pr-8">
          <DialogTitle class="wrap-anywhere">{{ t("contextMenu.renameWorkspaceWindow", { name: workspaceWindowRenameTarget ? workspaceWindowName(workspaceWindowRenameTarget) : "" }) }}</DialogTitle>
        </DialogHeader>
        <form class="grid gap-4" @submit.prevent="saveWorkspaceWindowRename">
          <input
            v-model="workspaceWindowRenameDraft"
            :aria-label="t('contextMenu.workspaceWindowName')"
            :placeholder="workspaceWindowRenameTarget ? defaultWorkspaceWindowName(workspaceWindowRenameTarget) : undefined"
            maxlength="48"
            class="h-8 w-full rounded-md border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring"
            @focus="($event.target as HTMLInputElement).select()"
          />
          <DialogFooter>
            <Button type="button" variant="outline" @click="workspaceWindowRenameTarget = undefined">{{ t("common.cancel") }}</Button>
            <Button type="submit">{{ t("common.save") }}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>

    <!-- Right-side items wrapped in overflow-aware container -->
    <div ref="rightWrapper" data-toolbar-right-actions class="flex min-w-0 items-center gap-0.5 overflow-hidden">
      <PluginShortcutToolbar v-if="settingsStore.editorSettings.pluginShortcuts.enabled && settingsStore.editorSettings.pluginShortcuts.position === 'toolbar'" @layout-change="handlePluginToolbarLayout" /><template v-for="toolbarKey in orderedToolbarKeys.right" :key="toolbarKey"
        ><template v-if="toolbarKey === 'checkUpdates' && showToolbarUpdateEntry">
          <Tooltip>
            <TooltipTrigger as-child>
              <Button
                data-toolbar-item="checkUpdates"
                v-show="isRightItemVisible('checkUpdates')"
                data-toolbar-update-trigger
                :data-toolbar-update-action="hasUpdateAvailable ? '' : undefined"
                :variant="hasUpdateAvailable ? 'default' : 'ghost'"
                :size="hasUpdateAvailable ? 'sm' : 'icon'"
                class="toolbar-action-button shrink-0"
                :class="hasUpdateAvailable ? 'h-7 gap-1.5 px-2 text-xs' : 'relative h-8 w-8'"
                :data-right-toolbar-label="hasUpdateAvailable ? undefined : t('updates.check')"
                :aria-label="hasUpdateAvailable ? t('updates.updateAction') : t('updates.check')"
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
        </template>
        <Tooltip v-if="toolbarKey === 'immediateSync' && toolbarItems.immediateSync">
          <TooltipTrigger as-child>
            <Button
              data-toolbar-item="immediateSync"
              v-show="isRightItemVisible('immediateSync')"
              variant="ghost"
              size="icon"
              class="toolbar-action-button h-8 w-8 shrink-0"
              :aria-label="t('toolbar.immediateSync')"
              :data-right-toolbar-label="t('toolbar.immediateSync')"
              :aria-busy="immediateSyncing"
              :disabled="immediateSyncing"
              @click="emit('immediate-sync')"
            >
              <RefreshCw class="toolbar-action-icon h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ t("toolbar.immediateSync") }}</TooltipContent>
        </Tooltip>
        <Tooltip v-if="toolbarKey === 'alwaysOnTop' && showAlwaysOnTopButton">
          <TooltipTrigger as-child>
            <Button
              data-toolbar-item="alwaysOnTop"
              v-show="isRightItemVisible('alwaysOnTop')"
              variant="ghost"
              size="icon"
              class="toolbar-action-button relative h-8 w-8 shrink-0"
              :class="{ 'toolbar-action-button--active bg-accent': isAlwaysOnTop }"
              :aria-pressed="isAlwaysOnTop"
              :aria-label="alwaysOnTopLabel"
              :data-right-toolbar-label="alwaysOnTopLabel"
              @click="toggleAlwaysOnTop"
            >
              <Pin v-if="isAlwaysOnTop" class="toolbar-action-icon h-4 w-4 fill-current" />
              <PinOff v-else class="toolbar-action-icon h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ alwaysOnTopLabel }}</TooltipContent>
        </Tooltip>
        <div data-toolbar-item="exportProgress" v-if="toolbarKey === 'exportProgress' && toolbarItems.exportProgress !== false" v-show="isRightItemVisible('exportProgress')" class="contents">
          <ExportProgressPopover />
        </div>
        <Tooltip v-if="toolbarKey === 'sqlLibrary' && toolbarItems.sqlLibrary">
          <TooltipTrigger as-child>
            <Button
              data-toolbar-item="sqlLibrary"
              v-show="isRightItemVisible('sqlLibrary')"
              data-sql-library-trigger
              :data-right-toolbar-label="t('sqlLibrary.title')"
              :aria-label="t('sqlLibrary.title')"
              variant="ghost"
              size="icon"
              class="toolbar-action-button relative h-8 w-8 shrink-0"
              :class="{ 'toolbar-action-button--active bg-accent': showSqlLibrary, 'sql-library-save-feedback': sqlLibrarySaveFeedbackActive }"
              @click="emit('toggle-sql-library')"
            >
              <svg
                aria-hidden="true"
                xmlns="http://www.w3.org/2000/svg"
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                class="sql-library-icon toolbar-action-icon h-4 w-4"
                :class="{ 'toolbar-action-icon--active': showSqlLibrary, 'sql-library-save-feedback-icon text-primary': sqlLibrarySaveFeedbackActive }"
              >
                <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" />
                <path :ref="setSqlLibraryIconPathRef" :d="SQL_LIBRARY_BOOKMARK_PATH">
                  <animate :ref="setSqlLibraryMorphToCheckRef" attributeName="d" :values="`${SQL_LIBRARY_BOOKMARK_PATH};${SQL_LIBRARY_CHECK_PATH}`" dur="180ms" begin="indefinite" fill="freeze" calcMode="spline" keyTimes="0;1" keySplines="0.22 1 0.36 1" />
                  <animate :ref="setSqlLibraryMorphToBookmarkRef" attributeName="d" :values="`${SQL_LIBRARY_CHECK_PATH};${SQL_LIBRARY_BOOKMARK_PATH}`" dur="180ms" begin="indefinite" fill="freeze" calcMode="spline" keyTimes="0;1" keySplines="0.22 1 0.36 1" />
                </path>
              </svg>
              <span v-if="showSqlLibrary" class="toolbar-panel-status" aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ t("sqlLibrary.title") }}</TooltipContent>
        </Tooltip>
        <Tooltip v-if="toolbarKey === 'sqlFileTree' && toolbarItems.sqlFileTree">
          <TooltipTrigger as-child>
            <Button
              data-toolbar-item="sqlFileTree"
              v-show="isRightItemVisible('sqlFileTree')"
              variant="ghost"
              size="icon"
              class="toolbar-action-button relative h-8 w-8 shrink-0"
              :class="{ 'toolbar-action-button--active bg-accent': showSqlFilePanel }"
              :data-right-toolbar-label="t('sqlFileTree.title')"
              :aria-label="t('sqlFileTree.title')"
              @click="emit('toggle-sql-file-panel')"
            >
              <FolderTree class="toolbar-action-icon h-4 w-4" :class="{ 'toolbar-action-icon--active': showSqlFilePanel }" />
              <span v-if="showSqlFilePanel" class="toolbar-panel-status" aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ t("sqlFileTree.title") }}</TooltipContent>
        </Tooltip>
        <Tooltip v-if="toolbarKey === 'history' && toolbarItems.history">
          <TooltipTrigger as-child>
            <Button
              data-toolbar-item="history"
              v-show="isRightItemVisible('history')"
              variant="ghost"
              size="icon"
              class="toolbar-action-button relative h-8 w-8 shrink-0"
              :class="{ 'toolbar-action-button--active bg-accent': showHistory }"
              :data-right-toolbar-label="t('history.title')"
              :aria-label="t('history.title')"
              @click="emit('toggle-history')"
            >
              <History class="toolbar-action-icon h-4 w-4" :class="{ 'toolbar-action-icon--active': showHistory }" />
              <span v-if="showHistory" class="toolbar-panel-status" aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ t("history.title") }}</TooltipContent>
        </Tooltip>
        <Tooltip v-if="toolbarKey === 'ai' && toolbarItems.ai">
          <TooltipTrigger as-child>
            <Button
              data-toolbar-item="ai"
              v-show="isRightItemVisible('ai')"
              variant="ghost"
              size="icon"
              class="toolbar-action-button relative h-8 w-8 shrink-0"
              :class="{ 'toolbar-action-button--active bg-accent': showAiPanel }"
              data-right-toolbar-label="AI"
              :aria-label="aiTooltip"
              @click="emit('toggle-ai')"
            >
              <Bot class="toolbar-action-icon h-4 w-4" :class="{ 'toolbar-action-icon--active': showAiPanel }" />
              <span
                v-if="awaitingAiRunCount > 0"
                class="absolute right-0.5 top-0.5 flex h-3 min-w-3 items-center justify-center rounded-full bg-amber-500 px-0.5 text-[8px] font-semibold leading-none text-white"
                :aria-label="t('ai.toolbarAwaitingConfirmation', { count: awaitingAiRunCount })"
                :title="t('ai.toolbarAwaitingConfirmation', { count: awaitingAiRunCount })"
              >
                {{ awaitingAiRunCount > 9 ? "9+" : awaitingAiRunCount }}
              </span>
              <span v-else-if="activeAiRunCount > 0" class="absolute right-0.5 top-0.5 flex h-3 min-w-3 items-center justify-center rounded-full bg-primary px-0.5 text-[8px] font-semibold leading-none text-primary-foreground">
                {{ activeAiRunCount > 9 ? "9+" : activeAiRunCount }}
              </span>
              <span v-if="showAiPanel" class="toolbar-panel-status" aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ aiTooltip }}</TooltipContent>
        </Tooltip>
        <Tooltip v-if="toolbarKey === 'theme' && toolbarItems.theme">
          <TooltipTrigger as-child>
            <Button data-toolbar-item="theme" v-show="isRightItemVisible('theme')" variant="ghost" size="icon" class="toolbar-action-button h-8 w-8 shrink-0" :aria-label="t('toolbar.theme')" :data-right-toolbar-label="t('toolbar.theme')" @click="cycleThemeMode">
              <component :is="themeTriggerIcon" :key="themeMode" class="toolbar-action-icon toolbar-theme-icon h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ t("toolbar.theme") }}</TooltipContent>
        </Tooltip>
        <Tooltip v-if="toolbarKey === 'github' && toolbarItems.github">
          <TooltipTrigger as-child>
            <Button data-toolbar-item="github" v-show="isRightItemVisible('github')" variant="ghost" size="icon" class="toolbar-action-button h-8 w-8 shrink-0" data-right-toolbar-label="GitHub" aria-label="GitHub" @click="emit('open-github')">
              <svg class="toolbar-action-icon h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
                <path
                  d="M12 0C5.37 0 0 5.37 0 12c0 5.3 3.438 9.8 8.205 11.387.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.09-.745.083-.729.083-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 21.795 24 17.295 24 12 24 5.37 18.627 0 12 0z"
                />
              </svg>
            </Button>
          </TooltipTrigger>
          <TooltipContent>GitHub</TooltipContent>
        </Tooltip></template
      >
    </div>
    <!-- /rightWrapper -->
    <Tooltip>
      <TooltipTrigger as-child>
        <Button variant="ghost" size="icon" class="toolbar-label-toggle h-8 w-5 shrink-0 p-0" :aria-label="t('toolbar.rightToolbarLabels')" :aria-pressed="showRightToolbarLabels" @click="showRightToolbarLabels = !showRightToolbarLabels">
          <ChevronsRight v-if="showRightToolbarLabels" class="h-4 w-4" />
          <ChevronsLeft v-else class="h-4 w-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{{ t(showRightToolbarLabels ? "toolbar.hideRightToolbarLabels" : "toolbar.showRightToolbarLabels") }}</TooltipContent>
    </Tooltip>

    <a
      v-if="!isDesktop && webLogoPosition === 'right'"
      href="https://dbxio.com"
      target="_blank"
      rel="noopener noreferrer"
      class="flex items-center gap-1.5 h-8 px-2 rounded-md hover:bg-muted/60 transition-colors shrink-0 select-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      title="DBX"
      data-testid="web-brand-logo"
    >
      <AppLogo class="h-5 w-5 rounded shrink-0 pointer-events-none" />
      <span class="font-bold text-xs tracking-tight text-foreground/90 translate-y-px max-[760px]:sr-only">DBX</span>
    </a>

    <template v-for="toolbarKey in orderedToolbarKeys.controls" :key="toolbarKey"
      ><Tooltip v-if="toolbarKey === 'settings' && toolbarItems.settings !== false">
        <TooltipTrigger as-child>
          <Button
            data-toolbar-item="settings"
            variant="ghost"
            size="icon"
            class="toolbar-action-button relative h-8 w-8 shrink-0"
            :class="{ 'toolbar-action-button--active bg-accent': showSettingsPage }"
            :data-right-toolbar-label="t('settings.title')"
            :aria-label="t('settings.title')"
            @click="emit('open-settings')"
          >
            <Settings class="toolbar-action-icon h-4 w-4" :class="{ 'toolbar-action-icon--active': showSettingsPage }" />
            <span v-if="showSettingsPage" class="toolbar-panel-status" aria-hidden="true" />
            <span v-if="hasMcpUpdateAvailable" class="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-red-500 ring-2 ring-background" :aria-label="t('toolbar.mcpUpdateAvailable')" :title="t('toolbar.mcpUpdateAvailable')" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{{ settingsTooltip }}</TooltipContent>
      </Tooltip>
      <Tooltip v-if="toolbarKey === 'logout' && toolbarItems.logout !== false && showLogout">
        <TooltipTrigger as-child>
          <Button data-toolbar-item="logout" variant="ghost" size="icon" class="toolbar-action-button h-8 w-8 shrink-0" :aria-label="t('auth.logout')" :data-right-toolbar-label="t('auth.logout')" @click="emit('logout')">
            <LogOut class="toolbar-action-icon h-4 w-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{{ t("auth.logout") }}</TooltipContent>
      </Tooltip></template
    >

    <WindowControls v-if="showControls" :is-maximized="isMaximized" @minimize="minimize" @toggle-maximize="toggleMaximize" @close="close" />
    <RecentClosedTabsDialog v-if="showRecentClosedTabs" v-model:open="showRecentClosedTabs" />
  </div>
</template>

<style scoped>
.app-toolbar :deep(button[data-right-toolbar-label]) {
  width: auto;
  min-width: 2rem;
  flex-shrink: 0;
  gap: 0;
  padding-inline: 0.375rem;
}

.app-toolbar :deep(button[data-right-toolbar-label]::after) {
  content: attr(data-right-toolbar-label);
  display: block;
  min-width: 0;
  max-width: 0;
  overflow: hidden;
  font-size: 0.75rem;
  white-space: nowrap;
  opacity: 0;
  margin-left: 0;
  transition:
    max-width 160ms ease,
    margin-left 160ms ease,
    opacity 120ms ease;
}

.app-toolbar :deep(button[data-right-toolbar-label-visible="true"]::after) {
  max-width: var(--toolbar-label-width, 24rem);
  margin-left: 0.25rem;
  opacity: 1;
}

.app-toolbar[data-toolbar-measuring] :deep(button[data-right-toolbar-label]::after) {
  transition: none;
}

.app-toolbar[data-toolbar-measuring] :deep(button[data-right-toolbar-label-visible="true"]::after) {
  max-width: none;
}

.toolbar-action-icon {
  transform: translateY(0) scale(1);
  transition:
    color 180ms ease,
    transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
}

.toolbar-action-button:active:not(:disabled) .toolbar-action-icon,
.toolbar-action-button:active:not(:disabled) :deep([data-toolbar-update-icon]) {
  transform: scale(0.82);
}

.toolbar-action-icon--active {
  color: var(--primary);
  transform: translateY(-1px) scale(1.06);
}

.toolbar-panel-status {
  position: absolute;
  bottom: 3px;
  left: 50%;
  width: 3px;
  height: 3px;
  border-radius: 9999px;
  background: var(--primary);
  transform: translateX(-50%);
  animation: toolbar-panel-status-in 240ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.toolbar-theme-icon {
  animation: toolbar-theme-icon-in 260ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

@keyframes toolbar-panel-status-in {
  0% {
    opacity: 0;
    transform: translateX(-50%) translateY(2px) scale(0);
  }
  70% {
    transform: translateX(-50%) translateY(0) scale(1.3);
  }
  100% {
    opacity: 1;
    transform: translateX(-50%) translateY(0) scale(1);
  }
}

@keyframes toolbar-theme-icon-in {
  0% {
    opacity: 0;
    transform: rotate(-18deg) scale(0.72);
  }
  100% {
    opacity: 1;
    transform: rotate(0) scale(1);
  }
}

@keyframes sql-library-save-confirm-button {
  0%,
  100% {
    box-shadow: 0 0 0 0 transparent;
  }
  36% {
    box-shadow:
      inset 0 0 0 1px color-mix(in srgb, var(--primary) 38%, transparent),
      0 0 0 3px color-mix(in srgb, var(--primary) 8%, transparent);
  }
}

@keyframes sql-library-save-confirm-icon {
  0% {
    opacity: 0.75;
    transform: scale(0.92);
  }
  38% {
    opacity: 1;
    transform: translateY(-1px) scale(1.12);
  }
  68% {
    transform: scale(0.98);
  }
  100% {
    opacity: 1;
    transform: scale(1);
  }
}

.sql-library-save-feedback {
  animation: sql-library-save-confirm-button 760ms cubic-bezier(0.22, 1, 0.36, 1);
}

.sql-library-icon {
  transition: color 180ms ease;
}

.sql-library-save-feedback-icon {
  animation: sql-library-save-confirm-icon 760ms cubic-bezier(0.22, 1, 0.36, 1);
}

@media (prefers-reduced-motion: reduce) {
  .app-toolbar :deep(button[data-right-toolbar-label]::after) {
    transition: none;
  }

  .toolbar-action-icon,
  .toolbar-panel-status,
  .toolbar-theme-icon {
    animation: none;
    transition: none;
  }

  .sql-library-save-feedback,
  .sql-library-save-feedback-icon {
    animation: none;
  }

  .sql-library-icon {
    transition: none;
  }
}
</style>
