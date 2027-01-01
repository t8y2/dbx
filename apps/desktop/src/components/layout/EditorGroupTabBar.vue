<script lang="ts">
import { reactive } from "vue";

/**
 * Drag session state lives at module scope, shared by every group's tab bar
 * instance: the source bar starts the drag, but the insertion indicator must
 * render on the targeted pill — which may belong to another group's bar.
 */
const groupTabDrag = reactive({
  active: false,
  tabId: null as string | null,
  sourceGroupId: null as string | null,
  payload: "",
  startX: 0,
  startY: 0,
  targetGroupId: null as string | null,
  targetTabId: null as string | null,
  position: null as "before" | "after" | null,
  pointerId: null as number | null,
});

let groupTabDragGhost: HTMLElement | null = null;
let groupTabDragSourceEl: HTMLElement | null = null;

/** Horizontal distance (px) required before a press becomes a tab drag; absorbs click jitter. */
const TAB_DRAG_HORIZONTAL_THRESHOLD = 24;
/** Movement distance (px) required before a press on a group header becomes a group reorder drag. */
const TAB_GROUP_DRAG_THRESHOLD = 6;
</script>

<script setup lang="ts">
import { computed, defineAsyncComponent, inject, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { blockTabDragTextSelection } from "@/lib/tabs/tabDragSelection";
import type { Component, CSSProperties } from "vue";
import { useI18n } from "vue-i18n";
import {
  ArrowDown,
  ArrowDownAZ,
  ArrowRight,
  ChevronDown,
  ChevronsDownUp,
  ChevronsLeft,
  ChevronsRight,
  ChevronsUpDown,
  Clock3,
  Blocks,
  Copy,
  Crosshair,
  Database,
  ExternalLink,
  FoldHorizontal,
  ListFilter,
  ListOrdered,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Package,
  FilePlus2,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelTop,
  Pencil,
  Pin,
  PlugZap,
  RotateCcw,
  RotateCw,
  Rows2,
  Save,
  Search,
  Server,
  Settings,
  Tag,
  Ungroup,
  X,
} from "@lucide/vue";
import CustomContextMenu, { type ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import LightDropdown from "@/components/ui/LightDropdown.vue";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { appTabActiveBackground, appTabActiveIndicator } from "@/lib/tabs/tabPresentation";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import ConnectionIcon from "@/components/icons/ConnectionIcon.vue";
import DatabaseIcon from "@/components/icons/DatabaseIcon.vue";
import TabExecutionStatus from "@/components/layout/TabExecutionStatus.vue";
import TabModeIcon from "@/components/layout/TabModeIcon.vue";
import ProductionContextBadge from "@/components/common/ProductionContextBadge.vue";
import { productionContextForDatabase } from "@/lib/database/productionSafety";
import ReadOnlySessionControl from "@/components/connection/ReadOnlySessionControl.vue";
import { EDITOR_TOOLBAR_ACTIONS } from "./editorToolbarActions";
import { useConnectionStore } from "@/stores/connectionStore";
import { QUERY_TAB_GROUP_SELECT_EVENT, QUERY_TAB_REVEAL_EVENT, useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { EditorSettings, TabGroupMode } from "@/stores/settingsStore";
import { TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS, resolveHoverTooltipDelayMs } from "@/lib/sidebar/sidebarHoverSettings";
import { useTabScroll } from "@/composables/useTabScroll";
import { TAB_WINDOW_TRANSFER } from "@/composables/useTabWindowTransfer";
import { canSerializeOpenTab } from "@/lib/app/openTabsPersistence";
import { useTabTitleTruncation } from "@/composables/useTabTitleTruncation";
import { useToast } from "@/composables/useToast";
import { hexToRgba } from "@/lib/common/color";
import { copyToClipboard } from "@/lib/common/clipboard";
import { redisDatabaseLabel } from "@/lib/redis/redisDatabaseAlias";
import { parseTabDragPayload, serializeTabDragPayload } from "@/lib/tabs/tabDrag";
import {
  createCloseAllTabMenuItem,
  createCloseLeftTabMenuItem,
  createCloseOtherTabMenuItem,
  createCloseRightTabMenuItem,
  createCloseTabMenuItem,
  createLocateTabMenuItem,
  createPinTabMenuItem,
  createRenameDuplicateTabItems,
  createReopenClosedTabMenuItem,
  createSaveAllTabsMenuItem,
} from "@/lib/tabs/tabMenu";
import { applyTabMenuPreferences, type TabMenuActionId, type TabMenuItem } from "@/lib/tabs/tabMenuPreferences";
import { formatShortcut } from "@/lib/editor/shortcutRegistry";
import {
  connectionColor,
  findTabWithSameTitleSuffix,
  formatConnectionDisplayName,
  joinTabTitleParts,
  TAB_TITLE_SUFFIX_MAX_LENGTH,
  tabConnectionColor,
  dirtyTabTitleStyle,
  tabColorStyle as sharedTabColorStyle,
  tabDatabaseIconType,
  tabDisplayTitle,
  tabDisplayTitleParts,
  tabIconClass,
  tabTooltipLines,
} from "@/lib/tabs/tabPresentation";
import { assignTabWorkspace, tabWorkspace, workspaceTabs } from "@/lib/tabs/tabWorkspace";
import { queryTabExternalFilePath } from "@/lib/sql/sqlFileOpen";
import { activeTabSidebarTarget } from "@/lib/sidebar/sidebarActiveTabTarget";
import "./appTabBar.css";
import type { QueryTab } from "@/types/database";
import { buildConnectionDatabaseTabGroupStripEntries, databaseGroupKey as sidebarDatabaseTabGroupKey, type TabGroupTreeGuide } from "@/lib/tabs/tabGroupTree";
import TabGroupTreeGuides from "./TabGroupTreeGuides.vue";

const props = defineProps<{
  groupId: string;
  tabs: QueryTab[];
  activeTabId: string | null;
  /** Shared vertical-strip width/collapse state owned by App (usePanelResize). */
  tabBarWidth?: number;
  tabBarCollapsed?: boolean;
  /** Detaching tabs into their own window is a desktop-only capability. */
  canDetachTabs?: boolean;
  /** A detached tab is being dragged over this bar — highlight it as the drop target. */
  detachedDropTarget?: boolean;
  /** App-level special pages appended after the tabs. */
  specialPageTabs?: { settingsOpen: boolean; settingsActive: boolean; driverStoreOpen: boolean; driverStoreActive: boolean; pluginCenterOpen: boolean; pluginCenterActive: boolean; driverUpdateCount: number };
}>();

const emit = defineEmits<{
  "activate-tab": [tabId: string];
  "locate-tab": [tab: QueryTab];
  "locate-sql-file": [tab: QueryTab];
  "locate-sql-library-file": [tab: QueryTab];
  "toggle-zen-mode": [];
  "start-resize": [event: PointerEvent];
  "toggle-collapse": [];
  "detach-tab": [tab: QueryTab];
  "activate-settings": [];
  "close-settings": [];
  "activate-driver-store": [];
  "close-driver-store": [];
  "activate-plugin-center": [];
  "close-plugin-center": [];
  "save-all-tabs": [];
}>();

const { t } = useI18n();
const queryStore = useQueryStore();
const settingsStore = useSettingsStore();
const connectionStore = useConnectionStore();
const visibleWorkspaceTabs = computed(() => workspaceTabs(props.tabs, props.activeTabId));
const activeWorkspace = computed(() => tabWorkspace(visibleWorkspaceTabs.value[0]));
const workspaceChoices = computed(() => {
  const byName = new Map<string, string[]>();
  for (const tab of props.tabs) {
    const name = tabWorkspace(tab);
    const ids = byName.get(name);
    if (ids) ids.push(tab.id);
    else byName.set(name, [tab.id]);
  }
  return byName;
});
const workspaceTargetId = ref("");
const workspaceDraft = ref("");
const workspaceTarget = computed(() => props.tabs.find((tab) => tab.id === workspaceTargetId.value));
const workspaceOpen = computed({
  get: () => !!workspaceTarget.value,
  set: (open: boolean) => {
    if (!open) workspaceTargetId.value = "";
  },
});

function editWorkspace(tab: QueryTab) {
  workspaceTargetId.value = tab.id;
  workspaceDraft.value = tabWorkspace(tab);
}

function saveWorkspace() {
  const target = workspaceTarget.value;
  if (!target) return;
  if (!assignTabWorkspace(target, workspaceDraft.value)) {
    toast(t("tabs.workspaceSaveFailed"), 4000);
    return;
  }
  workspaceOpen.value = false;
  activateTab(target.id);
}

function switchWorkspace(event: Event) {
  const ids = workspaceChoices.value.get((event.target as HTMLSelectElement).value);
  if (!ids?.length) return;
  const previous = [...queryStore.recentTabIds].reverse().find((id) => ids.includes(id));
  activateTab(previous ?? ids[0]!);
}

const productionTabs = computed(() => new Set(visibleWorkspaceTabs.value.filter((tab) => productionContextForDatabase(connectionStore.getConfig(tab.connectionId), tab.database).active).map((tab) => tab.id)));
const toolbar = inject(EDITOR_TOOLBAR_ACTIONS, null);
const tabWindowTransfer = inject(TAB_WINDOW_TRANSFER, null);
let releaseTabDragSelection: (() => void) | undefined;
const canNewQuery = computed(() => toolbar?.canNewQuery.value ?? false);
const { toast } = useToast();
const tabsContainerRef = ref<HTMLElement | null>(null);
const { hasTabOverflow, scrollThumbLeftPercent, scrollThumbWidthPercent, isScrollbarDragging, updateScrollButtons, onTabsWheel, startScrollbarDrag } = useTabScroll(tabsContainerRef);
const { hasTruncatedTabTitle } = useTabTitleTruncation(tabsContainerRef);
const fixedTabsRowRef = ref<HTMLElement | null>(null);
const regularTabsRowRef = ref<HTMLElement | null>(null);
const fixedTabsScroll = useTabScroll(fixedTabsRowRef);
const regularTabsScroll = useTabScroll(regularTabsRowRef);
const editingTabId = ref<string | null>(null);
const editingTitle = ref("");
const openTabTooltipId = ref<string | null>(null);
// Drag suppression must survive pointerup: the browser fires click *after*
// pointerup, so the flag is consumed by the click instead of being cleared
// with the drag state. A fresh pointerdown always resets it.
const suppressNextTabClick = ref(false);
const isClassicLayout = computed(() => settingsStore.editorSettings.appLayout === "classic");
// Special pages append to the focused group's strip only: one instance at a
// time, in the pane the user is working in (v0.6.2 kept them in the single strip).
const showSpecialPageTabs = computed(() => {
  if (!props.specialPageTabs || !(props.specialPageTabs.settingsOpen || props.specialPageTabs.driverStoreOpen || props.specialPageTabs.pluginCenterOpen)) return false;
  // With no regular query tabs there is no focus event to establish the
  // focused group. Render the special-page tab in the sole (main) group so
  // opening Plugin Center or Driver Manager by itself still creates a tab.
  const isFocusedGroup = queryStore.focusedGroupId === props.groupId;
  const isEmptyWorkspaceMainGroup = queryStore.tabs.length === 0 && props.groupId === queryStore.groups[0]?.id;
  return isFocusedGroup || isEmptyWorkspaceMainGroup;
});
const specialPageActive = computed(() => !!(props.specialPageTabs?.settingsActive || props.specialPageTabs?.driverStoreActive || props.specialPageTabs?.pluginCenterActive));

function isTabActive(tab: QueryTab): boolean {
  return !specialPageActive.value && tab.id === props.activeTabId;
}

function specialPageTabClass(active: boolean): string[] {
  if (isVerticalLayout.value) {
    return ["h-8 w-full rounded-md border", active ? "border-ring font-medium text-foreground" : "border-transparent text-foreground/70 hover:text-foreground/90"];
  }
  if (isClassicLayout.value) {
    return ["h-full border-r border-border/80 font-medium dark:border-border/45", active ? "bg-background text-foreground" : "text-foreground/70 hover:text-foreground/90"];
  }
  return ["h-7 rounded-md border", active ? "border-ring font-medium text-foreground" : "border-border/60 text-foreground/70 hover:border-border hover:text-foreground/90"];
}

function specialPageTabStyle(active: boolean) {
  if (!active) return undefined;
  // Vertical active pills take the neutral wash from appTabBar.css; an inline
  // --app-tab-background here would repaint the special pages in solid accent.
  if (isVerticalLayout.value) return undefined;
  if (!isClassicLayout.value) return { "--app-tab-background": appTabActiveBackground(), borderColor: "var(--ring)" };
  return { "--app-tab-background": appTabActiveBackground(), boxShadow: appTabActiveIndicator() };
}
const isVerticalLayout = computed(() => settingsStore.editorSettings.tabPlacement === "left" || settingsStore.editorSettings.tabPlacement === "right");
// Vertical strips stack tabs from top to bottom, so "side" wording is wrong (#16111).
const closeTabsBeforeLabel = computed(() => t(isVerticalLayout.value ? "contextMenu.closeTabsAbove" : "contextMenu.closeLeftTabs"));
const closeTabsAfterLabel = computed(() => t(isVerticalLayout.value ? "contextMenu.closeTabsBelow" : "contextMenu.closeRightTabs"));
// Master-detail grouped strip: a rail of semantic groups on its own row, and
// the strip below rendering only the selected group's tabs (issue #10034).
// Meaningless without grouping, so it silently falls back to the single row.
const isTwoRowLayout = computed(() => !isVerticalLayout.value && settingsStore.editorSettings.tabGroupRows === "two-row" && settingsStore.editorSettings.tabGroupMode !== "none");
const isWrapLayout = computed(() => !isVerticalLayout.value && settingsStore.editorSettings.tabLayout === "wrap");
const hasWrapRowLimit = computed(() => isWrapLayout.value && settingsStore.editorSettings.tabWrapMaxRows > 0);
// The new-query button may only join the flex flow when nothing overlays the
// row's right edge. Two-row mode keeps its tab-list arrow visible even with
// wrap enabled, so there the button must stay in the reserved overlay slot
// (arrow at right-0, button at right-7) instead of being covered by it.
const isNewQueryActionOverlay = computed(() => !isWrapLayout.value || isTwoRowLayout.value);
// The icon-only collapse only exists in the vertical toolbar; horizontal
// placements must ignore the persisted collapse state entirely.
const isTabBarCollapsed = computed(() => isVerticalLayout.value && !!props.tabBarCollapsed);
const showTabTreeGuides = computed(() => isVerticalLayout.value && !isTabBarCollapsed.value && settingsStore.editorSettings.tabGroupMode === "sidebar");
// Outer [data-workspace-tab-navigation] / [data-special-page-navigation] owns
// the shared vertical rail width; fill that rail so nested pane bars stay in
// sync while the resize handle updates the outer panel (issue #9977).
const tabBarStyle = computed<CSSProperties | undefined>(() => {
  const styles: CSSProperties = {};
  if (isVerticalLayout.value) {
    styles.width = "100%";
    styles.flex = "0 0 100%";
  }
  if (!isVerticalLayout.value && settingsStore.editorSettings.tabMaxWidth > 0) {
    styles["--tab-max-width"] = `${settingsStore.editorSettings.tabMaxWidth}px`;
  }
  if (hasWrapRowLimit.value) styles["--tab-wrap-max-rows"] = settingsStore.editorSettings.tabWrapMaxRows;
  return Object.keys(styles).length > 0 ? styles : undefined;
});
const tabBarCollapseIcon = computed(() => {
  const isLeft = settingsStore.editorSettings.tabPlacement === "left";
  if (props.tabBarCollapsed) return isLeft ? ChevronsRight : ChevronsLeft;
  return isLeft ? ChevronsLeft : ChevronsRight;
});
const tabBarCollapseLabel = computed(() => t(props.tabBarCollapsed ? "tabs.expandTabBar" : "tabs.collapseTabBar"));
const verticalTabToolbarButtonClass = "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-transparent text-muted-foreground hover:border-border hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const groupCapacityReached = computed(() => queryStore.groups.length >= 4);
const splitUnavailable = computed(() => groupCapacityReached.value || queryStore.tabs.length <= 1);
const canChangeOrientation = computed(() => queryStore.groups.length >= 2);
const isSecondaryGroup = computed(() => queryStore.groups[0]?.id !== props.groupId);
const compactTabTitle = computed({
  get: () => settingsStore.editorSettings.compactTabTitle,
  set: (checked: boolean | "indeterminate") => {
    settingsStore.updateEditorSettings({ compactTabTitle: checked === true });
  },
});

function toggleCompactTabTitle() {
  compactTabTitle.value = !compactTabTitle.value;
}

function getSpecialPageTabMenuItems(surface: "settings" | "driverStore" | "pluginCenter"): ContextMenuItem[] {
  const closeCurrent = surface === "settings" ? () => emit("close-settings") : surface === "driverStore" ? () => emit("close-driver-store") : () => emit("close-plugin-center");
  const otherOpen =
    surface === "settings" ? props.specialPageTabs?.driverStoreOpen || props.specialPageTabs?.pluginCenterOpen : surface === "driverStore" ? props.specialPageTabs?.settingsOpen || props.specialPageTabs?.pluginCenterOpen : props.specialPageTabs?.settingsOpen || props.specialPageTabs?.driverStoreOpen;
  const closeOthers = () => {
    if (surface !== "settings") emit("close-settings");
    if (surface !== "driverStore") emit("close-driver-store");
    if (surface !== "pluginCenter") emit("close-plugin-center");
  };
  return [
    { label: compactTabTitle.value ? t("contextMenu.fullTabTitle") : t("contextMenu.compactTabTitle"), action: toggleCompactTabTitle, icon: compactTabTitle.value ? Maximize2 : Minimize2 },
    { label: "", separator: true },
    { label: t("contextMenu.closeTab"), action: closeCurrent, icon: X },
    {
      label: t("contextMenu.closeOtherTabs"),
      action: closeOthers,
      disabled: !otherOpen,
      icon: X,
    },
    { label: t("contextMenu.closeAllTabs"), action: closeCurrent, variant: "destructive", icon: X },
  ];
}

const hasHorizontalFixedRows = computed(() => !isVerticalLayout.value && !isTwoRowLayout.value && visibleWorkspaceTabs.value.some((tab) => tab.pinned) && (visibleWorkspaceTabs.value.some((tab) => !tab.pinned) || showSpecialPageTabs.value));
const tabBarClass = computed(() => [
  isClassicLayout.value ? "classic-tab-layout" : "separated-tab-layout",
  isVerticalLayout.value
    ? // Same rail tone as the classic top bar (issue #13236): a background-colored
      // rail made active and inactive pills hard to tell apart.
      `vertical-tab-layout h-full w-60 flex-col bg-muted ${settingsStore.editorSettings.tabPlacement === "right" ? "border-l" : "border-r"}`
    : isClassicLayout.value
      ? "bg-muted"
      : `bg-background ${settingsStore.editorSettings.tabPlacement === "bottom" ? "border-t" : "border-b"}`,
  isVerticalLayout.value && props.tabBarCollapsed ? "vertical-tab-layout--collapsed" : "",
  hasHorizontalFixedRows.value ? "horizontal-fixed-tabs" : "",
  isTwoRowLayout.value ? "flex-col tab-two-row-groups" : "",
]);
const tabsContainerStyle = computed<CSSProperties>(() => ({
  msOverflowStyle: "none",
  scrollbarWidth: "none",
  WebkitOverflowScrolling: "touch",
}));
const tabScrollbarThumbStyle = computed<CSSProperties>(() => ({
  insetInlineStart: `${scrollThumbLeftPercent.value}%`,
  width: `${scrollThumbWidthPercent.value}%`,
}));

// Overflow search lists the tabs behind the strip it belongs to. In two-row
// mode the detail strip represents the rail's selected group, so the list must
// mirror that group instead of reaching into the pane's other groups (#15821).
// Other layouts have no selected group and keep the whole pane's tabs.
const overflowScopeTabs = computed(() => {
  if (!isTwoRowLayout.value || twoRowSelectedKey.value === null) return visibleWorkspaceTabs.value;
  return visibleWorkspaceTabs.value.filter((tab) => tabGroupKey(tab) === twoRowSelectedKey.value);
});
const tabOverflowOpen = ref(false);
const tabLayoutRevision = ref(0);
// The overflow popover's "search opened tabs" query is scoped to the popover
// list only. It must not reach the strip: with a shared query, typing a term
// with no match would empty the always-visible top tab bar while the active
// tab's content stays on screen.
const tabOverflowSearchQuery = ref("");
// The strip's own search box lives only in the vertical toolbar, where
// filtering the strip itself is the point of the search.
const tabSearchQuery = ref("");
const filteredGroupTabs = computed(() => {
  const query = tabOverflowSearchQuery.value.trim().toLocaleLowerCase();
  if (!query) {
    return overflowScopeTabs.value;
  }
  return overflowScopeTabs.value.filter((tab) => tabTitleText(tab).toLocaleLowerCase().includes(query) || tab.title.toLocaleLowerCase().includes(query));
});

watch(tabOverflowOpen, (open) => {
  tabOverflowSearchQuery.value = "";
  if (open) {
    nextTick(() => document.querySelector<HTMLInputElement>("[data-group-tab-search-input]")?.focus());
  }
});

function setTabSectionRef(key: string, element: Element | null) {
  const row = element instanceof HTMLElement ? element : null;
  if (key === "fixed") {
    fixedTabsRowRef.value = row;
  } else {
    regularTabsRowRef.value = row;
  }
}

function tabSectionScroll(key: string) {
  return key === "fixed" ? fixedTabsScroll : regularTabsScroll;
}

function tabSectionThumbStyle(key: string): CSSProperties {
  const scroll = tabSectionScroll(key);
  return {
    insetInlineStart: `${scroll.scrollThumbLeftPercent.value}%`,
    width: `${scroll.scrollThumbWidthPercent.value}%`,
  };
}

function tabSectionHasOverflow(key: string): boolean {
  const row = key === "fixed" ? fixedTabsRowRef.value : regularTabsRowRef.value;
  return !!row && row.scrollWidth - row.clientWidth > 1;
}

function hasHorizontalRowOverflow(): boolean {
  return tabSectionHasOverflow("fixed") || tabSectionHasOverflow("regular");
}

function onHorizontalTabWheel(event: WheelEvent, sectionKey: string, pinned: boolean) {
  if (pinned && tabSectionHasOverflow(sectionKey)) {
    fixedTabsScroll.onTabsWheel(event);
    return;
  }
  // A trackpad can emit vertical and horizontal deltas together. Only let a
  // clearly horizontal gesture reach the row's native horizontal scroller.
  if (Math.abs(event.deltaX) < Math.abs(event.deltaY)) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function revealActiveTabAfterLayout(behavior: ScrollBehavior = tabScrollBehavior.value) {
  const activeTab = tabsContainerRef.value?.querySelector<HTMLElement>('[data-active-tab="true"]');
  if (!activeTab) return;
  activeTab.scrollIntoView({ behavior, block: "nearest", inline: "nearest" });
}

function onTabRevealRequest(event: Event) {
  const tabId = (event as CustomEvent<{ tabId?: unknown }>).detail?.tabId;
  if (typeof tabId !== "string" || props.activeTabId !== tabId) return;

  nextTick(() =>
    requestAnimationFrame(() => {
      if (props.activeTabId === tabId && queryStore.activeTabId === tabId && !specialPageActive.value) revealActiveTabAndRail();
    }),
  );
}

function revealActiveTabAndRail() {
  if (isTwoRowLayout.value) {
    const rail = twoRowRailRef.value;
    const activeRailItem = rail?.querySelector('[data-active-tab="true"]') ?? rail?.querySelector(".tab-group-header--active");
    activeRailItem?.scrollIntoView({ behavior: "auto", block: "nearest", inline: "nearest" });
  }
  revealActiveTabAfterLayout("auto");
}

// Opening a plugin tab swaps SqlEditorWorkspace to its content-suppressed
// branch, which mounts a fresh tab bar after the tab is already active, so the
// activeTabId watcher below never fires for it. Reveal the active tab once the
// new strip has laid out, or it starts scrolled to the first tab (#14416).
onMounted(() => {
  window.addEventListener(QUERY_TAB_REVEAL_EVENT, onTabRevealRequest);
  window.addEventListener(QUERY_TAB_GROUP_SELECT_EVENT, onSidebarConnectionClick);
  nextTick(() => requestAnimationFrame(revealActiveTabAndRail));
});

const showOverflowControl = computed(() => {
  void tabLayoutRevision.value;
  // In two-row mode the detail strip represents a selected semantic group.
  // Keep its tab-list affordance available for every rendered group, including
  // single-tab plugin pages, instead of deriving it from physical overflow.
  if (isTwoRowLayout.value) return twoRowSelectedTabCount.value > 0;

  // A single-row strip hides tabs in two ways: they scroll out of the viewport
  // (real overflow) or they stay in it and ellipsize their labels, which the
  // scroll box cannot see because a capped pill narrows itself instead of
  // overflowing (useTabTitleTruncation). The fixed-row layout decides from its
  // rows' scroll extents alone: its first row narrows itself by the arrow's
  // reserved width (.tab-section-frame--with-overflow-control), so feeding
  // clipping back into the arrow there would rebuild the loop that the
  // constant reservation exists to break.
  const hasHiddenTab = hasHorizontalFixedRows.value ? fixedTabsScroll.hasTabOverflow.value || regularTabsScroll.hasTabOverflow.value || hasHorizontalRowOverflow() : hasTabOverflow.value || hasTruncatedTabTitle.value;
  return visibleWorkspaceTabs.value.length > 0 && hasHiddenTab && !isWrapLayout.value && !isVerticalLayout.value;
});
// The custom horizontal drag scrollbar only makes sense for a single-row
// horizontally scrollable strip that actually overflows. Two-row mode keeps
// showOverflowControl enabled for the tab-list menu even when tabs fit or wrap,
// so deriving the scrollbar from showOverflowControl would reveal a stale
// full-width bar on hover (#15619).
const showTabScrollbar = computed(() => !isVerticalLayout.value && !isWrapLayout.value && !hasHorizontalFixedRows.value && hasTabOverflow.value);
const tabTailDragRegionClass = computed(() => {
  if (isWrapLayout.value || isVerticalLayout.value) return "w-0 flex-none self-stretch";
  // Keep a constant footprint. Letting this spacer (and the strip's reserved
  // padding) depend on showOverflowControl made the measured scroll viewport
  // respond to its own measurement, flipping the overflow arrow every frame for
  // a single near-full-width tab. Dropping the 32px minimum turns it into a
  // pure filler: it grows into spare space but never manufactures overflow.
  return "min-w-0 flex-1 self-stretch";
});

watch(
  () => props.tabBarCollapsed,
  (collapsed) => {
    if (collapsed) tabSearchQuery.value = "";
  },
);

/**
 * Semantic tab groups (pills) are a render-time clustering of the tabs this
 * pane's strip displays, keyed by the global tabGroupMode. Names/colors live
 * in the global tabGroupCustomizations profile store, so every pane renders
 * the same pill identity for the same key. Profile actions — rename, recolor,
 * reset — act on that global profile and therefore reach every pane. Closing
 * a cluster is the one destructive action and stays bar-local: it removes
 * only this pane's tabs of the key (see tabsInSemanticGroup).
 */
const tabGroupItems = computed(() => [
  { value: "none", label: t("settings.tabGroupNone") },
  { value: "database-type", label: t("settings.tabGroupDatabaseType") },
  { value: "database", label: t("settings.tabGroupDatabase") },
  { value: "connection", label: t("settings.tabGroupConnection") },
  { value: "sidebar", label: t("settings.tabGroupSidebar") },
]);
const tabSortItems = computed(() => [
  { value: "manual", label: t("settings.tabSortManual") },
  { value: "created-asc", label: t("settings.tabSortCreated") },
  { value: "recent-desc", label: t("settings.tabSortRecent") },
  { value: "title-asc", label: t("settings.tabSortTitle") },
]);
const tabPlacementItems = computed(() => [
  { value: "top", label: t("settings.tabPlacementTop") },
  { value: "bottom", label: t("settings.tabPlacementBottom") },
  { value: "left", label: t("settings.tabPlacementLeft") },
  { value: "right", label: t("settings.tabPlacementRight") },
]);
const tabMaxWidthItems = computed(() => [
  { value: 0, label: t("settings.tabMaxWidthUnlimited") },
  { value: 160, label: t("settings.tabMaxWidthCompact") },
  { value: 200, label: t("settings.tabMaxWidthMedium") },
  { value: 240, label: t("settings.tabMaxWidthStandard") },
  { value: 320, label: t("settings.tabMaxWidthWide") },
]);
const tabGroupRowsItems = computed(() => [
  { value: "single", label: t("settings.tabGroupRowsSingle") },
  { value: "two-row", label: t("settings.tabGroupRowsTwoRow") },
]);

type TabPreferencePatch = Partial<Pick<EditorSettings, "tabPlacement" | "tabGroupMode" | "tabSortMode" | "tabGroupCustomizations" | "tabGroupOrders" | "tabMaxWidth" | "tabGroupRows">>;

async function persistTabPreferences(partial: TabPreferencePatch) {
  try {
    await settingsStore.updateEditorSettingsAndPersist(partial);
  } catch (error) {
    toast(t("tabs.settingsSaveFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  }
}

function updateTabGroupMode(value: string) {
  if (value === "none" || value === "database-type" || value === "database" || value === "connection" || value === "sidebar") void persistTabPreferences({ tabGroupMode: value });
}

function updateTabSortMode(value: string) {
  if (value === "manual" || value === "created-asc" || value === "recent-desc" || value === "title-asc") void persistTabPreferences({ tabSortMode: value });
}

function updateTabPlacement(value: string) {
  if (value === "top" || value === "bottom" || value === "left" || value === "right") void persistTabPreferences({ tabPlacement: value });
}

function updateTabMaxWidth(value: number) {
  if (Number.isFinite(value) && value >= 0) void persistTabPreferences({ tabMaxWidth: value });
}

function updateTabGroupRows(value: string) {
  if (value !== "single" && value !== "two-row") return;
  // Two-row is a master-detail view of the semantic groups: without a grouping
  // mode it would render exactly the single row the user already has, so fall
  // back to connection grouping (the mode issue #10034 asked for) instead of
  // silently doing nothing.
  if (value === "two-row" && settingsStore.editorSettings.tabGroupMode === "none") {
    void persistTabPreferences({ tabGroupRows: value, tabGroupMode: "connection" });
    return;
  }
  void persistTabPreferences({ tabGroupRows: value });
}

function databaseTabGroupKey(tab: QueryTab) {
  const database = tab.database || "";
  if (connectionStore.getConfig(tab.connectionId)?.db_type === "redis") {
    return JSON.stringify([tab.connectionId, tab.catalog || "", "redis"]);
  }
  // A connection-level tab has no database scope, so its catalog cannot split the group.
  return JSON.stringify([tab.connectionId, database ? tab.catalog || "" : "", database]);
}

function tabGroupKey(tab: QueryTab) {
  // Standalone plugin pages must not share the unbound SQL tabs' empty key.
  if (isConnectionlessPluginTab(tab)) return "connectionless:plugin";
  const connection = connectionStore.getConfig(tab.connectionId);
  if (settingsStore.editorSettings.tabGroupMode === "sidebar") return tab.connectionId;
  if (settingsStore.editorSettings.tabGroupMode === "connection") return tab.connectionId;
  if (settingsStore.editorSettings.tabGroupMode === "database") return databaseTabGroupKey(tab);
  return connection?.driver_profile || connection?.db_type || tab.connectionId || "unknown";
}

const usesManualTabGroupOrder = computed(() => settingsStore.editorSettings.tabSortMode === "manual" && settingsStore.editorSettings.tabGroupMode !== "none");
const canReorderTabGroups = computed(() => usesManualTabGroupOrder.value && !tabSearchQuery.value.trim());
const tabGroupOrderRanks = computed(() => {
  const keys = usesManualTabGroupOrder.value ? (settingsStore.editorSettings.tabGroupOrders?.[settingsStore.editorSettings.tabGroupMode] ?? []) : [];
  return new Map(keys.map((key, index) => [key, index]));
});

function compareSavedTabGroupOrder(left: string, right: string) {
  const ranks = tabGroupOrderRanks.value;
  return (ranks.get(left) ?? ranks.size) - (ranks.get(right) ?? ranks.size);
}

function compareTabGroupKeys(left: string, right: string) {
  if (left === right) return 0;
  const localized = left.localeCompare(right, undefined, { sensitivity: "base", numeric: true });
  // Collation may consider case-distinct identities equal; the raw tie-break keeps clusters contiguous.
  return compareSavedTabGroupOrder(left, right) || localized || (left < right ? -1 : 1);
}

const tabGroupDrag = reactive({
  pending: false,
  active: false,
  key: null as string | null,
  section: null as string | null,
  mode: null as TabGroupMode | null,
  pointerId: null as number | null,
  startX: 0,
  startY: 0,
  targetKey: null as string | null,
  targetSection: null as string | null,
  before: false,
});
const suppressNextTabGroupClick = ref(false);
let suppressNextTabGroupClickTimer: number | null = null;
let tabGroupDragGhost: HTMLElement | null = null;
let tabGroupDragSourceEl: HTMLElement | null = null;
let releaseTabGroupDragSelection: (() => void) | undefined;

function clearSuppressNextTabGroupClickTimer() {
  if (suppressNextTabGroupClickTimer !== null) {
    window.clearTimeout(suppressNextTabGroupClickTimer);
    suppressNextTabGroupClickTimer = null;
  }
}

function createTabGroupDragGhost(sourceEl: HTMLElement, x: number, y: number) {
  const ghost = document.createElement("div");
  const labelText = sourceEl.querySelector(".tab-group-label")?.textContent?.trim() || sourceEl.title || "";
  const countText = sourceEl.querySelector(".tab-group-count")?.textContent?.trim();
  ghost.textContent = countText ? `${labelText} (${countText})` : labelText;
  ghost.style.cssText = `position: fixed; pointer-events: none; z-index: 9999; opacity: 0.9; box-shadow: 0 2px 8px rgba(0,0,0,0.15); border-radius: var(--dbx-radius-fixed-6); background: var(--background, #fff); border: 1px solid var(--border, #e5e7eb); max-width: 220px; height: 28px; padding: 0 12px; font-size: 12px; font-weight: 500; line-height: 28px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; left: ${x + 12}px; top: ${y - 14}px;`;
  document.body.appendChild(ghost);
  return ghost;
}

function moveTabGroupDragGhost(x: number, y: number) {
  if (tabGroupDragGhost) {
    tabGroupDragGhost.style.left = `${x + 8}px`;
    tabGroupDragGhost.style.top = `${y - 14}px`;
  }
}

function removeTabGroupDragGhost() {
  tabGroupDragGhost?.remove();
  tabGroupDragGhost = null;
}

function cleanupTabGroupDrag(event?: Event, options?: { preserveClickSuppression?: boolean }) {
  const trackedPointerId = tabGroupDrag.pointerId;
  if (event && "pointerId" in event && trackedPointerId !== null && (event as PointerEvent).pointerId !== trackedPointerId) {
    return;
  }
  window.removeEventListener("pointermove", handleTabGroupPointerMove);
  window.removeEventListener("pointerup", handleTabGroupPointerUp);
  window.removeEventListener("pointercancel", cleanupTabGroupDrag);
  window.removeEventListener("blur", cleanupTabGroupDrag);
  releaseTabGroupDragSelection?.();
  releaseTabGroupDragSelection = undefined;
  if (!options?.preserveClickSuppression) {
    clearSuppressNextTabGroupClickTimer();
    suppressNextTabGroupClick.value = false;
  }
  tabGroupDrag.pending = false;
  tabGroupDrag.active = false;
  tabGroupDrag.key = null;
  tabGroupDrag.section = null;
  tabGroupDrag.mode = null;
  tabGroupDrag.pointerId = null;
  tabGroupDrag.targetKey = null;
  tabGroupDrag.targetSection = null;
  tabGroupDrag.before = false;
  tabGroupDragSourceEl = null;
  removeTabGroupDragGhost();
  if (!groupTabDrag.active) {
    document.body.style.cursor = "";
  }
}

function isTabGroupReorderTarget(key: string, section: string) {
  return canReorderTabGroups.value && tabGroupDrag.mode === settingsStore.editorSettings.tabGroupMode && tabGroupDrag.section === section && tabGroupDrag.key !== null && tabGroupDrag.key !== key;
}

function resolveTabGroupReorderDropTarget(clientX: number, clientY: number): { key: string; section: string; before: boolean } | null {
  if (!canReorderTabGroups.value || tabGroupDrag.mode !== settingsStore.editorSettings.tabGroupMode || tabGroupDrag.key === null || !tabGroupDrag.section) {
    return null;
  }
  const section = tabGroupDrag.section;
  const element = typeof document.elementFromPoint === "function" ? (document.elementFromPoint(clientX, clientY) as HTMLElement | null) : null;
  const barEl = element?.closest<HTMLElement>("[data-group-id]");
  if (!barEl || barEl.dataset.groupId !== props.groupId) {
    return null;
  }

  const headerEl = element?.closest<HTMLElement>("[data-tab-group-reorder-key]");
  if (headerEl && headerEl.dataset.tabGroupReorderSection === section && headerEl.dataset.tabGroupReorderKey !== undefined) {
    const key = headerEl.dataset.tabGroupReorderKey;
    if (!isTabGroupReorderTarget(key, section)) return null;
    const rect = headerEl.getBoundingClientRect();
    const before = isVerticalLayout.value ? clientY < rect.top + rect.height / 2 : clientX < rect.left + rect.width / 2;
    return { key, section, before };
  }

  if (section !== "rail") {
    const ownerEl = element?.closest<HTMLElement>("[data-tab-group-owner-key]");
    if (ownerEl && ownerEl.dataset.tabGroupReorderSection === section && ownerEl.dataset.tabGroupOwnerKey !== undefined) {
      const key = ownerEl.dataset.tabGroupOwnerKey;
      if (!isTabGroupReorderTarget(key, section)) return null;
      if (isWrapLayout.value) {
        return { key, section, before: false };
      }
      const sectionEl = ownerEl.closest<HTMLElement>(".tab-section");
      let minStart = Number.POSITIVE_INFINITY;
      let maxEnd = Number.NEGATIVE_INFINITY;
      if (sectionEl) {
        for (const candidate of sectionEl.querySelectorAll<HTMLElement>("[data-tab-group-reorder-key], [data-tab-group-owner-key]")) {
          if (candidate.dataset.tabGroupReorderSection !== section) continue;
          const candidateKey = candidate.dataset.tabGroupReorderKey ?? candidate.dataset.tabGroupOwnerKey;
          if (candidateKey !== key) continue;
          if (candidate.classList.contains("tab-group-header--hidden") || candidate.classList.contains("tab-group-entry--collapsed")) continue;
          const rect = candidate.getBoundingClientRect();
          const start = isVerticalLayout.value ? rect.top : rect.left;
          const end = isVerticalLayout.value ? rect.bottom : rect.right;
          if (end <= start) continue;
          if (start < minStart) minStart = start;
          if (end > maxEnd) maxEnd = end;
        }
      }
      if (minStart < maxEnd) {
        const pointerPos = isVerticalLayout.value ? clientY : clientX;
        return { key, section, before: pointerPos < (minStart + maxEnd) / 2 };
      }
      return { key, section, before: false };
    }
    return null;
  }

  const railEl = element?.closest<HTMLElement>(".tab-group-rail-scroll");
  if (!railEl) return null;
  const railHeaders = Array.from(railEl.querySelectorAll<HTMLElement>('.tab-group-header[data-tab-group-reorder-section="rail"]')).filter((header) => header.dataset.tabGroupReorderKey !== undefined);
  if (!railHeaders.length) return null;
  for (const header of railHeaders) {
    const rect = header.getBoundingClientRect();
    if (clientX < rect.left + rect.width / 2) {
      const key = header.dataset.tabGroupReorderKey!;
      return isTabGroupReorderTarget(key, "rail") ? { key, section: "rail", before: true } : null;
    }
  }
  const lastKey = railHeaders[railHeaders.length - 1]!.dataset.tabGroupReorderKey!;
  return isTabGroupReorderTarget(lastKey, "rail") ? { key: lastKey, section: "rail", before: false } : null;
}

function handleTabGroupPointerDown(event: PointerEvent, key: string, section: string) {
  if (event.button !== 0) return;
  if (!canReorderTabGroups.value) return;
  if (groupTabDrag.active || tabGroupDrag.pending || tabGroupDrag.active) return;
  clearSuppressNextTabGroupClickTimer();
  suppressNextTabGroupClick.value = false;
  if (event.pointerType === "touch") return;
  // macOS reports a trackpad tap as a mouse pointer with button=0, but
  // buttons=0. It is a click gesture, not a held primary-button drag.
  if ((event.buttons & 1) !== 1) return;

  releaseTabGroupDragSelection?.();
  releaseTabGroupDragSelection = blockTabDragTextSelection();
  tabGroupDragSourceEl = event.currentTarget as HTMLElement | null;
  tabGroupDrag.pending = true;
  tabGroupDrag.active = false;
  tabGroupDrag.key = key;
  tabGroupDrag.section = section;
  tabGroupDrag.mode = settingsStore.editorSettings.tabGroupMode;
  tabGroupDrag.pointerId = event.pointerId;
  tabGroupDrag.startX = event.clientX;
  tabGroupDrag.startY = event.clientY;
  tabGroupDrag.targetKey = null;
  tabGroupDrag.targetSection = null;
  tabGroupDrag.before = false;
  window.addEventListener("pointermove", handleTabGroupPointerMove);
  window.addEventListener("pointerup", handleTabGroupPointerUp);
  window.addEventListener("pointercancel", cleanupTabGroupDrag);
  window.addEventListener("blur", cleanupTabGroupDrag);
}

function handleTabGroupPointerMove(event: PointerEvent) {
  if (!tabGroupDrag.pending && !tabGroupDrag.active) return;
  if (tabGroupDrag.pointerId !== null && event.pointerId !== tabGroupDrag.pointerId) return;
  if ((event.buttons & 1) !== 1) {
    cleanupTabGroupDrag();
    return;
  }
  if (!tabGroupDrag.active) {
    const distance = isVerticalLayout.value ? Math.abs(event.clientY - tabGroupDrag.startY) : Math.abs(event.clientX - tabGroupDrag.startX);
    if (distance < TAB_GROUP_DRAG_THRESHOLD) return;
    tabGroupDrag.pending = false;
    tabGroupDrag.active = true;
    suppressNextTabGroupClick.value = true;
    if (tabGroupDragSourceEl) {
      tabGroupDragGhost = createTabGroupDragGhost(tabGroupDragSourceEl, event.clientX, event.clientY);
    }
    document.body.style.cursor = "grabbing";
  }
  event.preventDefault();
  moveTabGroupDragGhost(event.clientX, event.clientY);
  const resolved = resolveTabGroupReorderDropTarget(event.clientX, event.clientY);
  tabGroupDrag.targetKey = resolved?.key ?? null;
  tabGroupDrag.targetSection = resolved?.section ?? null;
  tabGroupDrag.before = resolved?.before ?? false;
}

function visibleTabGroupKeysForSection(section: string): string[] {
  if (section === "rail") {
    return twoRowGroupItems.value.map((group) => group.key);
  }
  const targetSection = stripSections.value.find((item) => item.key === section);
  if (!targetSection) return [];
  const keys: string[] = [];
  for (const entry of targetSection.entries) {
    if (entry.kind !== "header" || entry.level !== "connection") continue;
    const key = tabGroupKey(entry.tab);
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

function commitTabGroupReorder(sourceKey: string, targetKey: string, section: string, mode: TabGroupMode, before: boolean) {
  if (mode !== settingsStore.editorSettings.tabGroupMode || sourceKey === targetKey) return;
  const visibleKeys = visibleTabGroupKeysForSection(section);
  if (!visibleKeys.includes(sourceKey) || !visibleKeys.includes(targetKey)) return;
  const currentKeys = [...new Set(visibleWorkspaceTabs.value.map(tabGroupKey))].sort(compareTabGroupKeys);
  const orders = settingsStore.editorSettings.tabGroupOrders;
  const order = [...new Set([...(orders?.[mode] ?? []), ...currentKeys])];
  const next = order.filter((item) => item !== sourceKey);
  const targetIndex = next.indexOf(targetKey);
  if (targetIndex < 0) return;
  next.splice(targetIndex + (before ? 0 : 1), 0, sourceKey);
  if (next.every((item, index) => item === order[index])) return;
  void persistTabPreferences({ tabGroupOrders: { ...orders, [mode]: next } });
}

function handleTabGroupPointerUp(event: PointerEvent) {
  if (tabGroupDrag.pointerId !== null && event.pointerId !== tabGroupDrag.pointerId) return;
  const wasActive = tabGroupDrag.active;
  const sourceKey = tabGroupDrag.key;
  const section = tabGroupDrag.section;
  const mode = tabGroupDrag.mode;
  const targetKey = tabGroupDrag.targetKey;
  const targetSection = tabGroupDrag.targetSection;
  const before = tabGroupDrag.before;
  cleanupTabGroupDrag(undefined, { preserveClickSuppression: wasActive });
  if (!wasActive) return;
  event.preventDefault();
  clearSuppressNextTabGroupClickTimer();
  suppressNextTabGroupClickTimer = window.setTimeout(() => {
    suppressNextTabGroupClick.value = false;
    suppressNextTabGroupClickTimer = null;
  }, 0);
  if (sourceKey !== null && targetKey !== null && section && mode && targetSection === section) {
    commitTabGroupReorder(sourceKey, targetKey, section, mode, before);
  }
}

function handleTwoRowGroupClick(group: TwoRowGroupItem) {
  if (suppressNextTabGroupClick.value) {
    clearSuppressNextTabGroupClickTimer();
    suppressNextTabGroupClick.value = false;
    return;
  }
  selectTwoRowGroup(group);
}

function handleStripGroupHeaderClick(groupId: string) {
  if (suppressNextTabGroupClick.value) {
    clearSuppressNextTabGroupClickTimer();
    suppressNextTabGroupClick.value = false;
    return;
  }
  toggleTabGroupById(groupId);
}

function lastVisibleEntryKeyForTabGroup(sectionKey: string, groupKey: string): string | null {
  const section = stripSections.value.find((item) => item.key === sectionKey);
  if (!section) return null;
  let lastKey: string | null = null;
  for (const entry of section.entries) {
    if (entry.kind === "tab" && !entry.grouping) continue;
    if (tabGroupKey(entry.tab) !== groupKey) continue;
    if (isEntryHidden(entry)) continue;
    lastKey = entry.key;
  }
  return lastKey;
}

function tabGroupReorderStyle(key: string, section: string): CSSProperties | undefined {
  if (!tabGroupDrag.active || tabGroupDrag.section !== section) return undefined;
  if (tabGroupDrag.key === key) {
    return { opacity: 0.4 };
  }
  if (tabGroupDrag.targetKey !== key || tabGroupDrag.targetSection !== section) return undefined;
  const offset = tabGroupDrag.before ? "2px" : "-2px";
  return { boxShadow: `inset ${offset} 0 var(--ring)` };
}

function tabGroupHeaderReorderStyle(entry: Extract<StripEntry, { kind: "header" }>, section: string): CSSProperties | undefined {
  if (!tabGroupDrag.active || tabGroupDrag.section !== section) return undefined;
  const ownerKey = tabGroupKey(entry.tab);
  if (entry.level === "connection" && tabGroupDrag.key === ownerKey) {
    return { opacity: 0.4 };
  }
  if (tabGroupDrag.targetKey !== ownerKey || tabGroupDrag.targetSection !== section) return undefined;
  if (tabGroupDrag.before) {
    if (entry.level !== "connection") return undefined;
    return { boxShadow: isVerticalLayout.value ? "inset 0 2px var(--ring)" : "inset 2px 0 var(--ring)" };
  }
  if (lastVisibleEntryKeyForTabGroup(section, ownerKey) !== entry.key) return undefined;
  return { boxShadow: isVerticalLayout.value ? "inset 0 -2px var(--ring)" : "inset -2px 0 var(--ring)" };
}

function tabGroupEntryReorderStyle(entry: Extract<StripEntry, { kind: "tab" }>, section: string): CSSProperties | undefined {
  if (!tabGroupDrag.active || !entry.grouping || tabGroupDrag.section !== section || tabGroupDrag.before) return undefined;
  const ownerKey = tabGroupKey(entry.tab);
  if (tabGroupDrag.targetKey !== ownerKey || tabGroupDrag.targetSection !== section) return undefined;
  if (lastVisibleEntryKeyForTabGroup(section, ownerKey) !== entry.key) return undefined;
  return { boxShadow: isVerticalLayout.value ? "inset 0 -2px var(--ring)" : "inset -2px 0 var(--ring)" };
}

watch(canReorderTabGroups, (allowed) => {
  if (!allowed && (tabGroupDrag.pending || tabGroupDrag.active)) {
    cleanupTabGroupDrag();
  }
});

// Numbered across every open tab (not just this group's) so a tab keeps the
// same label when the same query tab is moved between panes.
const tabTitleParts = computed(() => tabDisplayTitleParts(queryStore.tabs, t));

function tabTitleBase(tab: QueryTab) {
  return (tabTitleParts.value.get(tab.id) ?? { base: tabDisplayTitle(tab, t), suffix: "" }).base;
}

// The suffix is rendered outside the truncating title element so a narrow tab
// (tabMaxWidth) shortens the title instead of hiding the part that tells
// duplicate tabs apart.
function tabTitleSuffixText(tab: QueryTab) {
  return tabTitleParts.value.get(tab.id)?.suffix ?? "";
}

function tabTitleText(tab: QueryTab) {
  return joinTabTitleParts({ base: tabTitleBase(tab), suffix: tabTitleSuffixText(tab) });
}

function tabConnectionLabel(tab: QueryTab) {
  // 连接已删除但页签被保留时，回退到原连接名，避免显示成裸 uuid。
  return formatConnectionDisplayName(connectionStore.getConfig(tab.connectionId), tab.detachedConnectionName || tab.connectionId);
}

function tabConnectionTargetLabel(tab: QueryTab) {
  const connection = connectionStore.getConfig(tab.connectionId);
  const host = connection?.host.trim();
  return connection && host ? `${host}:${connection.port}` : tab.detachedConnectionName || tab.connectionId;
}

function databaseTabGroupBaseLabel(tab: QueryTab) {
  if (connectionStore.getConfig(tab.connectionId)?.db_type === "redis") return tabConnectionLabel(tab);
  if (!tab.database) return tabConnectionLabel(tab);
  return [tab.database, ...(tab.catalog ? [tab.catalog] : [])].join(" · ");
}

function hierarchyDatabaseLabel(tab: QueryTab) {
  const connection = connectionStore.getConfig(tab.connectionId);
  if (connection?.db_type === "redis" && tab.database !== "") return redisDatabaseLabel(tab.database, connection.redis_database_aliases);
  return tab.database ? databaseTabGroupBaseLabel(tab) : tab.catalog || tabConnectionLabel(tab);
}

const databaseTabGroupIdentityDisplaysByLabel = computed(() => {
  const identitiesByLabel = new Map<string, Map<string, { connectionLabel: string; connectionTargetLabel: string }>>();
  for (const tab of visibleWorkspaceTabs.value) {
    const label = databaseTabGroupBaseLabel(tab);
    const identities = identitiesByLabel.get(label) ?? new Map<string, { connectionLabel: string; connectionTargetLabel: string }>();
    identities.set(databaseTabGroupKey(tab), {
      connectionLabel: tabConnectionLabel(tab),
      connectionTargetLabel: tabConnectionTargetLabel(tab),
    });
    identitiesByLabel.set(label, identities);
  }
  return identitiesByLabel;
});

/**
 * Sorts a section of this pane's tabs for display. With a group mode active,
 * tabs cluster by group key first; within a cluster (and entirely under
 * manual mode) the stored per-pane order wins unless another sort mode is set.
 */
function sortDisplayedTabs(tabs: QueryTab[]) {
  const sortMode = settingsStore.editorSettings.tabSortMode;
  const groupMode = settingsStore.editorSettings.tabGroupMode;
  const recentPositions = sortMode === "recent-desc" ? new Map(queryStore.recentTabIds.map((id, index) => [id, index])) : undefined;
  return tabs
    .map((tab, index) => ({ tab, index }))
    .sort((left, right) => {
      if (groupMode !== "none") {
        const group = compareTabGroupKeys(tabGroupKey(left.tab), tabGroupKey(right.tab));
        if (group) return group;
      }
      if (sortMode === "manual") return left.index - right.index;
      if (sortMode === "created-asc") {
        const created = (left.tab.createdAt ?? left.index) - (right.tab.createdAt ?? right.index);
        if (created) return created;
      } else if (recentPositions) {
        const recent = (recentPositions.get(right.tab.id) ?? -1) - (recentPositions.get(left.tab.id) ?? -1);
        if (recent) return recent;
      } else {
        const title = tabTitleText(left.tab).localeCompare(tabTitleText(right.tab), undefined, { sensitivity: "base", numeric: true });
        if (title) return title;
      }
      return left.index - right.index;
    })
    .map(({ tab }) => tab);
}

const sortedPinnedTabs = computed(() => sortDisplayedTabs(visibleWorkspaceTabs.value.filter((tab) => tab.pinned)));
const sortedRegularTabs = computed(() => sortDisplayedTabs(visibleWorkspaceTabs.value.filter((tab) => !tab.pinned)));

const collapsedTabGroups = ref<Set<string>>(new Set());
const collapsingTabGroups = ref<Set<string>>(new Set());
const tabGroupCollapseTimers = new Map<string, number>();
const TAB_GROUP_COLLAPSE_MS = 140;
const pendingTabScrollRestore = ref<{ fixed: number; regular: number } | null>(null);
const pendingExpandedTabGroupReveal = ref<string | null>(null);
const tabGroupPalette = ["#2563eb", "#d97706", "#7c3aed", "#059669", "#dc2626", "#0891b2", "#db2777", "#475569"];
const tabGroupEditorOpen = ref(false);
const editingTabGroupKey = ref("");
const editingTabGroupDefaultLabel = ref("");
const editingTabGroupName = ref("");
const editingTabGroupColor = ref("");
const editingTabGroupFallbackColor = ref(tabGroupPalette[0]!);

function tabGroupDefaultLabel(tab: QueryTab) {
  if (!tab.connectionId) return t(isConnectionlessPluginTab(tab) ? "tabs.pluginTabs" : "tabs.ungroupedTabs");
  const connection = connectionStore.getConfig(tab.connectionId);
  if (settingsStore.editorSettings.tabGroupMode === "sidebar") return tabConnectionLabel(tab);
  if (settingsStore.editorSettings.tabGroupMode === "connection") return formatConnectionDisplayName(connection, tab.connectionId);
  if (settingsStore.editorSettings.tabGroupMode === "database") {
    const baseLabel = databaseTabGroupBaseLabel(tab);
    const identityDisplays = databaseTabGroupIdentityDisplaysByLabel.value.get(baseLabel);
    if ((identityDisplays?.size ?? 0) <= 1) return baseLabel;
    const connectionLabel = tabConnectionLabel(tab);
    const sameNameDisplays = [...identityDisplays!.values()].filter((display) => display.connectionLabel === connectionLabel);
    if (sameNameDisplays.length <= 1) return `${baseLabel} · ${connectionLabel}`;
    const connectionTargetLabel = tabConnectionTargetLabel(tab);
    if (sameNameDisplays.filter((display) => display.connectionTargetLabel === connectionTargetLabel).length <= 1) return `${baseLabel} · ${connectionLabel} · ${connectionTargetLabel}`;
    return `${baseLabel} · ${connectionLabel} · ${connectionTargetLabel} · ${tab.connectionId}`;
  }
  return connection?.driver_label || connection?.driver_profile || connection?.db_type || tab.connectionId;
}

function tabGroupCustomizationKey(tab: QueryTab) {
  const mode = settingsStore.editorSettings.tabGroupMode === "sidebar" ? "connection" : settingsStore.editorSettings.tabGroupMode;
  return `${mode}:${tabGroupKey(tab)}`;
}

function tabGroupCustomization(tab: QueryTab) {
  return settingsStore.editorSettings.tabGroupCustomizations[tabGroupCustomizationKey(tab)];
}

function tabGroupLabel(tab: QueryTab) {
  return tabGroupCustomization(tab)?.name || tabGroupDefaultLabel(tab);
}

// Pinned and regular tabs form separate clusters even under the same key.
function tabGroupId(tab: QueryTab) {
  return `${tab.pinned ? "fixed" : "regular"}:${settingsStore.editorSettings.tabGroupMode}:${tabGroupKey(tab)}`;
}

function isGroupCollapsed(groupId: string) {
  return settingsStore.editorSettings.tabGroupMode !== "none" && collapsedTabGroups.value.has(groupId);
}

const activeTabGroupIds = computed(() => {
  const activeTab = visibleWorkspaceTabs.value.find((item) => isTabActive(item));
  if (!activeTab) return new Set<string>();
  if (settingsStore.editorSettings.tabGroupMode !== "sidebar") return new Set([tabGroupId(activeTab)]);
  const ids = new Set<string>();
  for (const section of stripSections.value) {
    const entry = section.entries.find((item) => item.kind === "tab" && item.tab.id === activeTab.id);
    if (entry?.kind === "tab") {
      entry.ancestorIds.forEach((id) => ids.add(id));
      ids.add(entry.groupId);
    }
  }
  return ids;
});

function isGroupActive(groupId: string) {
  return activeTabGroupIds.value.has(groupId);
}

function preserveTabScrollPosition() {
  pendingTabScrollRestore.value = {
    fixed: fixedTabsRowRef.value?.scrollLeft ?? 0,
    regular: regularTabsRowRef.value?.scrollLeft ?? 0,
  };
}

function restoreTabScrollPosition(position: { fixed: number; regular: number }) {
  if (fixedTabsRowRef.value) fixedTabsRowRef.value.scrollLeft = position.fixed;
  if (regularTabsRowRef.value) regularTabsRowRef.value.scrollLeft = position.regular;
}

function revealExpandedTabGroupStartIfHidden(groupId: string) {
  if (pendingExpandedTabGroupReveal.value !== groupId) return;
  pendingExpandedTabGroupReveal.value = null;
  if (isWrapLayout.value || isVerticalLayout.value) return;

  const entries = Array.from(tabsContainerRef.value?.querySelectorAll<HTMLElement>(".tab-group-entry[data-tab-group-id]") ?? []).filter((entry) => entry.dataset.tabGroupId === groupId && !entry.classList.contains("tab-group-entry--collapsed"));
  const pills = entries.map((entry) => entry.querySelector<HTMLElement>(".tab-group-tab")).filter((pill): pill is HTMLElement => !!pill);
  const firstPill = pills[0];
  if (!firstPill) return;

  const scrollContainer = hasHorizontalFixedRows.value ? firstPill.closest<HTMLElement>(".tab-section--horizontal") : tabsContainerRef.value;
  if (!scrollContainer) return;
  const viewport = scrollContainer.getBoundingClientRect();
  const firstRect = firstPill.getBoundingClientRect();
  const viewportPadding = 4;
  const scrollRight = firstRect.right - (viewport.right - viewportPadding);
  const scrollLeft = firstRect.left - (viewport.left + viewportPadding);
  const scrollDelta = scrollRight > 0 ? scrollRight : scrollLeft < 0 ? scrollLeft : 0;
  if (scrollDelta === 0) return;

  scrollContainer.scrollBy({ left: scrollDelta, behavior: tabScrollBehavior.value });
}

function captureExpandedTabGroupWidths(groupIds: Set<string>) {
  if (isWrapLayout.value || isVerticalLayout.value) return;
  tabsContainerRef.value?.querySelectorAll<HTMLElement>(".tab-group-entry[data-tab-group-id]").forEach((entry) => {
    const groupId = entry.dataset.tabGroupId;
    if (!groupId || !groupIds.has(groupId) || entry.classList.contains("tab-group-entry--collapsed")) return;
    const width = entry.getBoundingClientRect().width;
    if (width <= 0) return;
    entry.style.setProperty("--tab-group-entry-expanded-width", String(width) + "px");
  });
}

function cancelTabGroupCollapse(groupId: string) {
  const timer = tabGroupCollapseTimers.get(groupId);
  if (timer !== undefined) window.clearTimeout(timer);
  tabGroupCollapseTimers.delete(groupId);
  if (!collapsingTabGroups.value.has(groupId)) return;
  const next = new Set(collapsingTabGroups.value);
  next.delete(groupId);
  collapsingTabGroups.value = next;
}

function beginTabGroupCollapse(groupIds: Set<string>) {
  if (isWrapLayout.value) {
    collapsedTabGroups.value = new Set([...collapsedTabGroups.value, ...groupIds]);
    nextTick(refreshHorizontalTabOverflow);
    return;
  }

  const pending = [...groupIds].filter((groupId) => !collapsedTabGroups.value.has(groupId) && !collapsingTabGroups.value.has(groupId));
  if (!pending.length) return;
  captureExpandedTabGroupWidths(new Set(pending));
  collapsingTabGroups.value = new Set([...collapsingTabGroups.value, ...pending]);
  collapsedTabGroups.value = new Set([...collapsedTabGroups.value, ...pending]);
  pending.forEach((groupId) => {
    tabGroupCollapseTimers.set(
      groupId,
      window.setTimeout(() => {
        tabGroupCollapseTimers.delete(groupId);
        const collapsing = new Set(collapsingTabGroups.value);
        collapsing.delete(groupId);
        collapsingTabGroups.value = collapsing;
        nextTick(refreshHorizontalTabOverflow);
      }, TAB_GROUP_COLLAPSE_MS),
    );
  });
}

function refreshHorizontalTabOverflow() {
  updateScrollButtons();
  fixedTabsScroll.updateScrollButtons();
  regularTabsScroll.updateScrollButtons();
  tabLayoutRevision.value += 1;
}

function handleTabGroupTransitionEnd(event: TransitionEvent) {
  if (event.propertyName !== "max-width") return;
  const entry = event.currentTarget as HTMLElement;
  if (!entry.classList.contains("tab-group-entry--collapsed")) {
    entry.style.removeProperty("--tab-group-entry-expanded-width");
    const groupId = entry.dataset.tabGroupId;
    if (groupId) revealExpandedTabGroupStartIfHidden(groupId);
  }
  refreshHorizontalTabOverflow();
}

function toggleTabGroupById(groupId: string) {
  preserveTabScrollPosition();
  if (collapsingTabGroups.value.has(groupId)) {
    cancelTabGroupCollapse(groupId);
  }
  const next = new Set(collapsedTabGroups.value);
  if (next.has(groupId)) {
    pendingExpandedTabGroupReveal.value = !isWrapLayout.value && !isVerticalLayout.value ? groupId : null;
    next.delete(groupId);
    collapsedTabGroups.value = next;
    nextTick(refreshHorizontalTabOverflow);
    return;
  }
  if (pendingExpandedTabGroupReveal.value === groupId) pendingExpandedTabGroupReveal.value = null;
  beginTabGroupCollapse(new Set([groupId]));
}

function tabGroupIdsInPane() {
  if (settingsStore.editorSettings.tabGroupMode === "none") return [];
  if (settingsStore.editorSettings.tabGroupMode === "sidebar") {
    return [...new Set(stripSections.value.flatMap((section) => section.entries.filter((entry) => entry.kind === "header").map((entry) => entry.groupId)))];
  }
  return [...new Set(visibleWorkspaceTabs.value.map((tab) => tabGroupId(tab)))];
}

function collapseAllTabGroups() {
  preserveTabScrollPosition();
  beginTabGroupCollapse(new Set(tabGroupIdsInPane()));
}

function expandAllTabGroups() {
  preserveTabScrollPosition();
  [...tabGroupCollapseTimers.keys()].forEach(cancelTabGroupCollapse);
  collapsedTabGroups.value = new Set();
  nextTick(refreshHorizontalTabOverflow);
}

function expandTabGroupForTab(tabId: string | null) {
  if (!tabId || settingsStore.editorSettings.tabGroupMode === "none") return;
  const tab = queryStore.tabs.find((item) => item.id === tabId);
  if (!tab) return;
  const groupIds = settingsStore.editorSettings.tabGroupMode === "sidebar" ? stripSections.value.flatMap((section) => section.entries.filter((entry) => entry.kind === "tab" && entry.tab.id === tabId).flatMap((entry) => [entry.groupId, ...entry.ancestorIds])) : [tabGroupId(tab)];
  groupIds.forEach((groupId) => cancelTabGroupCollapse(groupId));
  const hidden = groupIds.filter((groupId) => collapsedTabGroups.value.has(groupId));
  if (!hidden.length) return;
  const next = new Set(collapsedTabGroups.value);
  hidden.forEach((groupId) => next.delete(groupId));
  collapsedTabGroups.value = next;
}

function defaultTabGroupColor(tab: QueryTab) {
  const connectionGroupColor = settingsStore.editorSettings.tabGroupMode === "connection" && settingsStore.editorSettings.colorizeConnectionTabs ? tabConnectionColor(tab.connectionId) : undefined;
  let hash = 0;
  for (const character of tabGroupKey(tab)) hash = (hash * 31 + character.codePointAt(0)!) | 0;
  return connectionGroupColor || tabGroupPalette[Math.abs(hash) % tabGroupPalette.length]!;
}

function resolvedTabGroupColor(tab: QueryTab) {
  return tabGroupCustomization(tab)?.color || defaultTabGroupColor(tab);
}

function groupColorStyle(color: string): CSSProperties {
  return {
    "--tab-group-color": color,
    "--tab-group-soft": hexToRgba(color, 0.12),
  } as CSSProperties;
}

function tabGroupStyle(tab: QueryTab): CSSProperties {
  return groupColorStyle(resolvedTabGroupColor(tab));
}

function tabGroupStyleForEntry(entry: Extract<StripEntry, { kind: "header" }>): CSSProperties {
  if (entry.level === "connection") return tabGroupStyle(entry.tab);
  return tabGroupStyleForGroupId(entry.groupId);
}

function tabGroupStyleForGroupId(groupId: string): CSSProperties {
  let hash = 0;
  for (const character of groupId) hash = (hash * 31 + character.codePointAt(0)!) | 0;
  return groupColorStyle(tabGroupPalette[Math.abs(hash) % tabGroupPalette.length]!);
}

function tabGroupStyleForTabEntry(entry: Extract<StripEntry, { kind: "tab" }>): CSSProperties {
  return settingsStore.editorSettings.tabGroupMode === "sidebar" ? tabGroupStyleForGroupId(entry.groupId) : tabGroupStyle(entry.tab);
}

function tabGroupHeaderDepthStyle(entry: Extract<StripEntry, { kind: "header" }>): CSSProperties | undefined {
  if (!isVerticalLayout.value || isTabBarCollapsed.value || settingsStore.editorSettings.tabGroupMode !== "sidebar") return undefined;
  return {
    "--tab-group-depth-offset": `${entry.depth * 0.75}rem`,
    ...tabGroupTreeRowStyle(entry),
  } as CSSProperties;
}

function tabGroupTreeRowStyle(entry: StripEntry): CSSProperties | undefined {
  if (!showTabTreeGuides.value) return undefined;
  const parentColor = resolvedTabGroupColor(entry.tab);
  const childColor = entry.kind === "header" && entry.level === "connection" ? parentColor : tabGroupPalette[Math.abs([...entry.groupId].reduce((hash, character) => (hash * 31 + character.codePointAt(0)!) | 0, 0)) % tabGroupPalette.length]!;
  return {
    "--tab-tree-guide-base-x": entry.kind === "header" ? "calc(var(--tab-group-root-rail-x) - var(--tab-group-header-inset))" : "var(--tab-group-root-rail-x)",
    "--tab-tree-guide-child-x": entry.kind === "header" ? `calc(var(--tab-group-root-rail-x) - var(--tab-group-header-inset) + ${entry.depth * 0.75}rem)` : `calc(var(--tab-group-tab-inset) + ${entry.depth * 0.5}rem)`,
    "--tab-tree-parent-color": parentColor,
    "--tab-tree-child-color": childColor,
    ...(entry.kind === "header" ? tabGroupStyleForEntry(entry) : tabGroupStyleForTabEntry(entry)),
  } as CSSProperties;
}

function tabGroupTabDepthStyle(entry: Extract<StripEntry, { kind: "tab" }>): CSSProperties | undefined {
  if (!isVerticalLayout.value || isTabBarCollapsed.value || settingsStore.editorSettings.tabGroupMode !== "sidebar") return undefined;
  return {
    "--tab-group-depth-offset": `${entry.depth * 0.75}rem`,
    "--tab-group-vertical-depth-offset": `${entry.depth * 0.5}rem`,
  } as CSSProperties;
}

function isEntryHidden(entry: StripEntry) {
  if (tabSearchQuery.value.trim() || settingsStore.editorSettings.tabGroupMode === "none") return false;
  // Two-row flat modes have no collapsible header left in the strip (the group
  // header lives on the rail), so a stale collapsed id must not hide pills.
  if (isTwoRowLayout.value && settingsStore.editorSettings.tabGroupMode !== "sidebar") return false;
  const ids = entry.kind === "header" ? entry.ancestorIds : [...entry.ancestorIds, entry.groupId];
  return ids.some((id) => collapsedTabGroups.value.has(id));
}

const tabGroupEditorPreviewStyle = computed(() => groupColorStyle(editingTabGroupColor.value || editingTabGroupFallbackColor.value));
const editingTabGroupHasCustomization = computed(() => {
  const customization = settingsStore.editorSettings.tabGroupCustomizations[editingTabGroupKey.value];
  return !!(customization?.name || customization?.color);
});

function openTabGroupEditor(tab: QueryTab) {
  const customization = tabGroupCustomization(tab);
  editingTabGroupKey.value = tabGroupCustomizationKey(tab);
  editingTabGroupDefaultLabel.value = tabGroupDefaultLabel(tab);
  editingTabGroupName.value = customization?.name || "";
  editingTabGroupColor.value = customization?.color || "";
  editingTabGroupFallbackColor.value = defaultTabGroupColor(tab);
  tabGroupEditorOpen.value = true;
  nextTick(() => document.querySelector<HTMLInputElement>("[data-tab-group-name-input]")?.focus());
}

async function persistTabGroupCustomization(name: string, color: string) {
  if (!editingTabGroupKey.value) return false;
  const customizations = { ...settingsStore.editorSettings.tabGroupCustomizations };
  const normalizedName = name.trim();
  if (normalizedName || color) customizations[editingTabGroupKey.value] = { ...(normalizedName ? { name: normalizedName } : {}), ...(color ? { color } : {}) };
  else delete customizations[editingTabGroupKey.value];
  try {
    await settingsStore.updateEditorSettingsAndPersist({ tabGroupCustomizations: customizations });
    return true;
  } catch (error) {
    toast(t("tabs.settingsSaveFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
    return false;
  }
}

async function saveTabGroupCustomization() {
  if (await persistTabGroupCustomization(editingTabGroupName.value, editingTabGroupColor.value)) tabGroupEditorOpen.value = false;
}

function updateCustomTabGroupColor(event: Event) {
  editingTabGroupColor.value = (event.target as HTMLInputElement).value;
}

async function resetTabGroupCustomization(tab?: QueryTab) {
  if (tab) editingTabGroupKey.value = tabGroupCustomizationKey(tab);
  if ((await persistTabGroupCustomization("", "")) && !tab) tabGroupEditorOpen.value = false;
}

/**
 * The semantic cluster as displayed in THIS pane's strip: same group key,
 * same pinned section. Closing a cluster is a destructive, bar-local action —
 * the same-key cluster in another pane is left untouched, while profile edits
 * (rename/color/reset) keep their global reach.
 */
function tabsInSemanticGroup(tab: QueryTab) {
  if (settingsStore.editorSettings.tabGroupMode === "none") return [];
  const groupKey = tabGroupKey(tab);
  const pinned = Boolean(tab.pinned);
  return visibleWorkspaceTabs.value.filter((item) => Boolean(item.pinned) === pinned && tabGroupKey(item) === groupKey);
}

function isTabInDisplayedGroup(tab: QueryTab): boolean {
  const mode = settingsStore.editorSettings.tabGroupMode;
  if (mode === "none") return false;
  // Connectionless tabs render standalone outside the sidebar tree unless
  // two-row mode gives them a rail pill ("Ungrouped" / "Plugins").
  if (mode === "sidebar" && !isTwoRowLayout.value && !tab.connectionId) return false;
  return true;
}

/**
 * The immediate displayed group containing `tab` within THIS pane and its
 * pinned/regular section. In sidebar mode, connected tabs sit directly under
 * their database branch; all other modes match `tabsInSemanticGroup`.
 */
function tabsInTabGroup(tab: QueryTab): QueryTab[] {
  if (!isTabInDisplayedGroup(tab)) return [];
  if (settingsStore.editorSettings.tabGroupMode === "sidebar" && tab.connectionId) {
    const pinned = Boolean(tab.pinned);
    const dbKey = sidebarDatabaseTabGroupKey(tab);
    return visibleWorkspaceTabs.value.filter((item) => Boolean(item.pinned) === pinned && Boolean(item.connectionId) && sidebarDatabaseTabGroupKey(item) === dbKey);
  }
  return tabsInSemanticGroup(tab);
}

function otherTabsInTabGroup(tab: QueryTab): QueryTab[] {
  return tabsInTabGroup(tab).filter((item) => item.id !== tab.id);
}

function tabsInHeaderGroup(entry: Extract<StripEntry, { kind: "header" }>): QueryTab[] {
  if (settingsStore.editorSettings.tabGroupMode === "sidebar") {
    // Two-row sidebar detail headers merge pinned and regular tabs of the
    // selected connection; single-row/vertical strips keep sections separate.
    const matchesSection = (item: QueryTab) => (isTwoRowLayout.value ? true : Boolean(item.pinned) === Boolean(entry.pinned));
    if (entry.level === "connection") {
      return visibleWorkspaceTabs.value.filter((item) => matchesSection(item) && item.connectionId === entry.tab.connectionId);
    }
    const dbKey = sidebarDatabaseTabGroupKey(entry.tab);
    return visibleWorkspaceTabs.value.filter((item) => matchesSection(item) && Boolean(item.connectionId) && sidebarDatabaseTabGroupKey(item) === dbKey);
  }
  return tabsInSemanticGroup(entry.tab);
}

function otherTabIdsOutsideGroup(keptTabIds: readonly string[], scope: { pinnedSection?: boolean } = {}): string[] {
  const kept = new Set(keptTabIds);
  return visibleWorkspaceTabs.value
    .filter((item) => {
      if (kept.has(item.id)) return false;
      // Single-row/vertical headers live inside either the pinned or regular
      // section and stay scoped to that section. Two-row rail/detail headers
      // have no split pinned rail, so they protect pinned tabs in other groups.
      if (scope.pinnedSection !== undefined) return Boolean(item.pinned) === scope.pinnedSection;
      return !item.pinned;
    })
    .map((item) => item.id);
}

/**
 * Closes this pane's cluster of the tab's group. The store's batch close
 * prunes the pane if the removal empties it, so the pane invariant (panes
 * never die with their tabs inside) is preserved.
 */
function closeTabGroup(tab: QueryTab) {
  const tabsToClose = tabsInTabGroup(tab).map((item) => item.id);
  if (tabsToClose.length === 0) return;
  const finalActiveTabId = queryStore.activeTabId && !tabsToClose.includes(queryStore.activeTabId) ? queryStore.activeTabId : (queryStore.tabs.find((item) => !tabsToClose.includes(item.id))?.id ?? null);
  queryStore.closeTabsByIds(tabsToClose, finalActiveTabId);
}

function closeOtherTabsInTabGroup(tab: QueryTab) {
  const tabsToClose = otherTabsInTabGroup(tab).map((item) => item.id);
  if (tabsToClose.length === 0) return;
  const finalActiveTabId = queryStore.activeTabId && !tabsToClose.includes(queryStore.activeTabId) ? queryStore.activeTabId : tab.id;
  queryStore.closeTabsByIds(tabsToClose, finalActiveTabId);
}

function closeOtherTabGroups(keptTabIds: readonly string[], otherTabIds: readonly string[], preferredGroupKey?: string) {
  const uniqueIds = [...new Set(otherTabIds)];
  if (!uniqueIds.length) return;
  const closing = new Set(uniqueIds);
  let finalActiveTabId: string | null = null;
  if (queryStore.activeTabId && !closing.has(queryStore.activeTabId)) {
    finalActiveTabId = queryStore.activeTabId;
  } else {
    const remembered = preferredGroupKey !== undefined ? twoRowGroupActiveTabs.get(preferredGroupKey) : undefined;
    const preferredCandidates = [remembered, props.activeTabId, ...keptTabIds];
    finalActiveTabId = preferredCandidates.find((id): id is string => !!id && !closing.has(id) && visibleWorkspaceTabs.value.some((item) => item.id === id)) ?? queryStore.tabs.find((item) => !closing.has(item.id))?.id ?? null;
  }
  queryStore.closeTabsByIds(uniqueIds, finalActiveTabId);
}

function closeTabsByIds(tabIds: string[]) {
  const uniqueIds = [...new Set(tabIds)];
  if (!uniqueIds.length) return;
  const finalActiveTabId = queryStore.activeTabId && !uniqueIds.includes(queryStore.activeTabId) ? queryStore.activeTabId : (queryStore.tabs.find((item) => !uniqueIds.includes(item.id))?.id ?? null);
  queryStore.closeTabsByIds(uniqueIds, finalActiveTabId);
}

const tabOrganizationItems = computed(() => [
  ...tabPlacementItems.value.map((item, index) => ({ ...item, value: `placement:${item.value}`, icon: { top: PanelTop, bottom: PanelBottom, left: PanelLeft, right: PanelRight }[item.value], groupLabel: index === 0 ? t("settings.tabPlacement") : undefined })),
  ...tabGroupItems.value.map((item, index) => ({
    ...item,
    value: `group:${item.value}`,
    icon: { none: Ungroup, "database-type": Database, database: Database, connection: Server, sidebar: Server }[item.value],
    separatorBefore: index === 0,
    groupLabel: index === 0 ? t("settings.tabGroup") : undefined,
  })),
  ...tabGroupRowsItems.value.map((item, index) => ({
    ...item,
    value: `rows:${item.value}`,
    icon: { single: Ungroup, "two-row": Rows2 }[item.value],
    separatorBefore: index === 0,
    groupLabel: index === 0 ? t("settings.tabGroupRows") : undefined,
  })),
  ...tabSortItems.value.map((item, index) => ({ ...item, value: `sort:${item.value}`, icon: { manual: ListOrdered, "created-asc": Clock3, "recent-desc": Clock3, "title-asc": ArrowDownAZ }[item.value], separatorBefore: index === 0, groupLabel: index === 0 ? t("settings.tabSort") : undefined })),
  ...tabMaxWidthItems.value.map((item, index) => ({ ...item, value: `maxwidth:${item.value}`, icon: item.value === 0 ? Maximize2 : FoldHorizontal, separatorBefore: index === 0, groupLabel: index === 0 ? t("settings.tabMaxWidth") : undefined })),
]);
const selectedTabOrganizationItems = computed(() => [
  `placement:${settingsStore.editorSettings.tabPlacement}`,
  `group:${settingsStore.editorSettings.tabGroupMode}`,
  `rows:${settingsStore.editorSettings.tabGroupRows}`,
  `sort:${settingsStore.editorSettings.tabSortMode}`,
  `maxwidth:${settingsStore.editorSettings.tabMaxWidth}`,
]);

function selectTabOrganizationItem(value: string) {
  const [section, option] = value.split(":");
  if (!option) return;
  if (section === "placement") updateTabPlacement(option);
  else if (section === "group") updateTabGroupMode(option);
  else if (section === "rows") updateTabGroupRows(option);
  else if (section === "sort") updateTabSortMode(option);
  else if (section === "maxwidth") updateTabMaxWidth(Number(option));
}

function getTabGroupWindowMenuItems(tabIds: readonly string[]): ContextMenuItem[] {
  const tabs = [...new Set(tabIds)].map((id) => visibleWorkspaceTabs.value.find((tab) => tab.id === id)).filter((tab): tab is QueryTab => !!tab);
  const enabled = !!props.canDetachTabs && !!tabWindowTransfer && tabs.length > 0 && tabs.every(canSerializeOpenTab);
  return [
    { label: t("contextMenu.openTabGroupInNewWindow"), action: () => void tabWindowTransfer?.openTabsInNewWindow(tabs), icon: ExternalLink, visible: enabled },
    {
      label: t("contextMenu.moveTabGroupToAnotherWindow"),
      icon: ExternalLink,
      visible: enabled && !!tabWindowTransfer?.otherTabWindows.value.length,
      children: tabWindowTransfer?.otherTabWindows.value.map((window) => ({
        label: tabWindowTransfer.tabWindowTargetLabel(window),
        action: () => void tabWindowTransfer.moveTabsToWindow(tabs, window.label),
      })),
    },
    { label: "", separator: true, visible: enabled },
  ];
}

function getTabGroupMenuItems(tab: QueryTab): ContextMenuItem[] {
  const customization = tabGroupCustomization(tab);
  const groupTabIds = tabsInSemanticGroup(tab).map((member) => member.id);
  const otherTabIds = otherTabIdsOutsideGroup(groupTabIds, { pinnedSection: Boolean(tab.pinned) });
  return [
    ...getTabGroupWindowMenuItems(groupTabIds),
    {
      label: t("contextMenu.editTabGroup"),
      action: () => openTabGroupEditor(tab),
      icon: Pencil,
    },
    {
      label: t("contextMenu.resetTabGroup"),
      action: () => resetTabGroupCustomization(tab),
      icon: RotateCcw,
      visible: !!(customization?.name || customization?.color),
    },
    { label: "", separator: true },
    {
      label: t("contextMenu.collapseAll"),
      action: collapseAllTabGroups,
      icon: ChevronsDownUp,
      visible: settingsStore.editorSettings.tabGroupMode !== "none",
    },
    {
      label: t("contextMenu.expandAll"),
      action: expandAllTabGroups,
      icon: ChevronsUpDown,
      visible: settingsStore.editorSettings.tabGroupMode !== "none",
    },
    { label: "", separator: true },
    {
      label: t("contextMenu.closeOtherTabGroups"),
      action: () => closeOtherTabGroups(groupTabIds, otherTabIds),
      disabled: otherTabIds.length === 0,
      icon: X,
    },
    {
      label: t("contextMenu.closeTabGroup"),
      action: () => closeTabGroup(tab),
      icon: X,
      variant: "destructive",
    },
  ];
}

function getTabGroupHeaderMenuItems(entry: Extract<StripEntry, { kind: "header" }>): ContextMenuItem[] {
  if (settingsStore.editorSettings.tabGroupMode !== "sidebar") return getTabGroupMenuItems(entry.tab);
  const customization = tabGroupCustomization(entry.tab);
  const groupTabIds = tabsInHeaderGroup(entry).map((member) => member.id);
  const otherTabIds = otherTabIdsOutsideGroup(groupTabIds, isTwoRowLayout.value ? {} : { pinnedSection: Boolean(entry.pinned) });
  const customizationItems: ContextMenuItem[] =
    entry.level === "connection"
      ? [
          { label: t("contextMenu.editTabGroup"), action: () => openTabGroupEditor(entry.tab), icon: Pencil },
          { label: t("contextMenu.resetTabGroup"), action: () => resetTabGroupCustomization(entry.tab), icon: RotateCcw, visible: !!(customization?.name || customization?.color) },
          { label: "", separator: true },
        ]
      : [];
  return [
    ...getTabGroupWindowMenuItems(entry.tabIds),
    ...customizationItems,
    { label: t("contextMenu.collapseAll"), action: collapseAllTabGroups, icon: ChevronsDownUp },
    { label: t("contextMenu.expandAll"), action: () => expandAllTabGroups(), icon: ChevronsUpDown },
    { label: "", separator: true },
    {
      label: t("contextMenu.closeOtherTabGroups"),
      action: () => closeOtherTabGroups(groupTabIds, otherTabIds),
      disabled: otherTabIds.length === 0,
      icon: X,
    },
    { label: t("contextMenu.closeTabGroup"), action: () => closeTabsByIds(entry.tabIds), icon: X, variant: "destructive" },
  ];
}

async function openTabGroupContextMenu(event: MouseEvent, open: (event: MouseEvent) => void) {
  event.preventDefault();
  event.stopPropagation();
  document.getSelection()?.removeAllRanges();
  await tabWindowTransfer?.refreshOtherTabWindows();
  await nextTick();
  open(event);
}

type StripEntry =
  | {
      kind: "header";
      key: string;
      tab: QueryTab;
      groupId: string;
      pinned: boolean;
      count: number;
      label: string;
      level: "connection" | "database";
      depth: number;
      tabIds: string[];
      ancestorIds: string[];
      treeGuides?: TabGroupTreeGuide[];
    }
  | {
      kind: "tab";
      key: string;
      tab: QueryTab;
      groupId: string;
      depth: number;
      ancestorIds: string[];
      groupFirst: boolean;
      groupLast: boolean;
      grouping: boolean;
      treeGuides?: TabGroupTreeGuide[];
    };

/**
 * Flattens the strip's two sections (pinned, then regular) into render
 * entries: a group header before each semantic cluster, then that cluster's
 * pills. Collapsed pills remain mounted so their visibility can animate.
 */
function tabMatchesSearch(tab: QueryTab, query: string) {
  const title = tabTitleText(tab).toLocaleLowerCase();
  return title.includes(query) || tab.title.toLocaleLowerCase().includes(query);
}

/**
 * The strips apply the vertical toolbar search box: sections filter by title
 * before clustering. The overflow popover's query (tabOverflowSearchQuery) is
 * scoped to the popover list and deliberately does not reach the strip.
 */
const filteredPinnedTabs = computed(() => {
  const query = tabSearchQuery.value.trim().toLocaleLowerCase();
  return query ? sortedPinnedTabs.value.filter((tab) => tabMatchesSearch(tab, query)) : sortedPinnedTabs.value;
});
const filteredRegularTabs = computed(() => {
  const query = tabSearchQuery.value.trim().toLocaleLowerCase();
  return query ? sortedRegularTabs.value.filter((tab) => tabMatchesSearch(tab, query)) : sortedRegularTabs.value;
});

function buildStripEntries(section: QueryTab[], pinned: boolean): StripEntry[] {
  if (settingsStore.editorSettings.tabGroupMode === "sidebar") {
    const connectionlessEntries: StripEntry[] = section.filter((tab) => !tab.connectionId).map((tab) => ({ kind: "tab", key: tab.id, tab, groupId: "", depth: 0, ancestorIds: [], groupFirst: false, groupLast: false, grouping: false }));
    const hierarchyEntries = buildConnectionDatabaseTabGroupStripEntries(
      section.filter((tab) => tab.connectionId),
      pinned,
    ).map((entry): StripEntry => {
      if (entry.kind === "tab") return entry;
      const label = entry.level === "connection" ? tabGroupLabel(entry.tab) : hierarchyDatabaseLabel(entry.tab);
      return { ...entry, label };
    });
    return [...connectionlessEntries, ...hierarchyEntries];
  }
  const entries: StripEntry[] = [];
  const grouping = settingsStore.editorSettings.tabGroupMode !== "none";
  const groupKeys = grouping ? section.map(tabGroupKey) : [];
  const groupCounts = new Map<string, number>();
  for (const groupKey of groupKeys) {
    groupCounts.set(groupKey, (groupCounts.get(groupKey) ?? 0) + 1);
  }
  section.forEach((tab, index) => {
    const groupKey = groupKeys[index];
    const first = grouping && (index === 0 || groupKeys[index - 1] !== groupKey);
    const last = grouping && (index === section.length - 1 || groupKeys[index + 1] !== groupKey);
    if (first) {
      const groupId = tabGroupId(tab);
      entries.push({ kind: "header", key: `header:${groupId}`, tab, groupId, pinned, count: groupCounts.get(groupKey!) ?? 0, label: tabGroupLabel(tab), level: "connection", depth: 0, tabIds: section.filter((item) => tabGroupKey(item) === groupKey).map((item) => item.id), ancestorIds: [] });
    }
    entries.push({ kind: "tab", key: tab.id, tab, groupId: grouping ? tabGroupId(tab) : "", depth: 0, ancestorIds: grouping ? [tabGroupId(tab)] : [], groupFirst: first, groupLast: last, grouping });
  });
  return entries;
}

const pinnedStripEntries = computed(() => buildStripEntries(filteredPinnedTabs.value, true));
const regularStripEntries = computed(() => buildStripEntries(filteredRegularTabs.value, false));

interface TwoRowGroupItem {
  key: string;
  label: string;
  count: number;
  /** Representative tab, used for group customization and icon lookups. */
  tab: QueryTab;
  tabIds: string[];
  colorStyle: CSSProperties;
}

/**
 * The rail's groups: the semantic cluster each tab belongs to, in the strip's
 * display order. Pinned and regular members share a cluster here — the master
 * rail has no fixed/regular split; pinned pills keep their marker in the
 * detail row instead.
 */
const twoRowGroupItems = computed<TwoRowGroupItem[]>(() => {
  if (!isTwoRowLayout.value) return [];
  const groups = new Map<string, QueryTab[]>();
  for (const tab of [...filteredPinnedTabs.value, ...filteredRegularTabs.value]) {
    const key = tabGroupKey(tab);
    const bucket = groups.get(key);
    if (bucket) bucket.push(tab);
    else groups.set(key, [tab]);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => compareTabGroupKeys(left, right))
    .map(([key, tabs]) => {
      const tab = tabs[0]!;
      return {
        key,
        label: tabGroupLabel(tab) || (tabs.length === 1 ? tabTitleText(tab) : t("tabs.ungroupedTabs")),
        count: tabs.length,
        tab,
        tabIds: tabs.map((item) => item.id),
        colorStyle: tabGroupStyle(tab),
      };
    });
});

// The group last picked on the rail. Kept as the fallback while a special
// page (Settings, Driver Manager…) owns the active slot and no group does.
const twoRowFocusedGroupKey = ref<string | null>(null);
// The last active tab of each group, so re-selecting a group restores it.
const twoRowGroupActiveTabs = new Map<string, string>();
const twoRowRailRef = ref<HTMLElement | null>(null);
// Same wheel handling as the tab strip below: onTabsWheel maps the dominant
// axis onto scrollLeft, so a vertical mouse wheel (Windows) scrolls the rail
// horizontally instead of being swallowed by onHorizontalTabWheel. The scroll
// state also drives the rail's own drag scrollbar and edge fades.
const {
  hasTabOverflow: railHasOverflow,
  scrollThumbLeftPercent: railScrollThumbLeftPercent,
  scrollThumbWidthPercent: railScrollThumbWidthPercent,
  isScrollbarDragging: railIsScrollbarDragging,
  updateScrollButtons: updateRailScroll,
  onTabsWheel: onRailWheel,
  startScrollbarDrag: startRailScrollbarDrag,
} = useTabScroll(twoRowRailRef);
const railCanScrollStart = computed(() => railScrollThumbLeftPercent.value > 0.5);
const railCanScrollEnd = computed(() => railScrollThumbLeftPercent.value + railScrollThumbWidthPercent.value < 99.5);
const railScrollbarThumbStyle = computed<CSSProperties>(() => ({
  insetInlineStart: `${railScrollThumbLeftPercent.value}%`,
  width: `${railScrollThumbWidthPercent.value}%`,
}));

const twoRowSelectedKey = computed<string | null>(() => {
  const items = twoRowGroupItems.value;
  if (!items.length) return null;
  const activeTab = visibleWorkspaceTabs.value.find((tab) => isTabActive(tab));
  if (activeTab) {
    const key = tabGroupKey(activeTab);
    if (items.some((item) => item.key === key)) return key;
  }
  if (twoRowFocusedGroupKey.value !== null && items.some((item) => item.key === twoRowFocusedGroupKey.value)) return twoRowFocusedGroupKey.value;
  return items[0]!.key;
});
const twoRowSelectedTabCount = computed(() => twoRowGroupItems.value.find((group) => group.key === twoRowSelectedKey.value)?.count ?? 0);

type SpecialPageSurface = "pluginCenter" | "settings" | "driverStore";

/**
 * App-level surfaces pinned to the right end of the group rail. They are
 * contexts on par with the groups — not tabs inside one — so the detail row
 * no longer spends width on them.
 */
const railSpecialPageItems = computed<{ surface: SpecialPageSurface; label: string; icon: Component; iconClass: string; active: boolean; badge: number }[]>(() => {
  if (!isTwoRowLayout.value || !showSpecialPageTabs.value) return [];
  const pages = props.specialPageTabs;
  if (!pages) return [];
  const items: { surface: SpecialPageSurface; label: string; icon: Component; iconClass: string; active: boolean; badge: number }[] = [];
  if (pages.pluginCenterOpen) items.push({ surface: "pluginCenter", label: t("toolbar.pluginCenter"), icon: PlugZap, iconClass: "text-violet-600 dark:text-violet-400", active: !!pages.pluginCenterActive, badge: 0 });
  if (pages.settingsOpen) items.push({ surface: "settings", label: t("settings.title"), icon: Settings, iconClass: "text-sky-600 dark:text-sky-400", active: !!pages.settingsActive, badge: 0 });
  if (pages.driverStoreOpen) items.push({ surface: "driverStore", label: t("toolbar.driverManager"), icon: Package, iconClass: "text-amber-600 dark:text-amber-400", active: !!pages.driverStoreActive, badge: pages.driverUpdateCount ?? 0 });
  return items;
});

function activateSpecialPage(surface: SpecialPageSurface) {
  if (surface === "settings") emit("activate-settings");
  else if (surface === "driverStore") emit("activate-driver-store");
  else emit("activate-plugin-center");
}

function closeSpecialPage(surface: SpecialPageSurface) {
  if (surface === "settings") emit("close-settings");
  else if (surface === "driverStore") emit("close-driver-store");
  else emit("close-plugin-center");
}

function onSidebarConnectionClick(event: Event) {
  if (!isTwoRowLayout.value || queryStore.focusedGroupId !== props.groupId || specialPageActive.value) return;
  const mode = settingsStore.editorSettings.tabGroupMode;
  if (mode !== "connection" && mode !== "sidebar") return;
  const connectionId = (event as CustomEvent<string>).detail;
  const group = twoRowGroupItems.value.find((item) => item.key === connectionId);
  if (group) selectTwoRowGroup(group);
}

function selectTwoRowGroup(group: TwoRowGroupItem) {
  if (twoRowSelectedKey.value === group.key && !specialPageActive.value) return;
  twoRowFocusedGroupKey.value = group.key;
  const remembered = twoRowGroupActiveTabs.get(group.key);
  const targetId = remembered && group.tabIds.includes(remembered) ? remembered : group.tabIds[0];
  if (targetId) activateTab(targetId);
}

/**
 * The detail row: only the selected group's tabs. In sidebar mode the
 * database-level headers stay (their group collapse still works); the
 * connection header lives on the rail, so entries drop that ancestor level.
 */
const twoRowTabEntries = computed<StripEntry[]>(() => {
  const selected = twoRowSelectedKey.value;
  if (selected === null) return [];
  const merged = [...filteredPinnedTabs.value, ...filteredRegularTabs.value];
  const groupTabs = merged.filter((tab) => tabGroupKey(tab) === selected);
  if (settingsStore.editorSettings.tabGroupMode === "sidebar") {
    const connectionlessEntries: StripEntry[] = groupTabs.filter((tab) => !tab.connectionId).map((tab) => ({ kind: "tab", key: tab.id, tab, groupId: "", depth: 0, ancestorIds: [], groupFirst: false, groupLast: false, grouping: false }));
    const hierarchyEntries = buildConnectionDatabaseTabGroupStripEntries(
      groupTabs.filter((tab) => tab.connectionId),
      false,
    )
      .filter((entry) => !(entry.kind === "header" && entry.level === "connection"))
      .map((entry): StripEntry => {
        const ancestorIds = entry.kind === "header" ? [] : entry.ancestorIds.slice(1);
        if (entry.kind === "tab") return { ...entry, ancestorIds };
        return { ...entry, label: hierarchyDatabaseLabel(entry.tab), ancestorIds };
      });
    return [...connectionlessEntries, ...hierarchyEntries];
  }
  return groupTabs.map((tab, index): StripEntry => ({ kind: "tab", key: tab.id, tab, groupId: tabGroupId(tab), depth: 0, ancestorIds: [], groupFirst: index === 0, groupLast: index === groupTabs.length - 1, grouping: true }));
});

function getTwoRowGroupMenuItems(group: TwoRowGroupItem): ContextMenuItem[] {
  const customization = group.key ? tabGroupCustomization(group.tab) : undefined;
  const groupTabIds = visibleWorkspaceTabs.value.filter((item) => tabGroupKey(item) === group.key).map((item) => item.id);
  const otherTabIds = otherTabIdsOutsideGroup(groupTabIds);
  return [
    ...getTabGroupWindowMenuItems(group.tabIds),
    { label: t("contextMenu.editTabGroup"), action: () => openTabGroupEditor(group.tab), icon: Pencil, visible: !!group.key },
    { label: t("contextMenu.resetTabGroup"), action: () => resetTabGroupCustomization(group.tab), icon: RotateCcw, visible: !!group.key && !!(customization?.name || customization?.color) },
    { label: "", separator: true, visible: !!group.key },
    { label: t("contextMenu.collapseAll"), action: collapseAllTabGroups, icon: ChevronsDownUp, visible: settingsStore.editorSettings.tabGroupMode === "sidebar" },
    { label: t("contextMenu.expandAll"), action: expandAllTabGroups, icon: ChevronsUpDown, visible: settingsStore.editorSettings.tabGroupMode === "sidebar" },
    { label: "", separator: true, visible: settingsStore.editorSettings.tabGroupMode === "sidebar" },
    {
      label: t("contextMenu.closeOtherTabGroups"),
      action: () => closeOtherTabGroups(groupTabIds, otherTabIds, group.key),
      disabled: otherTabIds.length === 0,
      icon: X,
    },
    { label: t("contextMenu.closeTabGroup"), action: () => closeTabsByIds(group.tabIds), icon: X, variant: "destructive" },
  ];
}

const stripSections = computed(() => {
  // The master-detail strip owns a single section: the selected group's tabs.
  if (isTwoRowLayout.value) return [{ key: "regular", pinned: false, entries: twoRowTabEntries.value }];
  const fixed = { key: "fixed", pinned: true, entries: pinnedStripEntries.value };
  const regular = { key: "regular", pinned: false, entries: regularStripEntries.value };
  if (isVerticalLayout.value) return [fixed, regular];
  if (visibleWorkspaceTabs.value.some((tab) => tab.pinned) && !visibleWorkspaceTabs.value.some((tab) => !tab.pinned) && !showSpecialPageTabs.value) return [fixed];
  if (!hasHorizontalFixedRows.value) return [regular];
  return settingsStore.editorSettings.tabPlacement === "top" ? [regular, fixed] : [fixed, regular];
});

const tabIdsInDisplayOrder = computed(() => stripSections.value.flatMap(({ entries }) => entries.flatMap((entry) => (entry.kind === "tab" && !(entry.grouping && isEntryHidden(entry)) ? [entry.tab.id] : []))));

defineExpose({ tabIdsInDisplayOrder });

function tabColorStyle(tab: QueryTab): CSSProperties | undefined {
  // Grouped sidebar tabs rely on the tree rails; ungrouped ones keep a
  // connection-colored wash (configured or generated), with a stronger border
  // and leading accent on the active tab.
  if (isVerticalLayout.value) {
    if (settingsStore.editorSettings.tabGroupMode !== "none" || !settingsStore.editorSettings.colorizeConnectionTabs) return undefined;
    const active = isTabActive(tab);
    if (settingsStore.editorSettings.colorizeConnectionTabsScope === "active" && !active) return undefined;
    const color = tabConnectionColor(tab.connectionId);
    return {
      "--app-tab-background": hexToRgba(color, active ? 0.24 : 0.09),
      "--app-tab-hover-background": hexToRgba(color, 0.16),
      ...(active
        ? {
            "--app-tab-active-border": hexToRgba(color, 0.72),
            "--app-tab-active-accent": color,
          }
        : { borderColor: hexToRgba(color, 0.18) }),
    } as CSSProperties;
  }
  if (!isTabActive(tab)) {
    if (settingsStore.editorSettings.colorizeConnectionTabsScope === "active") return undefined;
    // Grouped horizontal tabs already show the group identity on the header
    // and rail (the connection color when grouping by connection), so keep
    // their washes quiet to make the active tab easy to spot (issue #12485).
    // Ungrouped tabs have no rail: a color the user configured in the
    // connection settings still marks them, while the auto-generated hue stays
    // quiet.
    const grouped = settingsStore.editorSettings.tabGroupMode !== "none";
    if (grouped || !connectionColor(tab.connectionId)) return undefined;
  }
  return sharedTabColorStyle(tab, isTabActive(tab), isClassicLayout.value);
}

const tabTooltipSide = computed(() => {
  if (!isVerticalLayout.value) return "bottom" as const;
  return settingsStore.editorSettings.tabPlacement === "left" ? ("right" as const) : ("left" as const);
});
const tabHoverTooltipDelayMs = computed(() => resolveHoverTooltipDelayMs(settingsStore.editorSettings.hoverTooltipDelayMs, TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS));
function updateTabTooltipOpen(tabId: string, open: boolean) {
  if (open) {
    openTabTooltipId.value = tabId;
  } else if (openTabTooltipId.value === tabId) {
    openTabTooltipId.value = null;
  }
}

function closeTabTooltip(tabId: string) {
  if (openTabTooltipId.value === tabId) {
    openTabTooltipId.value = null;
  }
}

function isConnectionlessPluginTab(tab: QueryTab): boolean {
  return (tab.mode === "plugin-workbench" || tab.mode === "plugin-filesystem") && !tab.connectionId;
}

function isPluginTabGroup(tab: QueryTab): boolean {
  const connection = connectionStore.getConfig(tab.connectionId);
  // A plugin page can also belong to a regular database connection.
  return connection ? connection.db_type === "plugin" : tab.mode === "plugin-workbench" || tab.mode === "plugin-filesystem";
}

/**
 * Drag visuals for a pill, ported from the legacy tab bar's tabDropStyle: the
 * dragged pill dims, and the hovered pill shows an inset ring line marking
 * whether the drop lands before or after it.
 */
function tabDropStyle(tab: QueryTab): CSSProperties | undefined {
  if (!groupTabDrag.active) {
    return undefined;
  }
  if (groupTabDrag.tabId === tab.id) {
    return { opacity: 0.4 };
  }
  if (groupTabDrag.targetTabId !== tab.id) {
    return undefined;
  }
  if (isVerticalLayout.value) {
    return groupTabDrag.position === "before" ? { borderTop: "2px solid var(--ring)" } : { borderBottom: "2px solid var(--ring)" };
  }
  if (groupTabDrag.position === "before") {
    return { boxShadow: "inset 3px 0 0 0 var(--ring)" };
  }
  return { boxShadow: "inset -3px 0 0 0 var(--ring)" };
}

function createTabDragGhost(sourceEl: HTMLElement, x: number, y: number) {
  const ghost = document.createElement("div");
  const textNode = sourceEl.querySelector(".truncate");
  const suffixNode = sourceEl.querySelector("[data-tab-title-suffix]");
  ghost.textContent = [textNode?.textContent, suffixNode?.textContent].filter(Boolean).join(" ");
  ghost.style.cssText = `position: fixed; pointer-events: none; z-index: 9999; opacity: 0.9; box-shadow: 0 2px 8px rgba(0,0,0,0.15); border-radius: var(--dbx-radius-fixed-6); background: var(--background, #fff); border: 1px solid var(--border, #e5e7eb); max-width: 200px; height: 28px; padding: 0 12px; font-size: 12px; line-height: 28px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; left: ${x + 12}px; top: ${y - 14}px;`;
  document.body.appendChild(ghost);
  return ghost;
}

function moveTabDragGhost(x: number, y: number) {
  if (groupTabDragGhost) {
    groupTabDragGhost.style.left = `${x + 8}px`;
    groupTabDragGhost.style.top = `${y - 14}px`;
  }
}

function removeTabDragGhost() {
  groupTabDragGhost?.remove();
  groupTabDragGhost = null;
}

function isDirtyTab(tab: QueryTab) {
  return queryStore.dirtyTabIds.has(tab.id);
}

function tabTitleStyle(tab: QueryTab): CSSProperties | undefined {
  return dirtyTabTitleStyle(isDirtyTab(tab));
}

let lastDispatchedSwitchTabId: string | null = null;
function dispatchBeforeTabSwitch(tabId: string) {
  if (tabId === props.activeTabId || tabId === lastDispatchedSwitchTabId) {
    return;
  }
  lastDispatchedSwitchTabId = tabId;
  window.dispatchEvent(new CustomEvent("dbx:before-tab-switch", { detail: { tabId, fromTabId: props.activeTabId } }));
}

function activateTab(tabId: string) {
  dispatchBeforeTabSwitch(tabId);
  emit("activate-tab", tabId);
}

function handleTabPointerDown(event: PointerEvent, tab: QueryTab) {
  if (event.button !== 0) {
    return;
  }
  // Reordering only has a stable meaning when the strip follows the manual
  // order. Derived sort modes would immediately move a dragged tab back to
  // their computed position, so keep those strips click-only.
  if (settingsStore.editorSettings.tabSortMode !== "manual") {
    return;
  }
  // A drag session is already in progress (second pointer device): ignore.
  if (groupTabDrag.active || tabGroupDrag.pending || tabGroupDrag.active) {
    return;
  }
  suppressNextTabClick.value = false;
  if (event.target instanceof Element && event.target.closest("button, input, [role='button']")) {
    return;
  }
  // Match the legacy tab bar: flush pending grid edits before the visible tab changes.
  dispatchBeforeTabSwitch(tab.id);
  if (event.pointerType === "touch") {
    // Touch does not arm the drag; the strip's native scroll owns the gesture.
    return;
  }
  // macOS reports a trackpad tap as a mouse pointer with button=0, but
  // buttons=0. It is a click gesture, not a held primary-button drag.
  if ((event.buttons & 1) !== 1) {
    return;
  }
  releaseTabDragSelection?.();
  releaseTabDragSelection = blockTabDragTextSelection();
  groupTabDragSourceEl = event.currentTarget as HTMLElement | null;
  void tabWindowTransfer?.refreshOtherTabWindows();
  groupTabDrag.active = false;
  groupTabDrag.tabId = tab.id;
  groupTabDrag.sourceGroupId = props.groupId;
  groupTabDrag.payload = serializeTabDragPayload({ tabId: tab.id, sourceGroupId: props.groupId });
  groupTabDrag.startX = event.clientX;
  groupTabDrag.startY = event.clientY;
  groupTabDrag.targetGroupId = null;
  groupTabDrag.targetTabId = null;
  groupTabDrag.position = null;
  groupTabDrag.pointerId = event.pointerId;
  window.addEventListener("pointermove", handleTabPointerMove);
  window.addEventListener("pointerup", handleTabPointerUp);
  window.addEventListener("pointercancel", cleanupTabDrag);
  window.addEventListener("blur", cleanupTabDrag);
}

function canRenameTab(tab: QueryTab) {
  return tab.mode === "query";
}

// Every tab except a query tab derives its label from its connection, database
// and object (table, collection, key, plugin page...), so it cannot be renamed;
// the suffix is how users tell several tabs of the same target apart. Query tabs
// already have a full rename, which lets them choose the whole title.
function canSetTabSuffix(tab: QueryTab) {
  return tab.mode !== "query";
}

const tabSuffixEditorOpen = ref(false);
const tabSuffixEditingTabId = ref<string | null>(null);
const tabSuffixInput = ref("");
const tabSuffixDuplicateOpen = ref(false);
const tabSuffixDuplicateTitle = ref("");
const tabSuffixEditingTab = computed(() => queryStore.tabs.find((tab) => tab.id === tabSuffixEditingTabId.value));
const tabSuffixEditorPreview = computed(() => {
  const tab = tabSuffixEditingTab.value;
  if (!tab) return "";
  return joinTabTitleParts({ base: tabTitleBase(tab), suffix: tabSuffixInput.value.trim() });
});

function openTabSuffixEditor(tab: QueryTab) {
  tabSuffixEditingTabId.value = tab.id;
  tabSuffixInput.value = tab.titleSuffix ?? "";
  tabSuffixEditorOpen.value = true;
  nextTick(() => {
    const input = document.querySelector<HTMLInputElement>("[data-tab-suffix-input]");
    input?.focus();
    input?.select();
  });
}

function applyTabSuffix(tab: QueryTab, suffix: string) {
  queryStore.setTabTitleSuffix(tab.id, suffix);
  tabSuffixDuplicateOpen.value = false;
  tabSuffixEditorOpen.value = false;
  tabSuffixEditingTabId.value = null;
}

function saveTabSuffix() {
  const tab = tabSuffixEditingTab.value;
  if (!tab) {
    tabSuffixEditorOpen.value = false;
    return;
  }
  const suffix = tabSuffixInput.value.trim();
  const duplicate = findTabWithSameTitleSuffix(queryStore.tabs, tab, suffix, t);
  if (duplicate) {
    tabSuffixDuplicateTitle.value = tabTitleText(duplicate);
    tabSuffixDuplicateOpen.value = true;
    return;
  }
  applyTabSuffix(tab, suffix);
}

function clearTabSuffix() {
  const tab = tabSuffixEditingTab.value;
  if (tab) applyTabSuffix(tab, "");
  else tabSuffixEditorOpen.value = false;
}

function backToTabSuffixEditor() {
  tabSuffixDuplicateOpen.value = false;
  nextTick(() => document.querySelector<HTMLInputElement>("[data-tab-suffix-input]")?.focus());
}

function confirmDuplicateTabSuffix() {
  const tab = tabSuffixEditingTab.value;
  if (tab) applyTabSuffix(tab, tabSuffixInput.value);
  else tabSuffixDuplicateOpen.value = false;
}

function handleTabSuffixKeydown(event: KeyboardEvent) {
  // Enter that confirms an IME composition (e.g. Chinese pinyin) must not save.
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  saveTabSuffix();
}

function isDetachableTab(tab: QueryTab) {
  return tab.mode === "query" || tab.mode === "data";
}

function startRenameTab(tab: QueryTab) {
  if (!canRenameTab(tab)) {
    return;
  }
  editingTabId.value = tab.id;
  editingTitle.value = tab.title;
  nextTick(() => {
    const input = document.querySelector<HTMLInputElement>(`[data-tab-title-input="${tab.id}"]`);
    if (input) {
      input.focus();
      const dotIndex = input.value.lastIndexOf(".");
      const selectEnd = dotIndex > 0 ? dotIndex : input.value.length;
      input.setSelectionRange(0, selectEnd);
    }
  });
}

async function commitRenameTab(tab: QueryTab) {
  if (editingTabId.value !== tab.id) {
    return;
  }
  const title = editingTitle.value.trim();
  if (title) {
    await queryStore.renameTab(tab.id, title);
  }
  editingTabId.value = null;
}

function cancelRenameTab() {
  editingTabId.value = null;
}

function closeTab(tab: QueryTab) {
  queryStore.closeTab(tab.id);
}

/**
 * Close-left/right operate on this pane's *display* order within the tab's
 * pinned/regular section, so the menu closes exactly the pills shown on that
 * side even when a non-manual sort mode reorders the strip.
 */
function tabsToLeftInDisplayOrder(tab: QueryTab) {
  const section = tab.pinned ? sortedPinnedTabs.value : sortedRegularTabs.value;
  const targetIndex = section.findIndex((item) => item.id === tab.id);
  return targetIndex < 0 ? [] : section.slice(0, targetIndex);
}

function tabsToRightInDisplayOrder(tab: QueryTab) {
  const section = tab.pinned ? sortedPinnedTabs.value : sortedRegularTabs.value;
  const targetIndex = section.findIndex((item) => item.id === tab.id);
  return targetIndex < 0 ? [] : section.slice(targetIndex + 1);
}

function hasTabsToRight(tab: QueryTab) {
  return tabsToRightInDisplayOrder(tab).length > 0;
}

function hasTabsToLeft(tab: QueryTab) {
  return tabsToLeftInDisplayOrder(tab).length > 0;
}

function handleSaveAllTabs() {
  emit("save-all-tabs");
}

async function openTabContextMenu(event: MouseEvent, open: (event: MouseEvent) => void) {
  event.preventDefault();
  event.stopPropagation();
  await tabWindowTransfer?.refreshOtherTabWindows();
  await nextTick();
  open(event);
}

const TabMenuPreferencesDialog = defineAsyncComponent(() => import("./TabMenuPreferencesDialog.vue"));
const tabMenuPreferencesOpen = ref(false);

function withTabAction(id: TabMenuActionId, item: ContextMenuItem): TabMenuItem {
  return { ...item, tabActionId: id };
}

function getTabMenuItems(tab: QueryTab): ContextMenuItem[] {
  const source = tab.objectSource ?? tab.sourceLoad?.request;
  const hideProcedureTabSignatures = settingsStore.editorSettings.hideProcedureTabSignatures;
  const items: TabMenuItem[] = [
    ...createRenameDuplicateTabItems({
      tab,
      t,
      canRename: canRenameTab(tab),
      onRename: () => startRenameTab(tab),
      onDuplicate: () => queryStore.duplicateTab(tab.id),
    }),
    {
      tabActionId: "workspace",
      label: t("tabs.moveWorkspace"),
      action: () => editWorkspace(tab),
      icon: Blocks,
    },
    {
      tabActionId: "suffix",
      label: t("contextMenu.setTabSuffix"),
      action: () => openTabSuffixEditor(tab),
      icon: Tag,
      visible: canSetTabSuffix(tab),
    },
    {
      tabActionId: "copyName",
      label: t("contextMenu.copyTabName"),
      action: async () => {
        try {
          await copyToClipboard(tabTitleText(tab));
          toast(t("connection.copied"), 2000);
        } catch (e: any) {
          toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
        }
      },
      icon: Copy,
    },
    {
      tabActionId: "openInNewWindow",
      label: t("tabs.openInNewWindow"),
      action: () => (tabWindowTransfer ? void tabWindowTransfer.openTabInNewWindow(tab) : emit("detach-tab", tab)),
      icon: ExternalLink,
      visible: !!props.canDetachTabs && (tabWindowTransfer ? canSerializeOpenTab(tab) : isDetachableTab(tab)),
    },
    {
      label: t("contextMenu.moveTabToAnotherWindow"),
      icon: ExternalLink,
      visible: !!tabWindowTransfer?.otherTabWindows.value.length && canSerializeOpenTab(tab),
      children: tabWindowTransfer?.otherTabWindows.value.map((window) => ({
        label: tabWindowTransfer.tabWindowTargetLabel(window),
        action: () => void tabWindowTransfer.moveTabToWindow(tab, window.label),
      })),
    },
    // Split actions stay visible but render disabled when they cannot produce
    // a new layout — at the four-group cap, or with a single open tab (the
    // store rejects with the same rules). Every tab type can split: groups
    // host non-query tabs via ContentArea, same as moving them between groups.
    {
      label: t("contextMenu.splitTab"),
      icon: ArrowRight,
      children: [
        {
          tabActionId: "splitRight",
          label: t("contextMenu.splitRight"),
          action: () => queryStore.splitTabRight(tab.id),
          disabled: splitUnavailable.value,
          icon: ArrowRight,
        },
        {
          tabActionId: "splitDown",
          label: t("contextMenu.splitDown"),
          action: () => queryStore.splitTabDown(tab.id),
          disabled: splitUnavailable.value,
          icon: ArrowDown,
        },
        ...(canChangeOrientation.value
          ? [
              {
                tabActionId: "changeOrientation" as const,
                label: t("contextMenu.changeOrientation"),
                action: () => queryStore.setOrientation(queryStore.orientation === "vertical" ? "horizontal" : "vertical"),
                icon: RotateCw,
              },
            ]
          : []),
        ...(isSecondaryGroup.value
          ? [
              {
                tabActionId: "unsplit" as const,
                label: t("contextMenu.unsplit"),
                action: () => queryStore.unsplitTab(tab.id),
                icon: ArrowRight,
                visible: true,
              },
            ]
          : []),
      ],
    },
    { label: "", separator: true },
    withTabAction(
      "pin",
      createPinTabMenuItem({
        label: tab.pinned ? t("contextMenu.unpinTab") : t("contextMenu.pinTab"),
        onToggle: () => queryStore.togglePinnedTab(tab.id),
      }),
    ),
    ...(tab.savedSqlId && toolbar?.saveSqlAsLocalFile ? [{ label: t("savedSql.saveAsLocalFile"), icon: Save, action: () => toolbar.saveSqlAsLocalFile?.(tab.id) }] : []),
    withTabAction(
      "saveAll",
      createSaveAllTabsMenuItem({
        label: t("contextMenu.saveAllTabs"),
        disabled: !queryStore.hasDirtyTabs,
        shortcut: formatShortcut(settingsStore.editorSettings.shortcuts?.saveAllTabs ?? ""),
        onSaveAll: () => handleSaveAllTabs(),
      }),
    ),
    withTabAction(
      "reopen",
      createReopenClosedTabMenuItem({
        label: t("contextMenu.reopenClosedTab"),
        disabled: !queryStore.canReopenClosedTab,
        shortcut: formatShortcut(settingsStore.editorSettings.shortcuts?.reopenClosedTab ?? "Shift+Mod+T"),
        onReopen: () => queryStore.reopenClosedTab(),
      }),
    ),
    ...(toolbar?.openRecentTabs
      ? [
          {
            tabActionId: "recentTabs" as const,
            label: `${t("tabs.recentTabsTitle")}…`,
            shortcut: formatShortcut(settingsStore.editorSettings.shortcuts?.openRecentTabs ?? ""),
            action: toolbar.openRecentTabs,
          },
        ]
      : []),
    ...(toolbar?.openRecentTables
      ? [
          {
            tabActionId: "recentTables" as const,
            label: `${t("tabs.recentTablesTitle")}…`,
            shortcut: formatShortcut(settingsStore.editorSettings.shortcuts?.openRecentTables ?? ""),
            action: toolbar.openRecentTables,
          },
        ]
      : []),
    withTabAction(
      "close",
      createCloseTabMenuItem({
        label: t("contextMenu.closeTab"),
        onClose: () => closeTab(tab),
      }),
    ),
    {
      label: t("contextMenu.batchCloseTabs"),
      icon: X,
      children: [
        withTabAction(
          "closeOthers",
          createCloseOtherTabMenuItem({
            label: t("contextMenu.closeOtherTabs"),
            onClose: () => queryStore.closeOtherTabsInGroup(props.groupId, tab.id),
          }),
        ),
        withTabAction(
          "closeBefore",
          createCloseLeftTabMenuItem({
            label: closeTabsBeforeLabel.value,
            disabled: !hasTabsToLeft(tab),
            onClose: () => {
              const tabsToClose = tabsToLeftInDisplayOrder(tab).map((item) => item.id);
              const finalActiveTabId = queryStore.activeTabId && !tabsToClose.includes(queryStore.activeTabId) ? queryStore.activeTabId : tab.id;
              queryStore.closeTabsByIds(tabsToClose, finalActiveTabId);
            },
          }),
        ),
        withTabAction(
          "closeAfter",
          createCloseRightTabMenuItem({
            label: closeTabsAfterLabel.value,
            disabled: !hasTabsToRight(tab),
            onClose: () => {
              const tabsToClose = tabsToRightInDisplayOrder(tab).map((item) => item.id);
              const finalActiveTabId = queryStore.activeTabId && !tabsToClose.includes(queryStore.activeTabId) ? queryStore.activeTabId : tab.id;
              queryStore.closeTabsByIds(tabsToClose, finalActiveTabId);
            },
          }),
        ),
        withTabAction(
          "closeAll",
          createCloseAllTabMenuItem({
            label: t("contextMenu.closeAllTabs"),
            onClose: () => queryStore.closeAllTabsInGroup(props.groupId, tab.id),
          }),
        ),
        {
          tabActionId: "closeGroupOthers",
          label: t("contextMenu.closeOtherTabsInGroup"),
          action: () => closeOtherTabsInTabGroup(tab),
          disabled: otherTabsInTabGroup(tab).length === 0,
          visible: isTabInDisplayedGroup(tab),
          icon: X,
        },
        {
          tabActionId: "closeGroup",
          label: t("contextMenu.closeTabGroup"),
          action: () => closeTabGroup(tab),
          visible: isTabInDisplayedGroup(tab),
          icon: X,
        },
      ],
    },
    { label: "", separator: true },
    {
      tabActionId: "compactTitle",
      label: compactTabTitle.value ? t("contextMenu.fullTabTitle") : t("contextMenu.compactTabTitle"),
      action: toggleCompactTabTitle,
      icon: compactTabTitle.value ? Maximize2 : Minimize2,
    },
    {
      tabActionId: "procedureSignature",
      label: hideProcedureTabSignatures ? t("contextMenu.showProcedureTabSignatures") : t("contextMenu.hideProcedureTabSignatures"),
      action: () => settingsStore.updateEditorSettings({ hideProcedureTabSignatures: !hideProcedureTabSignatures }),
      icon: hideProcedureTabSignatures ? Maximize2 : Minimize2,
      visible: source?.objectType === "PROCEDURE" && !!source.signature,
    },
    withTabAction(
      "locateObject",
      createLocateTabMenuItem({
        t,
        visible: !!activeTabSidebarTarget(tab),
        onLocate: () => emit("locate-tab", tab),
      }),
    ),
    {
      tabActionId: "locateFile",
      label: t("sidebar.locateSqlFile"),
      icon: Crosshair,
      visible: !!queryTabExternalFilePath(tab),
      action: () => emit("locate-sql-file", tab),
    },
    {
      tabActionId: "locateLibraryFile",
      label: t("sqlFileTree.locateActiveFile"),
      icon: Crosshair,
      visible: !!tab.savedSqlId,
      action: () => emit("locate-sql-library-file", tab),
    },
  ];
  return [...applyTabMenuPreferences(items, settingsStore.editorSettings.tabMenuPreferences, { label: t("common.more"), icon: MoreHorizontal }), { label: "", separator: true }, { label: t("contextMenu.customizeTabMenu"), icon: Blocks, action: () => (tabMenuPreferencesOpen.value = true) }];
}

function handleTabDoubleClick(tab: QueryTab, event: MouseEvent) {
  event.stopPropagation();
  if (event.target instanceof Element && event.target.closest("button, input, [role='button']")) {
    return;
  }
  const action = settingsStore.editorSettings.tabDoubleClickAction;
  if (action === "none") return;
  if (action === "close") {
    closeTab(tab);
    return;
  }
  if (tab.mode === "data") {
    if (tab.id !== props.activeTabId) {
      activateTab(tab.id);
    }
    emit("toggle-zen-mode");
    return;
  }
  startRenameTab(tab);
}

function handleTabClick(tab: QueryTab) {
  if (suppressNextTabClick.value) {
    suppressNextTabClick.value = false;
    return;
  }
  activateTab(tab.id);
}

function cleanupTabDrag(event?: Event) {
  const trackedPointerId = groupTabDrag.pointerId;
  if (event && "pointerId" in event && trackedPointerId !== null && (event as PointerEvent).pointerId !== trackedPointerId) {
    return;
  }
  window.removeEventListener("pointermove", handleTabPointerMove);
  window.removeEventListener("pointerup", handleTabPointerUp);
  window.removeEventListener("pointercancel", cleanupTabDrag);
  window.removeEventListener("blur", cleanupTabDrag);
  releaseTabDragSelection?.();
  releaseTabDragSelection = undefined;
  // The shared drag session belongs to the bar that started it: another
  // group's tab bar unmounting mid-drag must not kill the source's drag.
  if (groupTabDrag.sourceGroupId === props.groupId) {
    if (event?.type === "pointercancel") tabWindowTransfer?.cancel();
    groupTabDrag.active = false;
    groupTabDrag.tabId = null;
    groupTabDrag.sourceGroupId = null;
    groupTabDrag.payload = "";
    groupTabDrag.targetGroupId = null;
    groupTabDrag.targetTabId = null;
    groupTabDrag.position = null;
    groupTabDrag.pointerId = null;
    groupTabDragSourceEl = null;
    removeTabDragGhost();
    document.body.style.cursor = "";
  }
}

function handleTabPointerMove(event: PointerEvent) {
  const drag = groupTabDrag;
  if (!drag.tabId) {
    return;
  }
  if (drag.pointerId !== null && event.pointerId !== drag.pointerId) {
    return;
  }
  // macOS reports a trackpad tap as a mouse pointer with button=0, but
  // buttons=0. It is a click gesture, not a held primary-button drag.
  if ((event.buttons & 1) !== 1) {
    cleanupTabDrag();
    return;
  }
  if (!drag.active) {
    // Use the strip's primary axis for the drag threshold: horizontal strips
    // react to horizontal movement, while left/right strips react vertically.
    const distance = isVerticalLayout.value ? Math.abs(event.clientY - drag.startY) : Math.abs(event.clientX - drag.startX);
    if (distance < TAB_DRAG_HORIZONTAL_THRESHOLD) {
      return;
    }
    drag.active = true;
    suppressNextTabClick.value = true;
    if (groupTabDragSourceEl) {
      groupTabDragGhost = createTabDragGhost(groupTabDragSourceEl, event.clientX, event.clientY);
    }
    document.body.style.cursor = "grabbing";
  }
  event.preventDefault();
  const sourceBar = groupTabDragSourceEl?.closest<HTMLElement>("[data-main-tab-bar]");
  if (sourceBar && tabWindowTransfer?.move(drag.tabId, event, () => cleanupTabDrag())) {
    removeTabDragGhost();
    drag.targetTabId = null;
    drag.targetGroupId = null;
    drag.position = null;
    return;
  }
  moveTabDragGhost(event.clientX, event.clientY);

  const element = document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null;
  const tabElement = element?.closest<HTMLElement>("[data-tab-id]");
  const groupElement = element?.closest<HTMLElement>("[data-group-id]");
  drag.targetGroupId = groupElement?.dataset.groupId ?? null;
  drag.targetTabId = null;
  drag.position = null;
  if (tabElement && groupElement) {
    drag.targetTabId = tabElement.dataset.tabId ?? null;
    const rect = tabElement.getBoundingClientRect();
    const pointerPosition = isVerticalLayout.value ? event.clientY : event.clientX;
    const targetMiddle = isVerticalLayout.value ? rect.top + rect.height / 2 : rect.left + rect.width / 2;
    drag.position = pointerPosition < targetMiddle ? "before" : "after";
  }
}

function handleTabPointerUp(event: PointerEvent) {
  if (groupTabDrag.pointerId !== null && event.pointerId !== groupTabDrag.pointerId) {
    return;
  }
  const drag = {
    active: groupTabDrag.active,
    tabId: groupTabDrag.tabId,
    payload: groupTabDrag.payload,
    targetGroupId: groupTabDrag.targetGroupId,
    targetTabId: groupTabDrag.targetTabId,
    position: groupTabDrag.position,
  };
  const transferred = drag.active && drag.tabId ? tabWindowTransfer?.end(drag.tabId, event) : false;
  cleanupTabDrag();
  if (transferred) {
    event.preventDefault();
    return;
  }
  if (!drag.active) {
    return;
  }
  event.preventDefault();

  const payload = parseTabDragPayload(drag.payload);
  if (!payload) {
    return;
  }
  const targetGroupId = drag.targetGroupId;
  if (!targetGroupId) {
    return;
  }
  // Validate the payload against live store state: both groups must exist and
  // the tab's *current* owner must still be the payload's source group.
  const sourceGroupExists = queryStore.groups.some((group) => group.id === payload.sourceGroupId);
  const targetGroupExists = queryStore.groups.some((group) => group.id === targetGroupId);
  if (!sourceGroupExists || !targetGroupExists) {
    return;
  }
  const currentOwner = queryStore.groups.find((group) => group.tabIds.includes(payload.tabId));
  if (!currentOwner || currentOwner.id !== payload.sourceGroupId) {
    return;
  }
  let index: number | undefined;
  if (drag.targetTabId) {
    const targetGroup = queryStore.groups.find((group) => group.id === targetGroupId);
    const targetTabs = targetGroup ? targetGroup.tabIds.map((id) => queryStore.tabs.find((tab) => tab.id === id)).filter((tab): tab is QueryTab => !!tab) : [];
    const targetIndex = targetTabs.findIndex((tab) => tab.id === drag.targetTabId);
    if (targetIndex >= 0) {
      index = drag.position === "before" ? targetIndex : targetIndex + 1;
    }
  }
  queryStore.moveTabToGroup(payload.tabId, targetGroupId, index);
}

onUnmounted(() => {
  window.removeEventListener(QUERY_TAB_REVEAL_EVENT, onTabRevealRequest);
  window.removeEventListener(QUERY_TAB_GROUP_SELECT_EVENT, onSidebarConnectionClick);
  if (groupTabDrag.sourceGroupId === props.groupId) tabWindowTransfer?.cancel();
  cleanupTabDrag();
  clearSuppressNextTabGroupClickTimer();
  cleanupTabGroupDrag();
  tabGroupCollapseTimers.forEach((timer) => window.clearTimeout(timer));
  tabGroupCollapseTimers.clear();
});

const tabScrollBehavior = ref<ScrollBehavior>("smooth");

watch(
  () => props.activeTabId,
  (tabId, previousTabId) => {
    lastDispatchedSwitchTabId = null;
    // Closing the active tab selects a fallback without changing other groups.
    if (!previousTabId || queryStore.tabs.some((tab) => tab.id === previousTabId)) {
      expandTabGroupForTab(tabId);
    }
    if (isTwoRowLayout.value && tabId) {
      const tab = queryStore.tabs.find((item) => item.id === tabId);
      if (tab) {
        const key = tabGroupKey(tab);
        twoRowGroupActiveTabs.set(key, tabId);
        twoRowFocusedGroupKey.value = key;
      }
    }
    nextTick(() => {
      if (!isWrapLayout.value || hasWrapRowLimit.value) {
        const container = tabsContainerRef.value;
        if (container) {
          const activeEl = container.querySelector('[data-active-tab="true"]');
          if (activeEl) {
            // `inline: "nearest"` only scrolls when the tab is actually clipped.
            // Centering every newly activated tab re-centered ones that were
            // already fully visible, and because the built-in Settings / Driver
            // Manager / Plugin Center tabs share this scrollable row, activating
            // the last regular tab pushed those trailing tabs off the right edge
            // (#12010). This also matches revealActiveTabAfterLayout and the
            // special-page watcher below.
            activeEl.scrollIntoView({ behavior: tabScrollBehavior.value, block: "nearest", inline: "nearest" });
          }
        }
      }
      updateScrollButtons();
      tabScrollBehavior.value = "smooth";
    });
  },
);

watch(isVerticalLayout, (vertical) => {
  if (!vertical) tabSearchQuery.value = "";
});

watch(twoRowSelectedKey, () => {
  nextTick(() => {
    twoRowRailRef.value?.querySelector(".tab-group-header--active")?.scrollIntoView({ behavior: tabScrollBehavior.value, block: "nearest", inline: "nearest" });
    updateScrollButtons();
  });
});

// Adding/removing rail items changes scrollWidth without resizing the rail's
// box, which ResizeObserver cannot see — refresh the overflow state explicitly.
watch([twoRowGroupItems, railSpecialPageItems], () => updateRailScroll(), { flush: "post" });

watch(
  () => [
    visibleWorkspaceTabs.value.map((tab) => `${tab.id}:${tab.pinned ? "1" : "0"}:${tab.title}:${tab.mode}`).join("|"),
    props.specialPageTabs?.settingsOpen,
    props.specialPageTabs?.driverStoreOpen,
    settingsStore.editorSettings.tabLayout,
    settingsStore.editorSettings.tabWrapMaxRows,
    settingsStore.editorSettings.tabGroupMode,
    settingsStore.editorSettings.tabGroupRows,
    tabGroupOrderRanks.value,
    settingsStore.editorSettings.tabMaxWidth,
    compactTabTitle.value,
    settingsStore.editorSettings.duplicateTabTitleMode,
    settingsStore.editorSettings.connectionTabTitleFormat,
    settingsStore.editorSettings.hideProcedureTabSignatures,
    Array.from(collapsedTabGroups.value).sort().join("|"),
  ],
  () => {
    // Tab content can change without changing the scroll container's size.
    // Re-measure after Vue has committed the new pills to avoid stale overflow controls.
    const scrollPositionToRestore = pendingTabScrollRestore.value;
    pendingTabScrollRestore.value = null;
    nextTick(() =>
      requestAnimationFrame(() => {
        tabLayoutRevision.value++;
        updateScrollButtons();
        fixedTabsScroll.updateScrollButtons();
        regularTabsScroll.updateScrollButtons();
        if (scrollPositionToRestore) {
          nextTick(() =>
            requestAnimationFrame(() => {
              restoreTabScrollPosition(scrollPositionToRestore);
              updateScrollButtons();
              fixedTabsScroll.updateScrollButtons();
              regularTabsScroll.updateScrollButtons();
            }),
          );
        } else {
          nextTick(() => requestAnimationFrame(() => revealActiveTabAfterLayout()));
        }
      }),
    );
  },
  { flush: "post" },
);

watch([() => props.specialPageTabs?.settingsActive, () => props.specialPageTabs?.driverStoreActive, () => props.specialPageTabs?.pluginCenterActive, () => settingsStore.editorSettings.tabPlacement, () => props.tabBarCollapsed], () => {
  nextTick(() => {
    updateScrollButtons();
    if (showSpecialPageTabs.value && specialPageActive.value) {
      tabsContainerRef.value?.querySelector<HTMLElement>('[data-active-tab="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  });
});
</script>

<template>
  <!-- data-main-tab-bar is the drag-back hit-test anchor: dropping a detached window over ANY pane's strip returns the tab. -->
  <div
    class="app-tab-bar group-tabbar relative flex w-full min-w-0 shrink-0 overflow-hidden"
    :class="[tabBarClass, isWrapLayout ? 'tab-wrap-mode' : '', { 'ring-2 ring-primary ring-inset': detachedDropTarget }]"
    :style="tabBarStyle"
    data-main-tab-bar
    :data-group-id="groupId"
    :data-group-mode="settingsStore.editorSettings.tabGroupMode"
    :data-placement="settingsStore.editorSettings.tabPlacement"
    :data-has-max-tab-width="!isVerticalLayout && settingsStore.editorSettings.tabMaxWidth > 0"
  >
    <!-- Compact vertical toolbar: search, tab organization, collapse. -->
    <div v-if="isVerticalLayout" class="flex h-9 shrink-0 items-center gap-0.5 border-b p-1" :class="isTabBarCollapsed ? 'justify-center' : ''">
      <Tooltip v-if="canNewQuery">
        <TooltipTrigger as-child>
          <button type="button" data-new-query-tab :class="verticalTabToolbarButtonClass" :aria-label="t('toolbar.newQuery')" @click="toolbar?.newQuery(groupId)">
            <FilePlus2 class="h-4 w-4" />
          </button>
        </TooltipTrigger>
        <TooltipContent>{{ t("toolbar.newQuery") }}</TooltipContent>
      </Tooltip>
      <div v-if="!isTabBarCollapsed" class="relative min-w-0 flex-1">
        <Search class="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input v-model="tabSearchQuery" type="search" :placeholder="t('tabs.searchOpenTabs')" class="h-7 w-full pl-7 text-sm" />
      </div>
      <LightDropdown
        v-if="!isTabBarCollapsed"
        model-value=""
        :items="tabOrganizationItems"
        :selected-values="selectedTabOrganizationItems"
        :aria-label="t('settings.tabOrganization')"
        :trigger-title="t('settings.tabOrganization')"
        :trigger-icon="ListFilter"
        :trigger-class="verticalTabToolbarButtonClass"
        trigger-icon-class="h-4 w-4"
        item-icon-class="h-3.5 w-3.5"
        content-class="w-max min-w-0"
        selected-item-class="bg-primary/10 text-primary"
        selected-check-class="text-primary"
        :show-trigger-label="false"
        :show-chevron="false"
        :close-on-select="false"
        :match-trigger-width="false"
        max-height="min(600px, calc(100vh - 16px))"
        align="end"
        @update:model-value="selectTabOrganizationItem"
      />
      <button type="button" :class="verticalTabToolbarButtonClass" :title="tabBarCollapseLabel" :aria-label="tabBarCollapseLabel" :aria-expanded="!isTabBarCollapsed" @click="emit('toggle-collapse')">
        <component :is="tabBarCollapseIcon" class="h-4 w-4" />
      </button>
    </div>
    <!-- Master-detail group rail: one pill per semantic group, the strip below renders only the selected group. -->
    <div v-if="isTwoRowLayout" class="tab-group-rail flex shrink-0 items-stretch" :class="isClassicLayout ? 'h-9 border-b border-border/80 dark:border-border/45' : 'h-8 border-b border-border/50'">
      <LightDropdown
        model-value=""
        :items="tabOrganizationItems"
        :selected-values="selectedTabOrganizationItems"
        :aria-label="t('settings.tabOrganization')"
        :trigger-title="t('settings.tabOrganization')"
        :trigger-icon="ListFilter"
        trigger-class="tab-organization-button"
        trigger-icon-class="h-4 w-4"
        item-icon-class="h-3.5 w-3.5"
        content-class="w-max min-w-0"
        selected-item-class="bg-primary/10 text-primary"
        selected-check-class="text-primary"
        :show-trigger-label="false"
        :show-chevron="false"
        :close-on-select="false"
        :match-trigger-width="false"
        max-height="min(600px, calc(100vh - 16px))"
        @update:model-value="selectTabOrganizationItem"
      />
      <div class="relative min-w-0 flex-1">
        <div v-if="railHasOverflow" class="app-tab-scrollbar" :class="{ 'app-tab-scrollbar--dragging': railIsScrollbarDragging }" @pointerdown="startRailScrollbarDrag">
          <div class="app-tab-scrollbar__thumb" :style="railScrollbarThumbStyle" />
        </div>
        <div
          ref="twoRowRailRef"
          class="tab-group-rail-scroll flex h-full items-center gap-0.5 overflow-x-auto overflow-y-hidden px-1"
          :class="{ 'tab-group-rail-scroll--overflow-start': railCanScrollStart, 'tab-group-rail-scroll--overflow-end': railCanScrollEnd }"
          :style="tabsContainerStyle"
          @scroll="updateRailScroll"
          @wheel="onRailWheel"
        >
          <CustomContextMenu v-for="group in twoRowGroupItems" :key="group.key" :items="() => getTwoRowGroupMenuItems(group)" v-slot="{ onContextMenu }">
            <button
              type="button"
              class="tab-group-header"
              :class="{ 'tab-group-header--active': twoRowSelectedKey === group.key }"
              :style="[group.colorStyle, tabGroupReorderStyle(group.key, 'rail')]"
              :title="group.label"
              :aria-pressed="twoRowSelectedKey === group.key"
              :data-tab-group-draggable="canReorderTabGroups ? 'true' : undefined"
              :data-tab-group-reorder-key="canReorderTabGroups ? group.key : undefined"
              :data-tab-group-reorder-section="canReorderTabGroups ? 'rail' : undefined"
              @pointerdown="handleTabGroupPointerDown($event, group.key, 'rail')"
              @dragstart.prevent
              @click="handleTwoRowGroupClick(group)"
              @contextmenu="openTabGroupContextMenu($event, onContextMenu)"
            >
              <span class="tab-group-header-content">
                <span class="tab-group-marker" aria-hidden="true" />
                <PlugZap v-if="isPluginTabGroup(group.tab)" class="tab-group-database-icon text-violet-600 dark:text-violet-400" aria-hidden="true" />
                <ConnectionIcon v-else-if="group.key && settingsStore.editorSettings.tabGroupMode === 'sidebar'" :connection="connectionStore.getConfig(group.tab.connectionId)" class="tab-group-database-icon" aria-hidden="true" />
                <DatabaseIcon v-else :db-type="tabDatabaseIconType(group.tab)" class="tab-group-database-icon" aria-hidden="true" />
                <span class="tab-group-label">{{ group.label }}</span>
                <span class="tab-group-count">{{ group.count }}</span>
              </span>
            </button>
          </CustomContextMenu>
          <!-- App surfaces are rail-level contexts, not tabs of the selected group: they trail the group pills in the same scroll row. -->
          <CustomContextMenu v-for="page in railSpecialPageItems" :key="page.surface" :items="() => getSpecialPageTabMenuItems(page.surface)" v-slot="{ onContextMenu }">
            <div
              class="app-tab-pill group flex shrink-0 cursor-default items-center gap-1 px-2 text-xs transition-colors whitespace-nowrap select-none"
              :class="specialPageTabClass(page.active)"
              :style="specialPageTabStyle(page.active)"
              :data-active-tab="page.active"
              :title="page.label"
              :aria-label="page.label"
              :aria-pressed="page.active"
              role="button"
              tabindex="0"
              @click="activateSpecialPage(page.surface)"
              @keydown.enter.self.prevent="activateSpecialPage(page.surface)"
              @keydown.space.self.prevent="activateSpecialPage(page.surface)"
              @contextmenu="onContextMenu"
              @mousedown.middle.prevent="closeSpecialPage(page.surface)"
            >
              <component :is="page.icon" class="h-3.5 w-3.5 shrink-0" :class="page.iconClass" />
              <span class="min-w-0 flex-1 truncate">{{ page.label }}</span>
              <span v-if="page.badge > 0" class="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-medium leading-none text-white" :aria-label="t('toolbar.updatableDriverCount')">
                {{ page.badge > 99 ? "99+" : page.badge }}
              </span>
              <button class="tab-close-button shrink-0 rounded p-0.5 hover:bg-muted-foreground/20" :aria-label="t('common.close')" :title="t('common.close')" @click.stop="closeSpecialPage(page.surface)">
                <X class="h-3 w-3" />
              </button>
            </div>
          </CustomContextMenu>
        </div>
      </div>
    </div>
    <div
      class="relative flex w-full min-w-0 shrink-0 overflow-hidden"
      :class="[isVerticalLayout ? ['min-h-0 flex-1 flex-col items-stretch'] : isClassicLayout ? 'h-9 items-stretch' : 'h-10 items-center px-2', { 'has-tab-overflow-control': showOverflowControl, 'has-tab-action-controls': canNewQuery && !isVerticalLayout && isNewQueryActionOverlay }]"
    >
      <select
        v-if="workspaceChoices.size > 1 || activeWorkspace"
        data-tab-workspace
        :aria-label="t('tabs.workspace')"
        :title="activeWorkspace || t('tabs.defaultWorkspace')"
        :value="activeWorkspace"
        class="mx-1 h-7 min-w-0 shrink-0 self-center rounded-md border border-input bg-background px-1 text-xs"
        :class="isVerticalLayout ? 'w-[calc(100%-0.5rem)]' : 'max-w-[30%]'"
        @change="switchWorkspace"
      >
        <option v-for="[name, ids] in workspaceChoices" :key="name" :value="name">{{ name || t("tabs.defaultWorkspace") }} · {{ ids.length }}</option>
      </select>
      <LightDropdown
        v-if="!isVerticalLayout && !isTwoRowLayout"
        model-value=""
        :items="tabOrganizationItems"
        :selected-values="selectedTabOrganizationItems"
        :aria-label="t('settings.tabOrganization')"
        :trigger-title="t('settings.tabOrganization')"
        :trigger-icon="ListFilter"
        trigger-class="tab-organization-button"
        trigger-icon-class="h-4 w-4"
        item-icon-class="h-3.5 w-3.5"
        content-class="w-max min-w-0"
        selected-item-class="bg-primary/10 text-primary"
        selected-check-class="text-primary"
        :show-trigger-label="false"
        :show-chevron="false"
        :close-on-select="false"
        :match-trigger-width="false"
        max-height="min(600px, calc(100vh - 16px))"
        @update:model-value="selectTabOrganizationItem"
      />
      <div class="app-tab-strip relative h-full min-w-0 flex-1 overflow-hidden">
        <div v-if="showTabScrollbar" class="app-tab-scrollbar" :class="{ 'app-tab-scrollbar--dragging': isScrollbarDragging }" @pointerdown="startScrollbarDrag">
          <div class="app-tab-scrollbar__thumb" :style="tabScrollbarThumbStyle" />
        </div>
        <div
          ref="tabsContainerRef"
          class="app-tab-scroll flex w-full min-w-0 flex-1"
          :class="[
            isVerticalLayout ? 'flex-col items-stretch overflow-y-auto overflow-x-hidden py-1' : isClassicLayout ? 'h-full items-center overflow-x-auto' : 'h-full items-center gap-0 overflow-x-auto py-1.5',
            isWrapLayout ? 'wrap-mode' : '',
            isWrapLayout && isClassicLayout ? 'classic-wrap' : '',
            hasWrapRowLimit ? 'wrap-mode--limited' : '',
            hasHorizontalFixedRows ? 'horizontal-fixed-tabs-scroll' : '',
          ]"
          :style="hasWrapRowLimit ? undefined : tabsContainerStyle"
          @scroll="!isVerticalLayout && !hasHorizontalFixedRows && updateScrollButtons()"
          @wheel="!isVerticalLayout && !hasHorizontalFixedRows && !isWrapLayout && onTabsWheel($event)"
        >
          <template v-for="section in stripSections" :key="section.key">
            <div
              class="tab-section-frame"
              :class="[isVerticalLayout ? 'tab-section-frame--vertical' : ['tab-section-frame--horizontal', isClassicLayout && !hasHorizontalFixedRows ? 'h-full' : ''], { 'tab-section-frame--with-overflow-control': hasHorizontalFixedRows && !isWrapLayout && section.key === stripSections[0]?.key }]"
            >
              <div
                v-if="!isWrapLayout && hasHorizontalFixedRows && (tabSectionScroll(section.key).hasTabOverflow.value || tabSectionHasOverflow(section.key))"
                class="app-tab-scrollbar"
                :class="[section.pinned ? 'app-tab-scrollbar--bottom' : '', { 'app-tab-scrollbar--dragging': tabSectionScroll(section.key).isScrollbarDragging.value }]"
                @pointerdown="tabSectionScroll(section.key).startScrollbarDrag($event)"
              >
                <div class="app-tab-scrollbar__thumb" :style="tabSectionThumbStyle(section.key)" />
              </div>
              <div
                :ref="(element) => setTabSectionRef(section.key, element as Element | null)"
                class="tab-section"
                :class="isVerticalLayout ? 'tab-section--vertical' : ['tab-section--horizontal', isClassicLayout && !hasHorizontalFixedRows ? 'h-full' : '']"
                @scroll="hasHorizontalFixedRows && tabSectionScroll(section.key).updateScrollButtons()"
                @wheel="hasHorizontalFixedRows && onHorizontalTabWheel($event, section.key, section.pinned)"
              >
                <template v-for="entry in section.entries" :key="entry.key">
                  <CustomContextMenu v-if="entry.kind === 'header'" :items="() => getTabGroupHeaderMenuItems(entry)" v-slot="{ onContextMenu }">
                    <button
                      type="button"
                      class="tab-group-header"
                      :class="{ 'tab-group-header--collapsed': isGroupCollapsed(entry.groupId), 'tab-group-header--active': isGroupActive(entry.groupId), 'tab-group-header--hidden': isEntryHidden(entry) }"
                      :style="[tabGroupStyleForEntry(entry), tabGroupHeaderDepthStyle(entry), tabGroupHeaderReorderStyle(entry, section.key)]"
                      :data-tree-level="settingsStore.editorSettings.tabGroupMode === 'sidebar' ? entry.level : undefined"
                      :aria-expanded="!isGroupCollapsed(entry.groupId)"
                      :title="entry.label"
                      :data-tab-group-draggable="canReorderTabGroups && entry.level === 'connection' ? 'true' : undefined"
                      :data-tab-group-reorder-key="canReorderTabGroups && entry.level === 'connection' ? tabGroupKey(entry.tab) : undefined"
                      :data-tab-group-owner-key="canReorderTabGroups && entry.level === 'database' ? tabGroupKey(entry.tab) : undefined"
                      :data-tab-group-reorder-section="canReorderTabGroups ? section.key : undefined"
                      @pointerdown="entry.level === 'connection' && handleTabGroupPointerDown($event, tabGroupKey(entry.tab), section.key)"
                      @dragstart.prevent
                      @click="handleStripGroupHeaderClick(entry.groupId)"
                      @contextmenu="openTabGroupContextMenu($event, onContextMenu)"
                    >
                      <TabGroupTreeGuides v-if="showTabTreeGuides" :guides="entry.treeGuides ?? []" :expanded="!isGroupCollapsed(entry.groupId) || !!tabSearchQuery.trim()" />
                      <span class="tab-group-header-content">
                        <span class="tab-group-marker" aria-hidden="true" />
                        <Pin v-if="entry.pinned" class="tab-group-pin" aria-hidden="true" />
                        <ChevronDown class="tab-group-chevron" :class="{ 'tab-group-chevron--collapsed': isGroupCollapsed(entry.groupId) }" aria-hidden="true" />
                        <PlugZap v-if="entry.level === 'connection' && isPluginTabGroup(entry.tab)" class="tab-group-database-icon tab-group-connection-icon text-violet-600 dark:text-violet-400" aria-hidden="true" />
                        <ConnectionIcon v-else-if="entry.level === 'connection' && settingsStore.editorSettings.tabGroupMode === 'sidebar'" :connection="connectionStore.getConfig(entry.tab.connectionId)" class="tab-group-database-icon tab-group-connection-icon" aria-hidden="true" />
                        <DatabaseIcon v-else-if="entry.level === 'connection'" :db-type="tabDatabaseIconType(entry.tab)" class="tab-group-database-icon tab-group-connection-icon" aria-hidden="true" />
                        <Database v-else class="tab-group-database-icon tab-group-library-icon text-yellow-500" aria-hidden="true" />
                        <span class="tab-group-label">{{ entry.label }}</span>
                        <span v-if="isGroupCollapsed(entry.groupId)" class="tab-group-count">{{ entry.count }}</span>
                      </span>
                    </button>
                  </CustomContextMenu>
                  <CustomContextMenu v-else-if="entry.kind === 'tab'" :items="getTabMenuItems(entry.tab)" v-slot="{ onContextMenu }">
                    <div
                      :class="[
                        'tab-group-entry',
                        isClassicLayout && !isVerticalLayout ? 'h-full' : '',
                        {
                          'tab-group-entry--collapsing': entry.grouping && !tabSearchQuery.trim() && collapsingTabGroups.has(entry.groupId),
                          'tab-group-entry--collapsed': entry.grouping && !tabSearchQuery.trim() && isEntryHidden(entry),
                        },
                      ]"
                      :data-tab-group-id="entry.grouping ? entry.groupId : undefined"
                      :data-tab-group-owner-key="canReorderTabGroups && entry.grouping && !isTwoRowLayout ? tabGroupKey(entry.tab) : undefined"
                      :data-tab-group-reorder-section="canReorderTabGroups && entry.grouping && !isTwoRowLayout ? section.key : undefined"
                      :style="tabGroupTreeRowStyle(entry)"
                      :aria-hidden="entry.grouping && !tabSearchQuery.trim() && isEntryHidden(entry)"
                      :inert="entry.grouping && !tabSearchQuery.trim() && isEntryHidden(entry)"
                      @contextmenu="openTabContextMenu($event, onContextMenu)"
                      @transitionend.self="handleTabGroupTransitionEnd"
                    >
                      <TabGroupTreeGuides v-if="showTabTreeGuides" :guides="entry.treeGuides ?? []" />
                      <Tooltip :delay-duration="tabHoverTooltipDelayMs" :open="openTabTooltipId === entry.tab.id" @update:open="updateTabTooltipOpen(entry.tab.id, $event)">
                        <TooltipTrigger as-child>
                          <div
                            class="app-tab-pill group flex cursor-default items-center gap-1 px-2 text-xs transition-colors whitespace-nowrap select-none"
                            :class="[
                              isClassicLayout
                                ? ['h-full border-r border-border/80 font-medium dark:border-border/45', isTabActive(entry.tab) ? 'bg-background text-foreground' : 'text-foreground/70 hover:text-foreground/90']
                                : ['h-7 rounded-md border', isTabActive(entry.tab) ? 'text-foreground font-medium' : 'border-border/60 text-foreground/70 hover:border-border hover:text-foreground/90'],
                              {
                                'tab-group-tab': entry.grouping,
                                'tab-group-tab--first': entry.grouping && entry.groupFirst,
                                'tab-group-tab--last': entry.grouping && entry.groupLast,
                              },
                            ]"
                            :style="[tabColorStyle(entry.tab), entry.grouping ? tabGroupStyleForTabEntry(entry) : undefined, tabDropStyle(entry.tab), tabGroupEntryReorderStyle(entry, section.key), entry.grouping ? tabGroupTabDepthStyle(entry) : undefined]"
                            :data-active-tab="isTabActive(entry.tab)"
                            :data-tab-id="entry.tab.id"
                            @pointerdown="handleTabPointerDown($event, entry.tab)"
                            @mouseleave="closeTabTooltip(entry.tab.id)"
                            @click="handleTabClick(entry.tab)"
                            @dblclick="handleTabDoubleClick(entry.tab, $event)"
                            @mousedown.middle.prevent="closeTab(entry.tab)"
                          >
                            <TabExecutionStatus :tab="entry.tab">
                              <span class="shrink-0" :class="tabIconClass(entry.tab)">
                                <TabModeIcon :tab="entry.tab" class="h-3.5 w-3.5" />
                              </span>
                            </TabExecutionStatus>
                            <ProductionContextBadge v-if="productionTabs.has(entry.tab.id)" compact :marker="isTabBarCollapsed" :class="isTabBarCollapsed ? 'pointer-events-none absolute bottom-0 left-0' : undefined" />
                            <span v-if="isTabBarCollapsed && isDirtyTab(entry.tab)" class="compact-dirty-tab-marker" aria-hidden="true" />
                            <input
                              v-if="editingTabId === entry.tab.id && !isTabBarCollapsed"
                              v-model="editingTitle"
                              :data-tab-title-input="entry.tab.id"
                              :aria-label="t('contextMenu.renameTab')"
                              class="h-5 min-w-0 flex-1 rounded border border-ring bg-background px-1.5 text-xs font-normal text-foreground outline-none"
                              @click.stop
                              @mousedown.stop
                              @keydown.enter.prevent="commitRenameTab(entry.tab)"
                              @keydown.escape.prevent="cancelRenameTab"
                              @blur="commitRenameTab(entry.tab)"
                            />
                            <span v-else-if="!isTabBarCollapsed" class="inline-flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden text-foreground">
                              <span v-if="isDirtyTab(entry.tab)" aria-hidden="true" class="dirty-tab-marker">*</span>
                              <span class="flex min-w-0 flex-1 items-center overflow-hidden">
                                <span class="min-w-0 truncate" :style="tabTitleStyle(entry.tab)" data-tab-title-base>{{ tabTitleBase(entry.tab) }}</span>
                                <span v-if="tabTitleSuffixText(entry.tab)" class="tab-title-suffix max-w-full shrink-0 overflow-hidden pl-1 text-ellipsis whitespace-nowrap" :style="tabTitleStyle(entry.tab)" data-tab-title-suffix>{{ tabTitleSuffixText(entry.tab) }}</span>
                              </span>
                            </span>
                            <ReadOnlySessionControl v-if="!isTabBarCollapsed" :connection-id="entry.tab.connectionId" compact />
                            <button
                              v-if="entry.tab.pinned && !isTabBarCollapsed"
                              class="rounded p-0.5 text-primary hover:bg-muted-foreground/20 shrink-0"
                              :aria-label="t('contextMenu.unpinTab')"
                              :title="t('contextMenu.unpinTab')"
                              @pointerdown.stop
                              @click.stop="queryStore.togglePinnedTab(entry.tab.id)"
                            >
                              <Pin class="h-3 w-3 fill-current" aria-hidden="true" />
                            </button>
                            <button v-if="!isTabBarCollapsed" class="tab-close-button rounded hover:bg-muted-foreground/20 p-0.5 shrink-0" :aria-label="t('contextMenu.closeTab')" :title="t('contextMenu.closeTab')" @pointerdown.stop @click.stop="closeTab(entry.tab)">
                              <X class="h-3 w-3" />
                            </button>
                            <!-- The collapsed rail has no row width for the label or the trailing
                                 close button (#12942); overlay it so a tab can be closed without
                                 expanding the rail and switching to it first. -->
                            <button v-else class="compact-close-tab-button" :aria-label="t('contextMenu.closeTab')" :title="t('contextMenu.closeTab')" @pointerdown.stop @click.stop="closeTab(entry.tab)">
                              <X class="h-2.5 w-2.5" />
                            </button>
                          </div>
                        </TooltipTrigger>
                        <TooltipContent v-if="isConnectionlessPluginTab(entry.tab)" :side="tabTooltipSide" data-plugin-title-tooltip>
                          {{ tabTitleText(entry.tab) }}
                        </TooltipContent>
                        <TooltipContent v-else :side="tabTooltipSide" surface="popover" class="grid w-max min-w-40 max-w-[min(28rem,calc(100vw-24px))] grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 gap-y-1 p-2 text-xs leading-5">
                          <template v-for="line in tabTooltipLines(entry.tab, t)" :key="line.label">
                            <span class="whitespace-nowrap text-muted-foreground">{{ line.label }}</span>
                            <span class="min-w-0 whitespace-pre-wrap break-all font-mono text-foreground/90">{{ line.value }}</span>
                          </template>
                        </TooltipContent>
                      </Tooltip>
                    </div>
                  </CustomContextMenu>
                </template>
                <template v-if="!section.pinned && showSpecialPageTabs && !isTwoRowLayout">
                  <CustomContextMenu v-if="specialPageTabs?.pluginCenterOpen" :items="getSpecialPageTabMenuItems('pluginCenter')" v-slot="{ onContextMenu }">
                    <Tooltip :delay-duration="tabHoverTooltipDelayMs" :open="openTabTooltipId === 'special:plugin-center'" @update:open="updateTabTooltipOpen('special:plugin-center', $event)">
                      <TooltipTrigger as-child>
                        <div
                          data-plugin-center-tab
                          class="app-tab-pill group flex shrink-0 cursor-default items-center gap-1 px-2 text-xs transition-colors whitespace-nowrap select-none"
                          :class="specialPageTabClass(!!specialPageTabs?.pluginCenterActive)"
                          :style="specialPageTabStyle(!!specialPageTabs?.pluginCenterActive)"
                          :data-active-tab="specialPageTabs?.pluginCenterActive"
                          :aria-label="t('toolbar.pluginCenter')"
                          :aria-pressed="!!specialPageTabs?.pluginCenterActive"
                          role="button"
                          tabindex="0"
                          @mouseleave="closeTabTooltip('special:plugin-center')"
                          @click="emit('activate-plugin-center')"
                          @keydown.enter.self.prevent="emit('activate-plugin-center')"
                          @keydown.space.self.prevent="emit('activate-plugin-center')"
                          @contextmenu="onContextMenu"
                          @mousedown.middle.prevent="emit('close-plugin-center')"
                        >
                          <PlugZap class="h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
                          <span v-if="!isTabBarCollapsed" class="min-w-0 flex-1 truncate">{{ t("toolbar.pluginCenter") }}</span>
                          <button v-if="!isTabBarCollapsed" class="tab-close-button shrink-0 rounded p-0.5 hover:bg-muted-foreground/20" :aria-label="t('common.close')" :title="t('common.close')" @click.stop="emit('close-plugin-center')">
                            <X class="h-3 w-3" />
                          </button>
                        </div>
                      </TooltipTrigger>
                      <TooltipContent :side="tabTooltipSide">{{ t("toolbar.pluginCenter") }}</TooltipContent>
                    </Tooltip>
                  </CustomContextMenu>
                  <CustomContextMenu v-if="specialPageTabs?.settingsOpen" :items="getSpecialPageTabMenuItems('settings')" v-slot="{ onContextMenu }">
                    <div
                      data-settings-page-tab
                      class="app-tab-pill group flex shrink-0 cursor-default items-center gap-1 px-2 text-xs transition-colors whitespace-nowrap select-none"
                      :class="specialPageTabClass(!!specialPageTabs?.settingsActive)"
                      :style="specialPageTabStyle(!!specialPageTabs?.settingsActive)"
                      :data-active-tab="specialPageTabs?.settingsActive"
                      :title="t('settings.title')"
                      :aria-label="t('settings.title')"
                      :aria-pressed="!!specialPageTabs?.settingsActive"
                      role="button"
                      tabindex="0"
                      @click="emit('activate-settings')"
                      @keydown.enter.self.prevent="emit('activate-settings')"
                      @keydown.space.self.prevent="emit('activate-settings')"
                      @contextmenu="onContextMenu"
                      @mousedown.middle.prevent="emit('close-settings')"
                    >
                      <Settings class="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                      <span v-if="!isTabBarCollapsed" class="min-w-0 flex-1 truncate">{{ t("settings.title") }}</span>
                      <button v-if="!isTabBarCollapsed" class="tab-close-button shrink-0 rounded p-0.5 hover:bg-muted-foreground/20" :aria-label="t('common.close')" :title="t('common.close')" @click.stop="emit('close-settings')">
                        <X class="h-3 w-3" />
                      </button>
                    </div>
                  </CustomContextMenu>
                  <CustomContextMenu v-if="specialPageTabs?.driverStoreOpen" :items="getSpecialPageTabMenuItems('driverStore')" v-slot="{ onContextMenu }">
                    <div
                      data-driver-store-tab
                      class="app-tab-pill group flex shrink-0 cursor-default items-center gap-1 px-2 text-xs transition-colors whitespace-nowrap select-none"
                      :class="specialPageTabClass(!!specialPageTabs?.driverStoreActive)"
                      :style="specialPageTabStyle(!!specialPageTabs?.driverStoreActive)"
                      :data-active-tab="specialPageTabs?.driverStoreActive"
                      :title="t('toolbar.driverManager')"
                      :aria-label="t('toolbar.driverManager')"
                      :aria-pressed="!!specialPageTabs?.driverStoreActive"
                      role="button"
                      tabindex="0"
                      @click="emit('activate-driver-store')"
                      @keydown.enter.self.prevent="emit('activate-driver-store')"
                      @keydown.space.self.prevent="emit('activate-driver-store')"
                      @contextmenu="onContextMenu"
                      @mousedown.middle.prevent="emit('close-driver-store')"
                    >
                      <Package class="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                      <span v-if="!isTabBarCollapsed" class="min-w-0 flex-1 truncate">{{ t("toolbar.driverManager") }}</span>
                      <span v-if="!isTabBarCollapsed && (specialPageTabs?.driverUpdateCount ?? 0) > 0" class="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-medium leading-none text-white" :aria-label="t('toolbar.updatableDriverCount')">
                        {{ (specialPageTabs?.driverUpdateCount ?? 0) > 99 ? "99+" : specialPageTabs?.driverUpdateCount }}
                      </span>
                      <button v-if="!isTabBarCollapsed" class="tab-close-button shrink-0 rounded p-0.5 hover:bg-muted-foreground/20" :aria-label="t('common.close')" :title="t('common.close')" @click.stop="emit('close-driver-store')">
                        <X class="h-3 w-3" />
                      </button>
                    </div>
                  </CustomContextMenu>
                </template>
                <div v-if="!section.pinned" :class="tabTailDragRegionClass" data-tauri-drag-region="false" />
              </div>
            </div>
          </template>
        </div>
      </div>
      <Tooltip v-if="!isVerticalLayout && canNewQuery">
        <TooltipTrigger as-child>
          <button
            type="button"
            data-new-query-tab
            class="tab-bar-action-button inline-flex shrink-0 self-center items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            :class="isNewQueryActionOverlay ? ['absolute right-7', 'top-1/2 z-30 -translate-y-1/2'] : 'mx-0.5'"
            :aria-label="t('toolbar.newQuery')"
            @click="toolbar?.newQuery(groupId)"
          >
            <FilePlus2 class="h-4 w-4" />
          </button>
        </TooltipTrigger>
        <TooltipContent>{{ t("toolbar.newQuery") }}</TooltipContent>
      </Tooltip>
      <div v-if="showOverflowControl" class="tab-overflow-control absolute right-0 top-0 z-30 flex h-full items-center">
        <Popover v-model:open="tabOverflowOpen">
          <PopoverTrigger as-child>
            <button type="button" class="tab-bar-action-button inline-flex shrink-0 items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" :aria-label="t('tabs.openTabs')" :title="t('tabs.openTabs')">
              <ChevronDown class="h-4 w-4" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" class="w-auto min-w-56 max-w-80 gap-0 rounded-[6px] p-1" @click.stop @keydown.stop>
            <div class="relative border-b px-1 pb-1">
              <Search class="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input v-model="tabOverflowSearchQuery" data-group-tab-search-input type="search" :placeholder="t('tabs.searchOpenTabs')" class="h-8 pl-7 text-sm" />
            </div>
            <div class="max-h-[min(70vh,28rem)] overflow-y-auto pt-1">
              <CustomContextMenu v-for="tab in filteredGroupTabs" :key="tab.id" :items="getTabMenuItems(tab)" v-slot="{ onContextMenu }">
                <div
                  class="group flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-left text-sm outline-hidden hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground"
                  :class="isTabActive(tab) ? 'bg-accent/70 text-accent-foreground' : ''"
                  :data-overflow-tab-id="tab.id"
                  :title="tabTitleText(tab)"
                  role="menuitem"
                  tabindex="0"
                  @click="
                    activateTab(tab.id);
                    tabOverflowOpen = false;
                  "
                  @contextmenu="openTabContextMenu($event, onContextMenu)"
                  @keydown.enter.prevent="
                    activateTab(tab.id);
                    tabOverflowOpen = false;
                  "
                >
                  <TabExecutionStatus :tab="tab">
                    <TabModeIcon :tab="tab" class="h-3.5 w-3.5 shrink-0" :class="tabIconClass(tab)" />
                  </TabExecutionStatus>
                  <span class="inline-flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
                    <span v-if="isDirtyTab(tab)" aria-hidden="true" class="dirty-tab-marker">*</span>
                    <span class="flex min-w-0 flex-1 items-center overflow-hidden">
                      <span class="min-w-0 truncate" :style="tabTitleStyle(tab)">{{ tabTitleBase(tab) }}</span>
                      <span v-if="tabTitleSuffixText(tab)" class="tab-title-suffix max-w-full shrink-0 overflow-hidden pl-1 text-ellipsis whitespace-nowrap" :style="tabTitleStyle(tab)">{{ tabTitleSuffixText(tab) }}</span>
                    </span>
                  </span>
                  <ReadOnlySessionControl :connection-id="tab.connectionId" compact />
                  <Pin v-if="tab.pinned" class="h-3 w-3 shrink-0 fill-current text-primary" />
                  <span class="w-5 shrink-0">
                    <button
                      type="button"
                      class="inline-flex rounded p-1 text-muted-foreground opacity-70 hover:bg-muted-foreground/20 hover:text-foreground group-hover:opacity-100"
                      :aria-label="t('contextMenu.closeTab')"
                      :title="t('contextMenu.closeTab')"
                      @click.stop.prevent="queryStore.closeTab(tab.id)"
                      @mousedown.stop
                    >
                      <X class="h-3 w-3" />
                    </button>
                  </span>
                </div>
              </CustomContextMenu>
              <p v-if="filteredGroupTabs.length === 0" class="px-2 py-4 text-center text-sm text-muted-foreground">{{ t("tabs.noMatchingTabs") }}</p>
            </div>
          </PopoverContent>
        </Popover>
      </div>
    </div>
    <!-- Dragging any pane's handle resizes the shared vertical width; every pane follows. -->
    <div v-if="isVerticalLayout && !isTabBarCollapsed" class="panel-resize-handle" :class="settingsStore.editorSettings.tabPlacement === 'right' ? 'panel-resize-handle--left' : 'panel-resize-handle--right'" @pointerdown="emit('start-resize', $event)" />
    <TabMenuPreferencesDialog v-if="tabMenuPreferencesOpen" v-model:open="tabMenuPreferencesOpen" :vertical="isVerticalLayout" />

    <Dialog v-model:open="workspaceOpen">
      <DialogContent class="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>{{ t("tabs.moveWorkspace") }}</DialogTitle>
        </DialogHeader>
        <label class="grid gap-2 text-sm">
          <span class="truncate">{{ workspaceTarget?.title }}</span>
          <Input v-model="workspaceDraft" data-workspace-name maxlength="80" :placeholder="t('tabs.defaultWorkspace')" :aria-label="t('tabs.workspace')" @keydown.enter.prevent="!$event.isComposing && saveWorkspace()" />
          <span class="text-xs text-muted-foreground">{{ t("tabs.workspaceHint") }}</span>
        </label>
        <div class="flex max-h-40 flex-wrap gap-1 overflow-auto">
          <Button v-for="name in new Set(['', ...workspaceChoices.keys()])" :key="name" variant="outline" size="sm" class="max-w-full" @click="workspaceDraft = name">
            <span class="truncate">{{ name || t("tabs.defaultWorkspace") }}</span>
          </Button>
        </div>
        <DialogFooter>
          <Button variant="outline" @click="workspaceOpen = false">{{ t("common.cancel") }}</Button>
          <Button :disabled="workspaceDraft.trim() === tabWorkspace(workspaceTarget)" @click="saveWorkspace">{{ t("common.save") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog v-model:open="tabGroupEditorOpen">
      <DialogContent class="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle class="flex min-w-0 items-center gap-2">
            <span class="h-4 w-1 shrink-0 rounded-full" :style="{ background: editingTabGroupColor || editingTabGroupFallbackColor }" />
            <span class="truncate">{{ t("tabs.editGroupTitle", { name: editingTabGroupDefaultLabel }) }}</span>
          </DialogTitle>
        </DialogHeader>
        <div class="space-y-4">
          <label class="grid gap-1.5 text-sm">
            <span class="font-medium">{{ t("tabs.groupName") }}</span>
            <Input v-model="editingTabGroupName" data-tab-group-name-input maxlength="80" :placeholder="editingTabGroupDefaultLabel" class="h-9" @keydown.enter.prevent="saveTabGroupCustomization" />
          </label>
          <fieldset class="grid gap-2">
            <legend class="text-sm font-medium">{{ t("tabs.groupColor") }}</legend>
            <div class="flex flex-wrap items-center gap-2" :style="tabGroupEditorPreviewStyle">
              <button type="button" class="tab-group-color-option tab-group-color-option--auto" :class="{ 'tab-group-color-option--selected': editingTabGroupColor === '' }" :aria-label="t('tabs.groupColorAuto')" :title="t('tabs.groupColorAuto')" @click="editingTabGroupColor = ''">
                <RotateCcw class="h-3.5 w-3.5" />
              </button>
              <button
                v-for="color in tabGroupPalette"
                :key="color"
                type="button"
                class="tab-group-color-option"
                :class="{ 'tab-group-color-option--selected': editingTabGroupColor === color }"
                :style="{ '--tab-group-option-color': color }"
                :aria-label="color"
                :title="color"
                @click="editingTabGroupColor = color"
              />
              <label
                class="tab-group-custom-color"
                :class="{ 'tab-group-color-option--selected': editingTabGroupColor !== '' && !tabGroupPalette.includes(editingTabGroupColor) }"
                :style="{ '--tab-group-option-color': editingTabGroupColor || editingTabGroupFallbackColor }"
                :title="t('tabs.groupColorCustom')"
              >
                <input type="color" :value="editingTabGroupColor || editingTabGroupFallbackColor" :aria-label="t('tabs.groupColorCustom')" @input="updateCustomTabGroupColor" />
              </label>
            </div>
          </fieldset>
        </div>
        <DialogFooter class="sm:justify-between">
          <Button v-if="editingTabGroupHasCustomization" variant="ghost" class="mr-auto" @click="resetTabGroupCustomization()">{{ t("tabs.resetGroup") }}</Button>
          <div class="flex justify-end gap-2">
            <Button variant="outline" @click="tabGroupEditorOpen = false">{{ t("common.cancel") }}</Button>
            <Button @click="saveTabGroupCustomization">{{ t("common.save") }}</Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog v-model:open="tabSuffixEditorOpen">
      <DialogContent class="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle>{{ t("tabs.suffixDialogTitle") }}</DialogTitle>
        </DialogHeader>
        <div class="space-y-3">
          <label class="grid gap-1.5 text-sm">
            <span class="font-medium">{{ t("tabs.suffixLabel") }}</span>
            <Input v-model="tabSuffixInput" data-tab-suffix-input :maxlength="TAB_TITLE_SUFFIX_MAX_LENGTH" :placeholder="t('tabs.suffixPlaceholder')" class="h-9" @keydown.enter="handleTabSuffixKeydown" />
          </label>
          <p class="text-xs text-muted-foreground">{{ t("tabs.suffixHint") }}</p>
          <p class="text-xs text-muted-foreground" data-tab-suffix-limit>{{ t("tabs.suffixMaxLength", { max: TAB_TITLE_SUFFIX_MAX_LENGTH }) }}</p>
          <p class="break-all rounded-md bg-muted px-2 py-1.5 text-xs" data-tab-suffix-preview>{{ tabSuffixEditorPreview }}</p>
        </div>
        <DialogFooter>
          <Button v-if="tabSuffixEditingTab?.titleSuffix" variant="outline" data-tab-suffix-clear @click="clearTabSuffix">{{ t("common.clear") }}</Button>
          <Button variant="outline" @click="tabSuffixEditorOpen = false">{{ t("common.cancel") }}</Button>
          <Button data-tab-suffix-save @click="saveTabSuffix">{{ t("common.save") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog v-model:open="tabSuffixDuplicateOpen">
      <DialogContent class="sm:max-w-[400px]" data-tab-suffix-duplicate>
        <DialogHeader>
          <DialogTitle>{{ t("tabs.suffixDuplicateTitle") }}</DialogTitle>
        </DialogHeader>
        <p class="break-all text-sm text-muted-foreground">{{ t("tabs.suffixDuplicateMessage", { title: tabSuffixDuplicateTitle }) }}</p>
        <DialogFooter>
          <Button variant="outline" data-tab-suffix-duplicate-back @click="backToTabSuffixEditor">{{ t("tabs.suffixDuplicateBack") }}</Button>
          <Button data-tab-suffix-duplicate-confirm @click="confirmDuplicateTabSuffix">{{ t("tabs.suffixDuplicateUseAnyway") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>
