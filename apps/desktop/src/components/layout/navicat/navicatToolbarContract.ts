import { h, type Component } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { AppWindow, PanelsTopLeft, Pencil } from "@lucide/vue";
import type { LightDropdownItem } from "@/components/ui/LightDropdown.vue";
import type { AppThemeMode } from "@/lib/app/appTheme";
import { isWindows } from "@/lib/backend/platform";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";

export interface WorkspaceWindowTarget {
  label: string;
  title: string;
}

/**
 * Exact 31-prop compatibility contract matching `AppToolbar.vue`.
 * Every prop name, optionality, and type MUST stay 1:1 with `AppToolbar.vue`.
 */
export interface AppToolbarCompatProps {
  isDark: boolean;
  themeMode: AppThemeMode;
  workspaceWindowLabel?: string;
  workspaceWindowTargets?: WorkspaceWindowTarget[];
  workspaceWindowNames?: Readonly<Record<string, string>>;
  showSidebarExpand?: boolean;
  showAiPanel: boolean;
  activeAiRunCount: number;
  /** Runs awaiting a write confirmation; the badge turns amber to outrank the plain active count. */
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
}

/**
 * Shell-specific props added by `NavicatHeaderShell.vue` on top of `AppToolbarCompatProps`.
 */
export interface NavicatHeaderShellProps extends AppToolbarCompatProps {
  menuBarCollapsed?: boolean;
  sidebarOpen?: boolean;
}

/**
 * Exact 27-emit compatibility contract matching `AppToolbar.vue`.
 */
export interface AppToolbarCompatEmits {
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
}

/**
 * Emits for `NavicatHeaderShell.vue`: all 27 `AppToolbar.vue` emits plus 3 Navicat shell emits.
 */
export interface NavicatHeaderShellEmits extends AppToolbarCompatEmits {
  "toggle-menu-bar": [];
  "toggle-sidebar": [];
  "switch-to-dbx-shell": [];
}

export interface NavicatStatusBarProps {
  isDark: boolean;
  themeMode: AppThemeMode;
}

export interface NavicatStatusBarEmits {
  "set-theme-mode": [mode: AppThemeMode];
  "switch-to-dbx-shell": [];
}

export interface NavicatWindowControlState {
  isMac: boolean;
  isDesktop: boolean;
  showControls: boolean;
  isMaximized: boolean;
  isFullscreen: boolean;
  isAlwaysOnTop: boolean;
}

export type NavicatRibbonGroupId = "core" | "sqlFiles" | "tools" | "extensions" | "workspace";

export type NavicatRibbonActionKey = "newConnection" | "newQuery" | "sqlFiles" | "sqlLibrary" | "bookmarks" | "transfer" | "schemaDiff" | "dataCompare" | "backups" | "driverStore" | "pluginCenter" | "history" | "ai";

export interface NavicatRibbonActionSpec {
  key: NavicatRibbonActionKey;
  group: NavicatRibbonGroupId;
  defaultWidth: number;
}

export const NAVICAT_RIBBON_GROUP_ORDER: readonly NavicatRibbonGroupId[] = ["core", "sqlFiles", "tools", "extensions", "workspace"];

export const NAVICAT_RIBBON_ACTION_SPECS: readonly NavicatRibbonActionSpec[] = [
  { key: "newConnection", group: "core", defaultWidth: 64 },
  { key: "newQuery", group: "core", defaultWidth: 64 },
  { key: "sqlFiles", group: "sqlFiles", defaultWidth: 64 },
  { key: "sqlLibrary", group: "sqlFiles", defaultWidth: 64 },
  { key: "bookmarks", group: "sqlFiles", defaultWidth: 62 },
  { key: "transfer", group: "tools", defaultWidth: 66 },
  { key: "schemaDiff", group: "tools", defaultWidth: 66 },
  { key: "dataCompare", group: "tools", defaultWidth: 66 },
  { key: "backups", group: "tools", defaultWidth: 62 },
  { key: "driverStore", group: "extensions", defaultWidth: 64 },
  { key: "pluginCenter", group: "extensions", defaultWidth: 64 },
  { key: "history", group: "workspace", defaultWidth: 62 },
  { key: "ai", group: "workspace", defaultWidth: 62 },
];

/**
 * Priority order in which ribbon actions overflow into the "More" dropdown as horizontal space shrinks.
 * Items earlier in the list collapse first (lower-frequency groups first);
 * `newConnection` and `newQuery` are core actions and never overflow.
 */
export const NAVICAT_RIBBON_OVERFLOW_PRIORITY: readonly NavicatRibbonActionKey[] = ["pluginCenter", "driverStore", "backups", "dataCompare", "schemaDiff", "bookmarks", "sqlLibrary", "sqlFiles", "history", "transfer", "ai"];

export type NavicatRibbonUtilityKey = "immediateSync" | "alwaysOnTop" | "theme" | "checkUpdates";

export const NAVICAT_RIBBON_UTILITY_OVERFLOW_PRIORITY: readonly NavicatRibbonUtilityKey[] = ["immediateSync", "alwaysOnTop", "theme", "checkUpdates"];

export const NAVICAT_MIN_DRAG_SPACER_PX = 40;
export const NAVICAT_MORE_BUTTON_WIDTH_PX = 52;
export const NAVICAT_MORE_BUTTON_COMPACT_WIDTH_PX = 36;
export const NAVICAT_RIBBON_COMPACT_ITEM_WIDTH_PX = 38;
export const NAVICAT_RIBBON_ITEM_GAP_PX = 4;
export const NAVICAT_RIBBON_GROUP_GAP_PX = 8;
export const NAVICAT_RIBBON_SEPARATOR_WIDTH_PX = 1;
export const NAVICAT_RIBBON_HORIZONTAL_PADDING_PX = 16;
export const NAVICAT_RIBBON_UTILITY_DEFAULT_WIDTH_PX = 30;

export interface NavicatRibbonLayoutInput {
  containerWidth: number;
  leftFixedWidth: number;
  rightUtilityWidth: number;
  hasAlwaysMoreItems: boolean;
  enabledKeys: readonly NavicatRibbonActionKey[];
  measuredWidths?: ReadonlyMap<NavicatRibbonActionKey, number>;
  minDragSpacerPx?: number;
  horizontalPaddingPx?: number;
  moreButtonWidthPx?: number;
  secondaryUtilityKeys?: readonly NavicatRibbonUtilityKey[];
  measuredUtilityWidths?: ReadonlyMap<NavicatRibbonUtilityKey, number>;
}

export interface NavicatRibbonLayoutResult {
  visibleKeys: ReadonlySet<NavicatRibbonActionKey>;
  overflowedKeys: readonly NavicatRibbonActionKey[];
  compactMode: boolean;
  overflowedUtilityKeys: readonly NavicatRibbonUtilityKey[];
}

function measureVisibleRibbonWidth(visibleKeys: ReadonlySet<NavicatRibbonActionKey>, measuredWidths?: ReadonlyMap<NavicatRibbonActionKey, number>, compactMode = false): { width: number; groupCount: number } {
  let width = 0;
  let visibleGroupCount = 0;

  for (const group of NAVICAT_RIBBON_GROUP_ORDER) {
    const groupSpecs = NAVICAT_RIBBON_ACTION_SPECS.filter((spec) => spec.group === group && visibleKeys.has(spec.key));
    if (groupSpecs.length === 0) continue;

    if (visibleGroupCount > 0) {
      width += NAVICAT_RIBBON_GROUP_GAP_PX * 2 + NAVICAT_RIBBON_SEPARATOR_WIDTH_PX;
    }

    groupSpecs.forEach((spec, index) => {
      if (index > 0) width += NAVICAT_RIBBON_ITEM_GAP_PX;
      const measured = measuredWidths?.get(spec.key);
      const baseWidth = measured && measured > 0 ? measured : spec.defaultWidth;
      width += compactMode ? NAVICAT_RIBBON_COMPACT_ITEM_WIDTH_PX : baseWidth;
    });

    visibleGroupCount++;
  }

  return { width, groupCount: visibleGroupCount };
}

/**
 * Deterministically partitions Navicat ribbon actions into visible vs overflowed keys
 * so the ribbon never wraps or triggers horizontal scrolling (including at 760px, 600px,
 * and 200% zoom widths), while preserving Connection, New Query, More, Settings,
 * WindowControls, and >= 40px drag space.
 */
export function computeNavicatRibbonLayout(input: NavicatRibbonLayoutInput): NavicatRibbonLayoutResult {
  const enabledSet = new Set<NavicatRibbonActionKey>(input.enabledKeys);
  const visibleKeys = new Set<NavicatRibbonActionKey>(enabledSet);
  const overflowedKeys: NavicatRibbonActionKey[] = [];

  if (input.containerWidth <= 0) {
    return {
      visibleKeys,
      overflowedKeys,
      compactMode: false,
      overflowedUtilityKeys: [],
    };
  }

  const minDragSpacer = input.minDragSpacerPx ?? NAVICAT_MIN_DRAG_SPACER_PX;
  const horizontalPadding = input.horizontalPaddingPx ?? NAVICAT_RIBBON_HORIZONTAL_PADDING_PX;
  const baseBudget = input.containerWidth - input.leftFixedWidth - input.rightUtilityWidth - minDragSpacer - horizontalPadding;

  const neededWidth = (compactMode: boolean, hasOverflowedUtilities: boolean): number => {
    const { width: actionsWidth, groupCount } = measureVisibleRibbonWidth(visibleKeys, input.measuredWidths, compactMode);
    const needsMore = input.hasAlwaysMoreItems || overflowedKeys.length > 0 || hasOverflowedUtilities;
    const normalMoreWidth = Math.max(NAVICAT_MORE_BUTTON_WIDTH_PX, input.moreButtonWidthPx ?? 0);
    const moreButtonWidth = compactMode ? NAVICAT_MORE_BUTTON_COMPACT_WIDTH_PX : normalMoreWidth;
    const moreSeparator = groupCount > 0 ? NAVICAT_RIBBON_GROUP_GAP_PX * 2 + NAVICAT_RIBBON_SEPARATOR_WIDTH_PX : 0;
    const moreReserve = needsMore ? moreSeparator + moreButtonWidth : 0;
    return actionsWidth + moreReserve;
  };

  if (neededWidth(false, false) <= baseBudget) {
    return { visibleKeys, overflowedKeys, compactMode: false, overflowedUtilityKeys: [] };
  }

  for (const key of NAVICAT_RIBBON_OVERFLOW_PRIORITY) {
    if (!visibleKeys.has(key)) continue;
    visibleKeys.delete(key);
    overflowedKeys.push(key);
    if (neededWidth(false, false) <= baseBudget) {
      return { visibleKeys, overflowedKeys, compactMode: false, overflowedUtilityKeys: [] };
    }
  }

  if (neededWidth(true, false) <= baseBudget) {
    return { visibleKeys, overflowedKeys, compactMode: true, overflowedUtilityKeys: [] };
  }

  const overflowedUtilityKeys: NavicatRibbonUtilityKey[] = [];
  if (input.secondaryUtilityKeys && input.secondaryUtilityKeys.length > 0) {
    const availableUtilities = new Set<NavicatRibbonUtilityKey>(input.secondaryUtilityKeys);
    let reclaimedWidth = 0;
    for (const utilityKey of NAVICAT_RIBBON_UTILITY_OVERFLOW_PRIORITY) {
      if (!availableUtilities.has(utilityKey)) continue;
      overflowedUtilityKeys.push(utilityKey);
      const measured = input.measuredUtilityWidths?.get(utilityKey);
      reclaimedWidth += measured && measured > 0 ? measured : NAVICAT_RIBBON_UTILITY_DEFAULT_WIDTH_PX;
      if (neededWidth(true, true) <= baseBudget + reclaimedWidth) {
        break;
      }
    }
  }

  return {
    visibleKeys,
    overflowedKeys,
    compactMode: true,
    overflowedUtilityKeys,
  };
}

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.:-]*:\/\//;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const BRACKETED_IPV6_WITH_PORT_RE = /^\[[^\]]+\]:\d+$/;
const BRACKETED_IPV6_RE = /^\[[^\]]+\]$/;
const HOST_WITH_PORT_RE = /^[^:]+:\d+$/;

function stripNonUrlCredentials(segment: string): string {
  const atIndex = segment.lastIndexOf("@");
  return atIndex >= 0 ? segment.slice(atIndex + 1).trim() : segment;
}

function stripQueryAndHash(value: string): string {
  const queryIndex = value.indexOf("?");
  const hashIndex = value.indexOf("#");
  let cutIndex = value.length;
  if (queryIndex >= 0) cutIndex = Math.min(cutIndex, queryIndex);
  if (hashIndex >= 0) cutIndex = Math.min(cutIndex, hashIndex);
  return value.slice(0, cutIndex).trim();
}

/**
 * Formats a connection endpoint for display in the Navicat status bar:
 * - Redacts any embedded URL or host credentials (`user:pass@host`) and strips URL query/hash parameters.
 * - Brackets raw IPv6 literals when appending a port without double-bracketing.
 * - Preserves URLs, file paths, multi-host comma lists, and hosts with explicit ports
 *   without appending a redundant `:port`.
 */
export function formatNavicatStatusEndpoint(host: string | null | undefined, port?: number | null): string {
  const trimmed = host?.trim();
  if (!trimmed) return "—";

  const hasValidPort = typeof port === "number" && Number.isFinite(port) && port > 0;

  if (URL_SCHEME_RE.test(trimmed)) {
    const withoutQueryOrHash = stripQueryAndHash(trimmed);
    return withoutQueryOrHash.replace(/^([a-zA-Z][a-zA-Z0-9+.:-]*:\/\/)[^/?#]*@/, "$1");
  }

  const isExplicitFilePath = trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../") || trimmed.startsWith("~") || trimmed.startsWith("\\\\") || WINDOWS_DRIVE_RE.test(trimmed);

  if (isExplicitFilePath) {
    return trimmed;
  }

  const sanitized = stripQueryAndHash(trimmed);
  if (!sanitized) return "—";

  if (sanitized.includes("/") || sanitized.includes("\\")) {
    return sanitized.replace(/^[^/\\]*@/, "");
  }

  if (sanitized.includes(",")) {
    return sanitized
      .split(",")
      .map((part) => stripNonUrlCredentials(part.trim()))
      .filter(Boolean)
      .join(",");
  }

  const cleanHost = stripNonUrlCredentials(sanitized);
  if (!cleanHost) return "—";

  if (BRACKETED_IPV6_WITH_PORT_RE.test(cleanHost)) {
    return cleanHost;
  }

  if (BRACKETED_IPV6_RE.test(cleanHost)) {
    return hasValidPort ? `${cleanHost}:${port}` : cleanHost;
  }

  const firstColon = cleanHost.indexOf(":");
  if (firstColon !== -1 && cleanHost.indexOf(":", firstColon + 1) !== -1) {
    return hasValidPort ? `[${cleanHost}]:${port}` : cleanHost;
  }

  if (HOST_WITH_PORT_RE.test(cleanHost)) {
    return cleanHost;
  }

  return hasValidPort ? `${cleanHost}:${port}` : cleanHost;
}

export const CONSOLIDATE_WORKSPACE_WINDOWS = "__consolidate-workspace-windows__";

export function collectWorkspaceWindowLabels(currentLabel?: string, targets?: readonly WorkspaceWindowTarget[]): string[] {
  return [...new Set([currentLabel, ...(targets ?? []).map((target) => target.label)])].filter((label): label is string => Boolean(label));
}

export function getDetachedWorkspaceWindowLabels(labels: readonly string[]): string[] {
  return labels.filter((label) => label !== "main").sort();
}

export function defaultWorkspaceWindowName(label: string, detachedLabels: readonly string[], t: (key: string, params?: Record<string, unknown>) => string): string {
  return label === "main" ? t("contextMenu.mainWindow") : t("contextMenu.detachedWindow", { number: detachedLabels.indexOf(label) + 1 });
}

export function resolveWorkspaceWindowName(label: string, workspaceWindowNames: Readonly<Record<string, string>> | undefined, detachedLabels: readonly string[], t: (key: string, params?: Record<string, unknown>) => string): string {
  return workspaceWindowNames?.[label] || defaultWorkspaceWindowName(label, detachedLabels, t);
}

export function buildWorkspaceWindowDropdownItems(currentLabel: string | undefined, targets: readonly WorkspaceWindowTarget[] | undefined, workspaceWindowNames: Readonly<Record<string, string>> | undefined, t: (key: string, params?: Record<string, unknown>) => string): LightDropdownItem[] {
  if (!currentLabel) return [];
  const allLabels = collectWorkspaceWindowLabels(currentLabel, targets);
  const detachedLabels = getDetachedWorkspaceWindowLabels(allLabels);
  const items: LightDropdownItem[] = allLabels.map((value) => {
    const label = resolveWorkspaceWindowName(value, workspaceWindowNames, detachedLabels, t);
    return {
      label,
      value,
      title: label,
      icon: value === "main" ? AppWindow : PanelsTopLeft,
      disabled: value === currentLabel,
      trailingAction: {
        label: t("contextMenu.renameWorkspaceWindow", { name: label }),
        icon: Pencil,
      },
    };
  });

  if (currentLabel === "main" && detachedLabels.length > 0) {
    items.push({
      label: t("contextMenu.consolidateWorkspaceWindows"),
      value: CONSOLIDATE_WORKSPACE_WINDOWS,
      title: t("contextMenu.consolidateWorkspaceWindows"),
      icon: PanelsTopLeft,
      separatorBefore: true,
    });
  }

  return items;
}

export type TranslateFn = (key: string, named?: Record<string, unknown>) => string;
export type TranslateExistsFn = (key: string) => boolean;

function interpolateFallback(template: string, params?: Record<string, unknown>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const value = params[key];
    return value === undefined || value === null ? "" : String(value);
  });
}

/**
 * Safely resolves a `navicat.*` i18n key when present, falling back cleanly to an existing DBX key
 * or literal fallback string so Track B compiles and renders with zero missing-key warnings.
 */
export function resolveNavicatText(t: TranslateFn, te: TranslateExistsFn, primaryKey: string, fallbackText: string, params?: Record<string, unknown>, secondaryKey?: string): string {
  if (te(primaryKey)) {
    return params ? t(primaryKey, params) : t(primaryKey);
  }
  if (secondaryKey && te(secondaryKey)) {
    return params ? t(secondaryKey, params) : t(secondaryKey);
  }
  return interpolateFallback(fallbackText, params);
}

/**
 * Reusable GitHub glyph icon matching `AppToolbar.vue`.
 */
export const GithubGlyphIcon: Component = {
  name: "GithubGlyphIcon",
  render() {
    return h("svg", { class: "h-4 w-4", viewBox: "0 0 24 24", fill: "currentColor", "aria-hidden": "true" }, [
      h("path", {
        d: "M12 0C5.37 0 0 5.37 0 12c0 5.3 3.438 9.8 8.205 11.387.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.09-.745.083-.729.083-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 21.795 24 17.295 24 12 24 5.37 18.627 0 12 0z",
      }),
    ]);
  },
};

const WINDOW_DRAG_THRESHOLD_PX = 4;

/**
 * Reuses the exact Tauri Windows pointer drag + non-Windows native drag region +
 * double-click maximize behavior from `AppToolbar.vue`.
 */
export function createNavicatWindowDragHandlers(options: { isDesktop: boolean; onToggleMaximize: () => void | Promise<void> }) {
  const isDesktop = options.isDesktop && isTauriRuntime();
  const useWindowsDrag = isDesktop && isWindows();
  const nativeDragRegion = isDesktop && !useWindowsDrag ? "" : undefined;
  let dragStart: { pointerId: number; x: number; y: number } | undefined;

  function resolveDragTarget(event: MouseEvent): HTMLElement | undefined {
    const { target, currentTarget } = event;
    if (target instanceof HTMLElement && (target === currentTarget || target.hasAttribute("data-navicat-drag-surface"))) {
      return target;
    }
    return undefined;
  }

  function onPointerDown(event: PointerEvent) {
    if (!useWindowsDrag || !isTauriRuntime() || !event.isPrimary || event.button !== 0) return;
    const target = resolveDragTarget(event);
    if (!target) return;
    dragStart = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    target.setPointerCapture?.(event.pointerId);
  }

  function clearDrag(event: PointerEvent) {
    if (dragStart?.pointerId === event.pointerId) {
      dragStart = undefined;
    }
  }

  function onPointerMove(event: PointerEvent) {
    if (!isTauriRuntime()) {
      clearDrag(event);
      return;
    }
    const start = dragStart;
    if (start?.pointerId !== event.pointerId) return;
    if ((event.buttons & 1) === 0) {
      clearDrag(event);
      return;
    }
    if (Math.max(Math.abs(event.clientX - start.x), Math.abs(event.clientY - start.y)) < WINDOW_DRAG_THRESHOLD_PX) {
      return;
    }

    clearDrag(event);
    void getCurrentWindow()
      .startDragging()
      .catch(() => {});
  }

  function onDoubleClick(event: MouseEvent) {
    if (!isDesktop || !isTauriRuntime()) return;
    if (useWindowsDrag) {
      if (resolveDragTarget(event)) {
        void options.onToggleMaximize();
      }
      return;
    }
    const target = event.target;
    if (target instanceof HTMLElement && target.closest("button, [role='button'], a, input")) {
      return;
    }
    void options.onToggleMaximize();
  }

  return {
    useWindowsDrag,
    nativeDragRegion,
    onPointerDown,
    onPointerMove,
    clearDrag,
    onDoubleClick,
  };
}
