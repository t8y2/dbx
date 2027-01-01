// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPinia, disposePinia } from "pinia";
import { createApp, h, nextTick, reactive, type Component } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import en from "@/i18n/locales/en";

import NavicatHeaderShell from "../NavicatHeaderShell.vue";
import NavicatStatusBar from "../NavicatStatusBar.vue";
import { computeNavicatRibbonLayout, type NavicatHeaderShellProps, type NavicatRibbonActionKey, type NavicatRibbonLayoutResult, NAVICAT_RIBBON_ACTION_SPECS, NAVICAT_RIBBON_UTILITY_OVERFLOW_PRIORITY } from "../navicatToolbarContract";

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/export/ExportProgressPopover.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/plugins/PluginShortcutToolbar.vue", () => ({ default: { render: () => null } }));

interface StatusConnection {
  name: string;
  host: string;
  port: number;
  database?: string;
  default_schema?: string;
}

interface StatusTab {
  id: string;
  connectionId: string;
  database?: string;
  schema?: string;
}

const statusConnections = reactive({
  activeConnectionId: null as string | null,
  connectedIds: new Set<string>(),
  configs: new Map<string, StatusConnection>(),
  getConfig(id: string) {
    return this.configs.get(id);
  },
});
const statusQuery = reactive({ activeTabId: null as string | null, tabs: [] as StatusTab[] });

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => statusConnections }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => statusQuery }));

const headerDefaults = {
  isDark: false,
  themeMode: "light",
  showAiPanel: false,
  activeAiRunCount: 0,
  awaitingAiRunCount: 0,
  showHistory: false,
  showSqlLibrary: false,
  sqlLibrarySaveFeedbackId: 0,
  showSqlFilePanel: false,
  showDriverStore: false,
  showPluginCenter: false,
  showSettingsPage: false,
  checkingUpdates: false,
  hasUpdateAvailable: false,
  isDownloadingUpdate: false,
  downloadProgress: null,
  updateReadyToInstall: false,
  updateReady: false,
  agentDriverUpdateCount: 0,
  hasMcpUpdateAvailable: false,
  hasConnections: true,
  canNewQuery: true,
  hasSqlFileConnections: false,
  immediateSyncing: false,
} satisfies NavicatHeaderShellProps;

const unmounts: (() => void)[] = [];

function mount(component: Component, props: () => Record<string, unknown>, messages = { en }) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const pinia = createPinia();
  const app = createApp({
    render: () => h(TooltipProvider, null, { default: () => h(component, props()) }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages }));
  app.mount(host);
  unmounts.push(() => {
    app.unmount();
    disposePinia(pinia);
    host.remove();
  });
  return host;
}

function find<T extends Element>(scope: ParentNode, selector: string) {
  const element = scope.querySelector<T>(selector);
  if (!element) throw new Error("Missing element " + selector);
  return element;
}

async function click(scope: ParentNode, selector: string) {
  find<HTMLButtonElement>(scope, selector).click();
  await nextTick();
}

function textAt(scope: ParentNode, selector: string) {
  return find(scope, selector).textContent?.trim();
}

async function openMenu(scope: ParentNode, label: string) {
  await click(scope, 'button[aria-haspopup="menu"][aria-label="' + label + '"]');
  return find<HTMLElement>(document.body, '[role="menu"]');
}

function menuItem(menu: HTMLElement, label: string) {
  const items = menu.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]');
  const item = [...items].find((candidate) => candidate.textContent?.trim() === label);
  if (!item) throw new Error("Missing menu item " + label + ". Available: " + [...items].map((candidate) => candidate.textContent?.trim()).join(", "));
  return item;
}

async function chooseMenuItem(scope: ParentNode, menuLabel: string, itemLabel: string) {
  menuItem(await openMenu(scope, menuLabel), itemLabel).click();
  await nextTick();
}

function ribbonAction(action: NavicatRibbonActionKey) {
  return '[data-navicat-ribbon-item="' + action + '"]';
}

function simulateRibbonWidth(width: number, leftFixedWidth: number, rightUtilityWidth: number) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches("[data-navicat-ribbon]") ? width : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    if (this.matches("[data-navicat-ribbon-utilities]")) return rightUtilityWidth;
    if (this.matches("[data-navicat-ribbon] > div:first-child")) return leftFixedWidth;
    return 0;
  });
}

beforeEach(() => {
  localStorage.clear();
  statusConnections.activeConnectionId = null;
  statusConnections.connectedIds.clear();
  statusConnections.configs.clear();
  statusQuery.activeTabId = null;
  statusQuery.tabs = [];
});

afterEach(() => {
  for (const unmount of unmounts.splice(0).reverse()) unmount();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

const actionKeys = NAVICAT_RIBBON_ACTION_SPECS.map(({ key }) => key);
const measuredWidths = new Map<NavicatRibbonActionKey, number>(actionKeys.map((key) => [key, key === "newConnection" ? 96 : 72]));

// Model the rendered row's minimum widths. happy-dom doesn't lay out flexboxes.
function ribbonActionsWidth(layout: NavicatRibbonLayoutResult) {
  const groups = new Map<string, number[]>();
  for (const { key, group, defaultWidth } of NAVICAT_RIBBON_ACTION_SPECS) {
    if (!layout.visibleKeys.has(key)) continue;
    const measured = measuredWidths.get(key) ?? defaultWidth;
    const widths = groups.get(group) ?? [];
    widths.push(layout.compactMode ? 38 : measured);
    groups.set(group, widths);
  }
  const groupWidths = [...groups.values()].map((widths) => widths.reduce((total, width) => total + width, 0) + (widths.length - 1) * 4);
  // More is a separate group. A divider and two 8px gaps accompany each boundary.
  return groupWidths.reduce((total, width) => total + width, 0) + groups.size * 17 + (layout.compactMode ? 36 : 52);
}

describe("computeNavicatRibbonLayout", () => {
  const leftFixedWidth = 108;
  // Settings shares the measured utility cluster with the other right-hand controls.
  const rightUtilityWidth = 246;

  it.each([600, 760, 900, 1280])("fits %ipx with fixed controls, More, and at least 40px of drag space", (containerWidth) => {
    const layout = computeNavicatRibbonLayout({
      containerWidth,
      leftFixedWidth,
      rightUtilityWidth,
      hasAlwaysMoreItems: true,
      enabledKeys: actionKeys,
      measuredWidths,
    });
    expect(layout.visibleKeys.has("newConnection")).toBe(true);
    expect(layout.visibleKeys.has("newQuery")).toBe(true);
    expect(layout.overflowedKeys).not.toContain("newConnection");
    expect(layout.overflowedKeys).not.toContain("newQuery");
    expect([...layout.visibleKeys, ...layout.overflowedKeys].sort()).toEqual([...actionKeys].sort());
    const dragSpace = containerWidth - leftFixedWidth - rightUtilityWidth - 16 - ribbonActionsWidth(layout);
    expect(dragSpace).toBeGreaterThanOrEqual(40);
  });

  it("reserves both flex gaps and the divider between the core controls and More at 600px", () => {
    const containerWidth = 600;
    const rightUtilityWidth = 200;
    const layout = computeNavicatRibbonLayout({
      containerWidth,
      leftFixedWidth,
      rightUtilityWidth,
      hasAlwaysMoreItems: true,
      enabledKeys: actionKeys,
      measuredWidths,
    });

    const dragSpace = containerWidth - leftFixedWidth - rightUtilityWidth - 16 - ribbonActionsWidth(layout);
    expect(dragSpace).toBeGreaterThanOrEqual(40);
  });

  it("preserves action priority as the available width shrinks", () => {
    const layoutAt = (containerWidth: number) =>
      computeNavicatRibbonLayout({
        containerWidth,
        leftFixedWidth,
        rightUtilityWidth,
        hasAlwaysMoreItems: true,
        enabledKeys: actionKeys,
        measuredWidths,
      });

    const wide = layoutAt(1280);
    const medium = layoutAt(900);
    const narrow = layoutAt(760);
    expect(narrow.overflowedKeys.length).toBeGreaterThan(medium.overflowedKeys.length);
    expect(medium.overflowedKeys.length).toBeGreaterThan(wide.overflowedKeys.length);
    expect(narrow.overflowedKeys.slice(0, 2)).toEqual(["pluginCenter", "driverStore"]);
    expect(narrow.overflowedKeys.slice(0, medium.overflowedKeys.length)).toEqual(medium.overflowedKeys);
  });

  it("keeps omitted actions out of both the ribbon and overflow", () => {
    const layout = computeNavicatRibbonLayout({
      containerWidth: 600,
      leftFixedWidth,
      rightUtilityWidth,
      hasAlwaysMoreItems: false,
      enabledKeys: ["newConnection", "ai"],
    });
    expect([...layout.visibleKeys, ...layout.overflowedKeys].sort()).toEqual(["ai", "newConnection"]);
    expect(layout.visibleKeys.has("newConnection")).toBe(true);
  });
});

describe("NavicatHeaderShell in Web mode", () => {
  it("replaces the menu bar with compact Menu and Show Menu Bar, then restores it", async () => {
    const controls = reactive({ collapsed: false });
    const toggle = vi.fn(() => {
      controls.collapsed = !controls.collapsed;
    });
    const host = mount(NavicatHeaderShell, () => ({
      ...headerDefaults,
      menuBarCollapsed: controls.collapsed,
      onToggleMenuBar: toggle,
    }));
    const ribbon = find(host, "[data-navicat-ribbon]");
    expect(host.querySelector("[data-navicat-menubar]")).not.toBeNull();
    expect(ribbon.querySelector('button[aria-label="Menu"]')).toBeNull();
    expect(host.querySelector(".navicat-menubar-window-controls, .navicat-ribbon-window-controls")).toBeNull();

    await click(host, "[data-navicat-collapse-menubar]");
    expect(host.querySelector("[data-navicat-menubar]")).toBeNull();
    expect(ribbon.querySelector('button[aria-label="Menu"]')).not.toBeNull();
    expect(find(ribbon, "[data-navicat-expand-menubar]").getAttribute("aria-label")).toBe("Show Menu Bar");

    await click(ribbon, "[data-navicat-expand-menubar]");
    expect(host.querySelector("[data-navicat-menubar]")).not.toBeNull();
    expect(ribbon.querySelector('button[aria-label="Menu"]')).toBeNull();
    expect(ribbon.querySelector("[data-navicat-expand-menubar]")).toBeNull();
    expect(toggle.mock.calls).toEqual([[], []]);
  });

  it("forwards exact payloads from ribbon buttons and the expanded View menu", async () => {
    const onNewConnection = vi.fn();
    const onNewQuery = vi.fn();
    const onOpenTransfer = vi.fn();
    const onOpenSchemaDiff = vi.fn();
    const onOpenDataCompare = vi.fn();
    const onOpenSettings = vi.fn();
    const onToggleAi = vi.fn();
    const onToggleHistory = vi.fn();
    const onSetThemeMode = vi.fn();
    const onToggleSidebar = vi.fn();
    const onSwitchToDbxShell = vi.fn();
    const host = mount(NavicatHeaderShell, () => ({
      ...headerDefaults,
      onNewConnection,
      onNewQuery,
      onOpenTransfer,
      onOpenSchemaDiff,
      onOpenDataCompare,
      onOpenSettings,
      onToggleAi,
      onToggleHistory,
      onSetThemeMode,
      onToggleSidebar,
      onSwitchToDbxShell,
    }));

    for (const [key, listener] of [
      ["newConnection", onNewConnection],
      ["newQuery", onNewQuery],
      ["transfer", onOpenTransfer],
      ["schemaDiff", onOpenSchemaDiff],
      ["dataCompare", onOpenDataCompare],
      ["ai", onToggleAi],
      ["history", onToggleHistory],
    ] as const) {
      await click(host, ribbonAction(key));
      expect(listener.mock.calls).toEqual([[]]);
    }

    await click(host, "[data-navicat-ribbon-settings]");
    await click(host, '[data-navicat-ribbon] button[aria-label="Theme"]');
    await chooseMenuItem(host, "View", en.toolbar.themeSystem);
    await chooseMenuItem(host, "View", "Toggle Sidebar");
    await chooseMenuItem(host, "View", "Switch to DBX Native Shell");
    expect(onOpenSettings.mock.calls).toEqual([[]]);
    expect(onSetThemeMode.mock.calls).toEqual([["dark"], ["system"]]);
    expect(onToggleSidebar.mock.calls).toEqual([[]]);
    expect(onSwitchToDbxShell.mock.calls).toEqual([[]]);
  });

  it("disables New Query wherever it is offered, then re-enables it when allowed", async () => {
    const state = reactive({ canNewQuery: false, menuBarCollapsed: false });
    const onNewQuery = vi.fn();
    const host = mount(NavicatHeaderShell, () => ({ ...headerDefaults, ...state, onNewQuery }));
    const button = find<HTMLButtonElement>(host, ribbonAction("newQuery"));
    expect(button.disabled).toBe(true);
    button.click();
    const fileQuery = menuItem(await openMenu(host, "File"), "New Query");
    expect(fileQuery.disabled).toBe(true);
    fileQuery.click();

    state.menuBarCollapsed = true;
    await nextTick();
    const compactQuery = menuItem(await openMenu(host, "Menu"), "New Query");
    expect(compactQuery.disabled).toBe(true);
    compactQuery.click();
    expect(onNewQuery.mock.calls).toEqual([]);

    state.canNewQuery = true;
    await nextTick();
    expect(button.disabled).toBe(false);
    await click(host, ribbonAction("newQuery"));
    expect(onNewQuery.mock.calls).toEqual([[]]);
  });

  it("shows the active AI badge, prioritizes awaiting confirmation, caps at 9+, and clears at zero", async () => {
    const counts = reactive({ activeAiRunCount: 3, awaitingAiRunCount: 0 });
    const host = mount(NavicatHeaderShell, () => ({ ...headerDefaults, ...counts }));
    const ai = find(host, ribbonAction("ai"));
    expect(textAt(ai, ".bg-primary")).toBe("3");
    expect(ai.querySelector(".bg-amber-500")).toBeNull();

    counts.activeAiRunCount = 13;
    counts.awaitingAiRunCount = 2;
    await nextTick();
    expect(textAt(ai, ".bg-amber-500")).toBe("2");
    expect(ai.querySelector(".bg-primary")).toBeNull();
    expect(find(ai, ".bg-amber-500").getAttribute("aria-label")).toBe("2 AI task(s) awaiting your confirmation");

    counts.awaitingAiRunCount = 12;
    await nextTick();
    expect(textAt(ai, ".bg-amber-500")).toBe("9+");

    counts.awaitingAiRunCount = 0;
    await nextTick();
    expect(textAt(ai, ".bg-primary")).toBe("9+");
    counts.activeAiRunCount = 0;
    await nextTick();
    expect(ai.querySelector(".bg-primary, .bg-amber-500")).toBeNull();
  });

  it("keeps the core actions, More and Settings usable at 600px and routes overflow selections", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    simulateRibbonWidth(600, 108, 246);
    const onNewConnection = vi.fn();
    const onNewQuery = vi.fn();
    const onOpenSchemaDiff = vi.fn();
    const onOpenSettings = vi.fn();
    const onToggleSidebar = vi.fn();
    const onSwitchToDbxShell = vi.fn();
    const host = mount(NavicatHeaderShell, () => ({
      ...headerDefaults,
      menuBarCollapsed: true,
      onNewConnection,
      onNewQuery,
      onOpenSchemaDiff,
      onOpenSettings,
      onToggleSidebar,
      onSwitchToDbxShell,
    }));
    vi.advanceTimersToNextFrame();
    await nextTick();

    const ribbon = find(host, "[data-navicat-ribbon]");
    expect(find(ribbon, "[data-navicat-drag-surface]").classList.contains("min-w-[40px]")).toBe(true);
    expect(ribbon.querySelector(ribbonAction("schemaDiff"))).toBeNull();
    await click(ribbon, ribbonAction("newConnection"));
    await click(ribbon, ribbonAction("newQuery"));
    await click(ribbon, "[data-navicat-ribbon-settings]");
    await chooseMenuItem(ribbon, "More", "Structure Sync");
    await chooseMenuItem(ribbon, "Menu", "Toggle Sidebar");
    await chooseMenuItem(ribbon, "Menu", "Switch to DBX Native Shell");
    for (const listener of [onNewConnection, onNewQuery, onOpenSettings, onOpenSchemaDiff, onToggleSidebar, onSwitchToDbxShell]) {
      expect(listener.mock.calls).toEqual([[]]);
    }
  });
});

describe("NavicatStatusBar in Web mode", () => {
  it("renders the disconnected label and fallback values with no connection or tabs", () => {
    const host = mount(NavicatStatusBar, () => ({ isDark: false, themeMode: "light" }));
    expect(textAt(host, '[role="status"] [data-navicat-status-state]')).toBe("Disconnected");
    expect(textAt(host, "[data-navicat-status-connection]")).toBe("No Connection");
    expect(textAt(host, "[data-navicat-status-endpoint]")).toBe("—");
    expect(textAt(host, "[data-navicat-status-database]")).toBe("—");
    expect(textAt(host, "[data-navicat-status-tabs]")).toBe("0 tabs");
  });

  it("uses the active tab connection and database, then falls back to the selected connection", async () => {
    statusConnections.activeConnectionId = "selected";
    statusConnections.configs.set("selected", { name: "Selected connection", host: "default.test", port: 3306, database: "app", default_schema: "app" });
    statusConnections.configs.set("warehouse", { name: " Warehouse ", host: " db.example.test ", port: 5432, database: "default", default_schema: "public" });
    statusConnections.connectedIds.add("warehouse");
    statusQuery.tabs = [
      { id: "t1", connectionId: "selected" },
      { id: "t2", connectionId: "warehouse", database: "analytics", schema: "reporting" },
    ];
    statusQuery.activeTabId = "t2";
    const host = mount(NavicatStatusBar, () => ({ isDark: false, themeMode: "light" }));

    expect(textAt(host, "[data-navicat-status-state]")).toBe("Connected");
    expect(textAt(host, "[data-navicat-status-connection]")).toBe("Warehouse");
    expect(textAt(host, "[data-navicat-status-endpoint]")).toBe("db.example.test:5432");
    expect(textAt(host, "[data-navicat-status-database]")).toBe("analytics / reporting");
    expect(textAt(host, "[data-navicat-status-tabs]")).toBe("2 tabs");

    statusConnections.connectedIds.delete("warehouse");
    await nextTick();
    expect(textAt(host, "[data-navicat-status-state]")).toBe("Disconnected");

    statusQuery.tabs = [];
    statusQuery.activeTabId = null;
    await nextTick();
    expect(textAt(host, "[data-navicat-status-connection]")).toBe("Selected connection");
    expect(textAt(host, "[data-navicat-status-endpoint]")).toBe("default.test:3306");
    expect(textAt(host, "[data-navicat-status-database]")).toBe("app");
    expect(textAt(host, "[data-navicat-status-tabs]")).toBe("0 tabs");
  });

  it.each([
    ["2001:db8::1", 5432, "[2001:db8::1]:5432"],
    ["db1.example.test:5432,db2.example.test:15432", 5432, "db1.example.test:5432,db2.example.test:15432"],
    ["https://www.googleapis.com/bigquery/v2", 443, "https://www.googleapis.com/bigquery/v2"],
  ] as const)("formats endpoint %s (port %i) as %s", (host, port, expected) => {
    statusConnections.activeConnectionId = "special-endpoint";
    statusConnections.configs.set("special-endpoint", { name: "Special endpoint", host, port });
    const footer = mount(NavicatStatusBar, () => ({ isDark: false, themeMode: "light" }));
    expect(textAt(footer, "[data-navicat-status-endpoint]")).toBe(expected);
  });

  it.each([
    ["postgresql://qa-user:qa-test-password@db.example.test/app", "db.example.test", "qa-test-password"],
    ["jdbc:postgresql://alice:demo@db.example.test/prod", "jdbc:postgresql://db.example.test/prod", "demo"],
    ["https://db.example.test:8443/app?password=demo&user=alice", "https://db.example.test:8443/app", "demo"],
  ] as const)("redacts credentials and query params when the stored host is %s", (urlHost, expectedPart, secret) => {
    statusConnections.activeConnectionId = "url";
    statusConnections.configs.set("url", {
      name: "URL connection",
      host: urlHost,
      port: 5432,
    });
    const host = mount(NavicatStatusBar, () => ({ isDark: false, themeMode: "light" }));
    const endpoint = textAt(host, "[data-navicat-status-endpoint]");
    expect(endpoint).toContain(expectedPart);
    expect(endpoint).not.toContain(secret);
    expect(endpoint).not.toContain("alice");
  });

  it("never overflows exportProgress out of the ribbon utility cluster", () => {
    expect(NAVICAT_RIBBON_UTILITY_OVERFLOW_PRIORITY as readonly string[]).not.toContain("exportProgress");
  });

  it("emits the opposite resolved light/dark mode and restores DBX without a payload", async () => {
    const state = reactive({ isDark: false });
    const onSetThemeMode = vi.fn();
    const onSwitchToDbxShell = vi.fn();
    const host = mount(NavicatStatusBar, () => ({
      ...state,
      themeMode: "system",
      onSetThemeMode,
      onSwitchToDbxShell,
    }));

    await click(host, "[data-navicat-status-theme-toggle]");
    state.isDark = true;
    await nextTick();
    await click(host, "[data-navicat-status-theme-toggle]");
    await click(host, "[data-navicat-status-restore-dbx]");
    expect(onSetThemeMode.mock.calls).toEqual([["dark"], ["light"]]);
    expect(onSwitchToDbxShell.mock.calls).toEqual([[]]);
  });
});

describe("Navicat CSS guardrails", () => {
  const stylesDirectory = resolve(process.cwd(), "apps/desktop/src/styles");
  it("keeps Navicat references out of the shared tokens.css", () => {
    expect(readFileSync(resolve(stylesDirectory, "tokens.css"), "utf8")).not.toMatch(/navicat/i);
  });

  it("keeps chrome layers at or below 20 and has no global dialog or popover selector", () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(resolve(stylesDirectory, "navicat.css"), "utf8");
    document.head.appendChild(style);
    try {
      const sheet = style.sheet;
      expect(sheet).not.toBeNull();
      const rules = (ruleList: CSSRuleList): CSSStyleRule[] =>
        [...ruleList].flatMap((rule) => {
          if ("selectorText" in rule) return [rule as CSSStyleRule];
          if ("cssRules" in rule) return rules((rule as CSSGroupingRule).cssRules);
          return [];
        });
      const styleRules = rules(sheet!.cssRules);
      const layers = styleRules.filter((rule) => rule.style.getPropertyValue("z-index"));
      expect(layers.length).toBeGreaterThanOrEqual(3);
      for (const { selectorText, style: declarations } of layers) {
        const zIndex = declarations.getPropertyValue("z-index").trim();
        expect(zIndex, selectorText).toMatch(/^\d+$/);
        expect(Number(zIndex), selectorText).toBeLessThanOrEqual(20);
      }
      const globalOverlaySelectors = styleRules
        .flatMap((rule) => rule.selectorText.split(/,(?![^(]*\))/))
        .map((selector) => selector.trim())
        .filter((selector) => /(?:dialog|popover)/i.test(selector))
        .filter((selector) => !/^html(?:\.theme-navicat|\[data-ui-shell=["']?navicat["']?\])/.test(selector));
      expect(globalOverlaySelectors).toEqual([]);
    } finally {
      style.remove();
    }
  });
});
