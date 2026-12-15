// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { createApp, h, nextTick, reactive, ref } from "vue";
import { TAB_WINDOW_TRANSFER, type useTabWindowTransfer } from "@/composables/useTabWindowTransfer";
import EditorGroupTabBar from "../EditorGroupTabBar.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ConnectionConfig } from "@/types/database";

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: { name: "TooltipStub", template: `<div><slot /></div>` },
  TooltipTrigger: { name: "TooltipTriggerStub", template: `<div><slot /></div>` },
  TooltipContent: { name: "TooltipContentStub", template: `<div><slot /></div>` },
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: { name: "PopoverStub", props: ["open"], template: `<div v-if="open"><slot /></div>` },
  PopoverContent: { name: "PopoverContentStub", template: `<div><slot /></div>` },
  PopoverTrigger: { name: "PopoverTriggerStub", template: `<div><slot /></div>` },
}));

vi.mock("@/lib/plugins/pluginIconResolver", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugins/pluginIconResolver")>()),
  resolvePluginIcon: vi.fn(() => Promise.resolve("assets/plugin.svg")),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  readPluginAsset: vi.fn(() => Promise.resolve({ contentType: "image/svg+xml", dataBase64: "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=" })),
}));

const specDir = dirname(fileURLToPath(import.meta.url));
const sharedStyles = readFileSync(resolve(specDir, "../appTabBar.css"), "utf8");

function createHost(): HTMLDivElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  return host;
}

async function settle() {
  await nextTick();
  await nextTick();
}

function mountBar(groupId: string, tabs: ReturnType<ReturnType<typeof useQueryStore>["tabs"]>[number][], activeTabId: string | null, activePinia: ReturnType<typeof createPinia>, extraProps: Record<string, unknown> = {}, windowTransfer?: ReturnType<typeof useTabWindowTransfer>) {
  const host = createHost();
  const activeTab = reactive({ id: activeTabId });
  const app = createApp({
    render: () => h(EditorGroupTabBar, { groupId, tabs, activeTabId: activeTab.id, ...extraProps }),
  });
  app.use(activePinia);
  if (windowTransfer) app.provide(TAB_WINDOW_TRANSFER, windowTransfer);
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      messages: {
        en: {
          menuCustomization: { newTab: "New tab" },
          contextMenu: {
            splitTab: "Split",
            batchCloseTabs: "Close multiple tabs",
            copyTabName: "Copy tab name",
            renameTab: "Rename",
            duplicateTab: "Duplicate",
            copyName: "Copy name",
            closeTab: "Close",
            reopenClosedTab: "Reopen closed tab",
            closeOtherTabs: "Close other tabs",
            closeLeftTabs: "Close left tabs",
            closeRightTabs: "Close right tabs",
            closeTabsAbove: "Close tabs above",
            closeTabsBelow: "Close tabs below",
            closeAllTabs: "Close all tabs",
            saveAllTabs: "Save all tabs",
            closeTabGroup: "Close group",
            closeOtherTabGroups: "Close other groups",
            closeOtherTabsInGroup: "Close other tabs in group",
            editTabGroup: "Edit group",
            resetTabGroup: "Reset group",
            openTabGroupInNewWindow: "Open group in new window",
            moveTabGroupToAnotherWindow: "Move group to another window",
            collapseAll: "Collapse all",
            expandAll: "Expand all",
            pinTab: "Pin",
            unpinTab: "Unpin",
            fullTabTitle: "Full title",
            compactTabTitle: "Compact title",
            splitRight: "Split right",
            splitDown: "Split down",
            changeOrientation: "Change orientation",
            unsplit: "Unsplit",
          },
          sidebar: { locateActiveTab: "Locate" },
          settings: {
            tabPlacement: "Tab placement",
            tabPlacementTop: "Top",
            tabPlacementBottom: "Bottom",
            tabPlacementLeft: "Left",
            tabPlacementRight: "Right",
            tabGroup: "Group tabs by",
            tabGroupNone: "None",
            tabGroupDatabaseType: "Database type",
            tabGroupConnection: "Connection",
            tabSort: "Sort tabs",
            tabSortManual: "Manual",
            tabSortCreated: "Created",
            tabSortTitle: "Title",
          },
          tabs: {
            openInNewWindow: "Open in new window",
            settingsSaveFailed: "Save failed: {message}",
            editGroupTitle: "Edit group {name}",
            groupName: "Name",
            groupColor: "Color",
            groupColorAuto: "Auto",
            groupColorCustom: "Custom",
            resetGroup: "Reset",
            openTabs: "Open tabs",
            searchOpenTabs: "Search",
            noMatchingTabs: "No matching tabs",
            pluginTabs: "Plugins",
            ungroupedTabs: "Ungrouped",
          },
          common: { cancel: "Cancel", save: "Save" },
          toolbar: { formatSqlFailed: "Format failed" },
          grid: { copyFailed: "Copy failed: {message}" },
          connection: { copied: "Copied" },
        },
      },
    }),
  );
  app.mount(host);
  return { app, host, activeTab };
}

describe("EditorGroupTabBar group behavior", () => {
  let pinia: ReturnType<typeof createPinia>;

  beforeEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    // Pin the engine to modern capabilities: these tests assert the designed
    // styles, not the legacy WebView fallbacks (covered in styles/__tests__).
    vi.stubGlobal("CSS", { supports: () => true });
    vi.stubGlobal("matchMedia", (query: string) => ({
      media: query,
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
      onchange: null,
    }));
    pinia = createPinia();
    setActivePinia(pinia);
  });

  it.each([
    { groupMode: "connection", rows: "single", selector: '.tab-group-header[title="pg-1"]', otherDatabase: true },
    { groupMode: "connection", rows: "two-row", selector: '.tab-group-header[title="pg-1"]', otherDatabase: true },
    { groupMode: "sidebar", rows: "single", selector: '[data-tree-level="connection"][title="pg-1"]', otherDatabase: true },
    { groupMode: "sidebar", rows: "single", selector: '[data-tree-level="database"]', otherDatabase: false },
  ] as const)("opens the local $groupMode $rows group in one new window ($selector)", async ({ groupMode, rows, selector, otherDatabase }) => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = groupMode;
    settings.editorSettings.tabGroupRows = rows;
    settings.editorSettings.tabPlacement = rows === "two-row" ? "top" : "left";
    const first = store.createTab("pg-1", "app", "First");
    const second = store.createTab("pg-1", "app", "Second");
    const audit = store.createTab("pg-1", "audit", "Audit");
    store.createTab("mysql-1", "app", "Unrelated");
    const otherPane = store.createTab("pg-1", "app", "Other pane");
    const mainGroupId = store.groups[0].id;
    store.splitTabRight(otherPane);
    store.focusGroup(mainGroupId);
    const localTabs = store.groups[0].tabIds.map((id) => store.tabs.find((tab) => tab.id === id)!);
    const coordinator = {
      openTabsInNewWindow: vi.fn(async () => {}),
      moveTabsToWindow: vi.fn(async () => {}),
      otherTabWindows: ref([{ label: "dbx-tab-target", title: "Target" }]),
      tabWindowTargetLabel: () => "Target",
      refreshOtherTabWindows: vi.fn(async () => {}),
    } as unknown as ReturnType<typeof useTabWindowTransfer>;
    const { app, host } = mountBar(mainGroupId, localTabs, second, pinia, { canDetachTabs: true }, coordinator);
    try {
      await settle();
      const header = otherDatabase ? host.querySelector<HTMLElement>(selector)! : (host.querySelector(`[data-tab-id="${first}"]`)!.closest(".tab-group-entry")!.previousElementSibling as HTMLElement);
      expect(header).not.toBeNull();
      header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
      await settle();
      const open = Array.from(document.body.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent?.includes("Open group in new window"));
      expect(open).toBeDefined();
      open!.click();
      const sentTabs = vi.mocked(coordinator.openTabsInNewWindow).mock.calls[0][0];
      expect(sentTabs.map((tab) => tab.id)).toEqual(otherDatabase ? [first, second, audit] : [first, second]);
      expect(sentTabs.map((tab) => tab.id)).not.toContain(otherPane);

      header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
      await settle();
      const move = Array.from(document.body.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent?.includes("Move group to another window"));
      expect(move).toBeDefined();
      move!.click();
      await settle();
      const target = Array.from(document.body.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent?.trim() === "Target");
      expect(target).toBeDefined();
      target!.click();
      expect(coordinator.moveTabsToWindow).toHaveBeenCalledWith(sentTabs, "dbx-tab-target");
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it.each((["none", "connection"] as const).flatMap((groupMode) => (["top", "bottom"] as const).flatMap((placement) => (["wrap", "scroll"] as const).map((tabLayout) => ({ groupMode, placement, tabLayout })))))(
    "preserves classic $placement $tabLayout row heights with $groupMode grouping in both sections",
    async ({ groupMode, placement, tabLayout }) => {
      const store = useQueryStore();
      const settings = useSettingsStore();
      settings.editorSettings.appLayout = "classic";
      settings.editorSettings.tabLayout = tabLayout;
      settings.editorSettings.tabGroupMode = groupMode;
      settings.editorSettings.tabPlacement = placement;
      for (let index = 0; index < 8; index += 1) {
        store.createTab("pg-1", "app", `Query ${index}`, "query");
      }
      store.tabs[0]!.pinned = true;
      const { app, host } = mountBar(store.focusedGroupId, store.tabs.slice(), store.activeTabId, pinia);
      const styles = document.createElement("style");
      styles.textContent = `html { font-size: 16px; } .h-full { height: 100%; }\n${sharedStyles}`;
      document.head.appendChild(styles);

      try {
        await settle();
        expect(host.querySelectorAll(".tab-section--horizontal")).toHaveLength(2);
        const entries = host.querySelectorAll<HTMLElement>(".tab-group-entry");
        expect(entries).toHaveLength(8);
        for (const entry of entries) {
          const row = tabLayout === "wrap" && groupMode !== "none" ? entry.querySelector<HTMLElement>(".tab-group-tab")! : entry;
          expect(getComputedStyle(row).height).toBe(tabLayout === "wrap" ? "32px" : "100%");
        }
      } finally {
        app.unmount();
        host.remove();
        styles.remove();
      }
    },
  );

  it.each(["classic", "separated"] as const)("keeps only the active horizontal grouped tab tinted across placement changes in %s layout", async (layout) => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    const connectionStore = useConnectionStore();
    connectionStore.connections = [{ id: "pg-1", name: "Postgres", db_type: "postgres", driver_profile: "postgres", color: "#3b82f6" } as ConnectionConfig];
    settings.editorSettings.appLayout = layout;
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabPlacement = "top";
    const activeTabId = store.createTab("pg-1", "app", "PG 1", "query");
    const inactiveTabId = store.createTab("pg-1", "app", "PG 2", "query");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), activeTabId, pinia);

    try {
      for (const placement of ["top", "bottom"] as const) {
        settings.editorSettings.tabPlacement = placement;
        await settle();
        // Changing placement may replace the strip's nodes; inspect the
        // currently rendered tabs instead of retaining horizontal elements.
        const activeTab = host.querySelector<HTMLElement>(`[data-tab-id="${activeTabId}"]`)!;
        const inactiveTab = host.querySelector<HTMLElement>(`[data-tab-id="${inactiveTabId}"]`)!;
        expect(activeTab.getAttribute("data-active-tab")).toBe("true");
        expect(activeTab.style.getPropertyValue("--app-tab-background")).not.toBe("");
        expect(inactiveTab.getAttribute("data-active-tab")).toBe("false");
        expect(inactiveTab.style.getPropertyValue("--app-tab-background")).toBe("");
        // Vertical grouped selection can be painted by CSS instead of an
        // inline background. Returning to horizontal must restore its wash.
        settings.editorSettings.tabPlacement = "left";
        await settle();
      }
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("marks the active horizontal grouped tab with a full-width group-colored underline", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    const connectionStore = useConnectionStore();
    connectionStore.connections = [{ id: "pg-1", name: "Postgres", db_type: "postgres", driver_profile: "postgres", color: "#3b82f6" } as ConnectionConfig];
    settings.editorSettings.appLayout = "separated";
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabPlacement = "top";
    const activeTabId = store.createTab("pg-1", "app", "PG 1", "query");
    store.createTab("pg-1", "app", "PG 2", "query");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), activeTabId, pinia);
    const styles = document.createElement("style");
    styles.textContent = `html { font-size: 16px; } .h-full { height: 100%; }\n${sharedStyles}`;
    document.head.appendChild(styles);

    try {
      await settle();
      // Exactly one pill carries the active state.
      const activeTabs = host.querySelectorAll('.tab-group-tab[data-active-tab="true"]');
      expect(activeTabs).toHaveLength(1);
      expect(activeTabs[0]!.getAttribute("data-tab-id")).toBe(activeTabId);

      // The old primary ::before top accent was removed; the active grouped tab
      // is marked by a single full-width underline on its bottom edge instead.
      const beforeSelectors: string[] = [];
      for (const sheet of document.styleSheets) {
        for (const rule of sheet.cssRules) {
          const styleRule = rule as CSSStyleRule;
          if (styleRule.selectorText?.includes(".tab-group-tab") && styleRule.selectorText.includes('[data-active-tab="true"]') && styleRule.selectorText.endsWith("::before")) {
            beforeSelectors.push(styleRule.selectorText);
          }
        }
      }
      expect(beforeSelectors).toHaveLength(0);

      // Geometry and paint: the underline spans the pill (no inline inset) and
      // uses the group color, so it is not confused with the classic dark
      // selected-state bar injected inline by tabColorStyle.
      const underlineStart = sharedStyles.indexOf('.tab-group-tab[data-active-tab="true"]::after');
      expect(underlineStart).toBeGreaterThan(-1);
      const underlineBlock = sharedStyles.slice(underlineStart, sharedStyles.indexOf("}", underlineStart) + 1);
      expect(underlineBlock).toContain("var(--tab-group-color)");
      expect(underlineBlock).toContain("left: 0");
      expect(underlineBlock).toContain("right: 0");

      // Group headers keep their color on the marker/underline instead of the
      // label itself, which previously used the same group color as the tinted
      // header background and was hard to read.
      const headerStart = sharedStyles.lastIndexOf(".app-tab-bar:not(.vertical-tab-layout) .tab-group-header {");
      expect(headerStart).toBeGreaterThan(-1);
      const headerBlock = sharedStyles.slice(headerStart, sharedStyles.indexOf("}", headerStart) + 1);
      expect(headerBlock).toContain("color: var(--foreground)");
    } finally {
      app.unmount();
      host.remove();
      styles.remove();
    }
  });

  it.each(["classic", "separated"] as const)("keeps configured connection colors on inactive horizontal tabs when grouping is off in %s layout", async (layout) => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    const connectionStore = useConnectionStore();
    connectionStore.connections = [{ id: "pg-1", name: "Postgres", db_type: "postgres", driver_profile: "postgres", color: "#3b82f6" } as ConnectionConfig, { id: "pg-2", name: "Auto", db_type: "postgres", driver_profile: "postgres", color: "" } as ConnectionConfig];
    settings.editorSettings.appLayout = layout;
    settings.editorSettings.tabGroupMode = "none";
    settings.editorSettings.tabPlacement = "top";
    settings.editorSettings.colorizeConnectionTabs = true;
    const activeTabId = store.createTab("pg-1", "app", "PG 1", "query");
    const configuredTabId = store.createTab("pg-1", "app", "PG 2", "query");
    const autoTabId = store.createTab("pg-2", "app", "PG 3", "query");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), activeTabId, pinia);

    try {
      for (const placement of ["top", "bottom"] as const) {
        settings.editorSettings.tabPlacement = placement;
        await settle();
        const activeTab = host.querySelector<HTMLElement>(`[data-tab-id="${activeTabId}"]`)!;
        const configuredTab = host.querySelector<HTMLElement>(`[data-tab-id="${configuredTabId}"]`)!;
        const autoTab = host.querySelector<HTMLElement>(`[data-tab-id="${autoTabId}"]`)!;
        const activeBackground = activeTab.style.getPropertyValue("--app-tab-background");
        const configuredBackground = configuredTab.style.getPropertyValue("--app-tab-background");
        expect(configuredTab.getAttribute("data-active-tab")).toBe("false");
        // A color the user picked in the connection settings keeps marking its
        // tabs when no group header/rail carries it; auto-generated hues stay
        // quiet and the active tab still reads stronger than its peers.
        expect(configuredBackground).toBe(layout === "classic" ? "rgba(59, 130, 246, 0.07)" : "rgba(59, 130, 246, 0.09)");
        expect(autoTab.style.getPropertyValue("--app-tab-background")).toBe("");
        expect(activeBackground).toBe("rgba(59, 130, 246, 0.24)");
      }

      // Restricting connection-tab colors to active tab silences the inactive wash.
      settings.editorSettings.colorizeConnectionTabsScope = "active";
      await settle();
      expect(host.querySelector<HTMLElement>(`[data-tab-id="${configuredTabId}"]`)!.style.getPropertyValue("--app-tab-background")).toBe("");
      expect(host.querySelector<HTMLElement>(`[data-tab-id="${activeTabId}"]`)!.style.getPropertyValue("--app-tab-background")).toBe("rgba(59, 130, 246, 0.24)");
      settings.editorSettings.colorizeConnectionTabsScope = "all";
      await settle();

      // Turning the connection-tab colors off must silence the inactive wash
      // even for a configured connection color.
      settings.editorSettings.colorizeConnectionTabs = false;
      await settle();
      expect(host.querySelector<HTMLElement>(`[data-tab-id="${configuredTabId}"]`)!.style.getPropertyValue("--app-tab-background")).toBe("");
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("renders one header per connection cluster and collapses it to a count badge", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    const pgA = store.createTab("pg-1", "app", "PG 1", "query");
    store.createTab("pg-1", "app", "PG 2", "query");
    store.createTab("mysql-1", "app", "MY 1", "query");
    const mainGroup = store.groups[0];
    const { app, host } = mountBar(mainGroup.id, store.tabs.slice(), pgA, pinia);
    await settle();

    const headers = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header"));
    // Sorted by group key: mysql-1 clusters before pg-1.
    expect(headers.map((header) => header.title)).toEqual(["mysql-1", "pg-1"]);
    expect(host.querySelectorAll("[data-tab-id]").length).toBe(3);

    // Collapse the pg cluster: its pills contract, the count badge appears.
    headers[1]!.click();
    await settle();
    expect(host.querySelectorAll(".tab-group-entry--collapsed")).toHaveLength(2);
    expect(host.querySelectorAll("[data-tab-id]")).toHaveLength(3);
    const pgHeader = host.querySelectorAll<HTMLButtonElement>(".tab-group-header")[1]!;
    expect(pgHeader.querySelector(".tab-group-count")?.textContent).toBe("2");
    expect(pgHeader.getAttribute("aria-expanded")).toBe("false");

    // Expand again.
    pgHeader.click();
    await settle();
    expect(host.querySelectorAll("[data-tab-id]").length).toBe(3);

    app.unmount();
    host.remove();
  });

  it.each(["left", "right"] as const)("applies the connection color to the active %s side tab", async (placement) => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    const connections = useConnectionStore();
    connections.connections = [
      { id: "pg-1", name: "Postgres", db_type: "postgres", color: "#22c55e" },
      { id: "mysql-1", name: "MySQL", db_type: "mysql", color: "#3b82f6" },
    ] as ConnectionConfig[];
    settings.editorSettings.tabPlacement = placement;
    settings.editorSettings.tabGroupMode = "none";
    settings.editorSettings.colorizeConnectionTabs = true;
    const inactiveTabId = store.createTab("mysql-1", "app", "Inactive", "query");
    const tabId = store.createTab("pg-1", "app", "Active", "query");
    const { app, host } = mountBar(store.focusedGroupId, store.tabs.slice(), tabId, pinia);

    try {
      await settle();
      const tab = host.querySelector<HTMLElement>(`[data-tab-id="${tabId}"]`)!;
      const inactiveTab = host.querySelector<HTMLElement>(`[data-tab-id="${inactiveTabId}"]`)!;
      expect(tab.style.getPropertyValue("--app-tab-background")).toBe("rgba(34, 197, 94, 0.24)");
      expect(tab.style.getPropertyValue("--app-tab-active-border")).toBe("rgba(34, 197, 94, 0.72)");
      expect(tab.style.getPropertyValue("--app-tab-active-accent")).toBe("#22c55e");
      expect(inactiveTab.style.getPropertyValue("--app-tab-background")).toBe("rgba(59, 130, 246, 0.09)");
      expect(inactiveTab.style.getPropertyValue("--app-tab-hover-background")).toBe("rgba(59, 130, 246, 0.16)");
      expect(inactiveTab.style.borderColor).toBe("rgba(59, 130, 246, 0.18)");

      // Restricting connection-tab colors to active tab keeps active accents but removes inactive styles.
      settings.editorSettings.colorizeConnectionTabsScope = "active";
      await settle();
      expect(tab.style.getPropertyValue("--app-tab-background")).toBe("rgba(34, 197, 94, 0.24)");
      expect(tab.style.getPropertyValue("--app-tab-active-border")).toBe("rgba(34, 197, 94, 0.72)");
      expect(tab.style.getPropertyValue("--app-tab-active-accent")).toBe("#22c55e");
      expect(inactiveTab.style.getPropertyValue("--app-tab-background")).toBe("");
      expect(inactiveTab.style.getPropertyValue("--app-tab-hover-background")).toBe("");
      expect(inactiveTab.style.borderColor).toBe("");

      settings.editorSettings.colorizeConnectionTabs = false;
      await settle();
      expect(tab.style.getPropertyValue("--app-tab-background")).toBe("");
      expect(tab.style.getPropertyValue("--app-tab-active-border")).toBe("");
      expect(tab.style.getPropertyValue("--app-tab-active-accent")).toBe("");
      expect(inactiveTab.style.getPropertyValue("--app-tab-background")).toBe("");
      expect(inactiveTab.style.getPropertyValue("--app-tab-hover-background")).toBe("");
      expect(inactiveTab.style.borderColor).toBe("");
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it.each(["left", "right"] as const)("keeps the active %s special-page tab on the neutral active wash", async (placement) => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabPlacement = placement;
    settings.editorSettings.tabGroupMode = "none";
    settings.editorSettings.colorizeConnectionTabs = true;
    store.createTab("pg-1", "app", "Query", "query");
    const { app, host } = mountBar(store.focusedGroupId, store.tabs.slice(), store.activeTabId, pinia, {
      specialPageTabs: { settingsOpen: true, settingsActive: true, driverStoreOpen: false, driverStoreActive: false, pluginCenterOpen: false, pluginCenterActive: false, driverUpdateCount: 0 },
    });

    try {
      await settle();
      const specialTab = host.querySelector<HTMLElement>("[data-settings-page-tab]")!;
      expect(specialTab.getAttribute("data-active-tab")).toBe("true");
      // Special pages have no connection color: the active vertical wash must
      // come from the appTabBar.css fallback, not an inline solid override.
      expect(specialTab.style.getPropertyValue("--app-tab-background")).toBe("");
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("only reveals a right-edge group when expansion leaves every member offscreen", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabLayout = "scroll";
    const mysql = store.createTab("mysql-1", "app", "MY 1", "query");
    store.createTab("pg-1", "app", "PG 1", "query");
    store.createTab("pg-1", "app", "PG 2", "query");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), mysql, pinia);
    await settle();

    const headers = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header"));
    const pgHeader = headers.find((header) => header.title === "pg-1")!;
    pgHeader.click();
    await settle();
    pgHeader.click();
    await settle();

    const container = host.querySelector<HTMLElement>(".app-tab-scroll")!;
    container.getBoundingClientRect = () => ({ left: 0, right: 300 }) as DOMRect;
    const pgEntries = Array.from(host.querySelectorAll<HTMLElement>('[data-tab-group-id="regular:connection:pg-1"]'));
    const pgPills = pgEntries.map((entry) => entry.querySelector<HTMLElement>(".tab-group-tab")!);
    pgPills.forEach((pill, index) => {
      pill.getBoundingClientRect = () => ({ left: 320 + index * 100, right: 420 + index * 100 }) as DOMRect;
    });
    const scrollBy = vi.fn();
    container.scrollBy = scrollBy;

    const transitionEnd = new Event("transitionend", { bubbles: true });
    Object.defineProperty(transitionEnd, "propertyName", { value: "max-width" });
    pgEntries[0]!.dispatchEvent(transitionEnd);

    expect(scrollBy).toHaveBeenCalledWith({ left: 124, behavior: "smooth" });

    pgHeader.click();
    await settle();
    pgHeader.click();
    await settle();
    pgPills[0]!.getBoundingClientRect = () => ({ left: 250, right: 350 }) as DOMRect;
    const partialScrollBy = vi.fn();
    container.scrollBy = partialScrollBy;
    const visibleTransitionEnd = new Event("transitionend", { bubbles: true });
    Object.defineProperty(visibleTransitionEnd, "propertyName", { value: "max-width" });
    pgEntries[0]!.dispatchEvent(visibleTransitionEnd);

    expect(partialScrollBy).toHaveBeenCalledWith({ left: 54, behavior: "smooth" });

    pgHeader.click();
    await settle();
    pgHeader.click();
    await settle();
    pgPills[0]!.getBoundingClientRect = () => ({ left: 100, right: 200 }) as DOMRect;
    const fullyVisibleScrollBy = vi.fn();
    container.scrollBy = fullyVisibleScrollBy;
    const fullyVisibleTransitionEnd = new Event("transitionend", { bubbles: true });
    Object.defineProperty(fullyVisibleTransitionEnd, "propertyName", { value: "max-width" });
    pgEntries[0]!.dispatchEvent(fullyVisibleTransitionEnd);

    expect(fullyVisibleScrollBy).not.toHaveBeenCalled();

    app.unmount();
    host.remove();
  });

  it("groups by database identity, disambiguating same-name databases across connections", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "database";
    const pgApp = store.createTab("pg-1", "app", "PG app", "query");
    store.createTab("mysql-1", "app", "MY app", "query");
    store.createTab("pg-1", "", "PG conn", "query");
    const mainGroup = store.groups[0];
    const { app, host } = mountBar(mainGroup.id, store.tabs.slice(), pgApp, pinia);
    await settle();

    const headers = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header"));
    // Sorted by group key: the same-name "app" databases stay separate clusters
    // disambiguated by connection label, and the database-less tab clusters by connection.
    expect(headers.map((header) => header.title)).toEqual(["app · mysql-1", "pg-1", "app · pg-1"]);
    expect(host.querySelectorAll("[data-tab-id]").length).toBe(3);

    // Collapsing one "app" cluster leaves the other same-name cluster expanded.
    headers[0]!.click();
    await settle();
    expect(host.querySelectorAll(".tab-group-entry--collapsed")).toHaveLength(1);
    expect(host.querySelectorAll("[data-tab-id]")).toHaveLength(3);

    app.unmount();
    host.remove();
  });

  it("keeps Redis logical databases in one database group", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [{ id: "redis-1", name: "Redis Cache", db_type: "redis", driver_profile: "redis", host: "127.0.0.1", port: 6379, color: "" } as ConnectionConfig];
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "database";
    const db0 = store.createTab("redis-1", "0", "Redis 0", "redis");
    const db1 = store.createTab("redis-1", "1", "Redis 1", "redis");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), db0, pinia);
    await settle();

    // db0 and db1 are logical databases of one connection, so a single header
    // labeled by the connection owns both pills instead of one cluster per db.
    const headers = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header"));
    expect(headers.map((header) => header.title)).toEqual(["Redis Cache"]);
    const groupIds = new Set(Array.from(host.querySelectorAll("[data-tab-group-id]"), (entry) => entry.getAttribute("data-tab-group-id")));
    expect(groupIds.size).toBe(1);
    expect(host.querySelectorAll("[data-tab-id]")).toHaveLength(2);
    expect(host.querySelector(`[data-tab-id="${db0}"]`)?.textContent).toContain("db0");
    expect(host.querySelector(`[data-tab-id="${db1}"]`)?.textContent).toContain("db1");

    // Collapsing the cluster folds both logical databases into one count badge.
    headers[0]!.click();
    await settle();
    expect(host.querySelector(".tab-group-count")?.textContent).toBe("2");

    app.unmount();
    host.remove();
  });

  it("renders connection-to-database-to-tab guide segments for multiple databases", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "sidebar";
    settings.editorSettings.tabPlacement = "left";
    store.createTab("mysql-1", "app", "App 1", "query");
    store.createTab("mysql-1", "app", "App 2", "query");
    store.createTab("mysql-1", "audit", "Audit", "query");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), store.activeTabId, pinia);
    await settle();

    expect(host.querySelectorAll(".tab-group-header")).toHaveLength(3);
    expect(host.querySelectorAll("[data-tree-level='connection']")).toHaveLength(1);
    expect(host.querySelectorAll("[data-tree-level='database']")).toHaveLength(2);
    expect(host.querySelector("[data-tree-level='connection'] .tab-group-connection-icon")).not.toBeNull();
    expect(host.querySelector("[data-tree-level='database'] .tab-group-library-icon")).not.toBeNull();
    expect(host.querySelectorAll(".tab-tree-guide--through")).toHaveLength(2);
    expect(host.querySelectorAll(".tab-tree-guide--branch")).toHaveLength(2);
    expect(host.querySelectorAll(".tab-tree-guide--last-branch")).toHaveLength(3);

    const databaseHeader = host.querySelector<HTMLElement>("[data-tree-level='database']")!;
    databaseHeader.click();
    await settle();
    expect(databaseHeader.querySelector(".tab-tree-guide--start")).toBeNull();

    app.unmount();
    host.remove();
  });

  it.each(["plugin-workbench", "plugin-filesystem"] as const)("renders standalone %s tabs outside the connection hierarchy", async (mode) => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "sidebar";
    settings.editorSettings.tabPlacement = "left";
    const pluginTabId = mode === "plugin-workbench" ? store.openPluginWorkbench("io.dbx.ssh", "io.dbx.ssh.workbench", { title: "SSH server" }) : store.openPluginFilesystem("io.dbx.ssh", "io.dbx.ssh.files", { title: "SSH server" });
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), pluginTabId, pinia);
    await settle();

    expect(host.querySelectorAll(".tab-group-header")).toHaveLength(0);
    expect(host.querySelector(`[data-tab-id="${pluginTabId}"]`)?.textContent).toContain("SSH server");

    app.unmount();
    host.remove();
  });

  it.each((["connection", "database", "database-type"] as const).flatMap((groupMode) => (["single", "two-row"] as const).map((rows) => ({ groupMode, rows }))))("labels connectionless plugins with the plugin center icon in $groupMode $rows groups", async ({ groupMode, rows }) => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = groupMode;
    settings.editorSettings.tabGroupRows = rows;
    settings.editorSettings.tabPlacement = rows === "single" ? "left" : "top";
    const workbenchId = store.openPluginWorkbench("io.dbx.ssh", "io.dbx.ssh.workbench", { title: "SSH server" });
    const filesystemId = store.openPluginFilesystem("io.dbx.ssh", "io.dbx.ssh.files", { title: "SSH files" });
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), workbenchId, pinia);

    try {
      await settle();
      const headers = host.querySelectorAll<HTMLButtonElement>(".tab-group-header");
      expect(headers).toHaveLength(1);
      expect(headers[0]!.title).toBe("Plugins");
      expect(headers[0]!.querySelector(".lucide-plug-zap.text-violet-600")).not.toBeNull();
      expect(headers[0]!.querySelector("img.database-logo")).toBeNull();
      expect(host.querySelector(`[data-tab-id="${workbenchId}"]`)?.textContent).toContain("SSH server");
      expect(host.querySelector(`[data-tab-id="${filesystemId}"]`)?.textContent).toContain("SSH files");
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it.each((["connection", "sidebar"] as const).flatMap((groupMode) => (["single", "two-row"] as const).map((rows) => ({ groupMode, rows }))))("uses the plugin center icon for real plugin connections in $groupMode $rows headers", async ({ groupMode, rows }) => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "ssh-1",
        name: "SSH",
        db_type: "plugin",
        driver_profile: "plugin",
        host: "127.0.0.1",
        port: 22,
        color: "",
        plugin_id: "io.dbx.ssh",
        plugin_connection_provider: "io.dbx.ssh.connection",
      } as ConnectionConfig,
    ];
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = groupMode;
    settings.editorSettings.tabGroupRows = rows;
    settings.editorSettings.tabPlacement = rows === "single" ? "left" : "top";
    const pluginTabId = store.openPluginWorkbench("io.dbx.ssh", "io.dbx.ssh.workbench", { title: "SSH server", connectionId: "ssh-1" });
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), pluginTabId, pinia);
    try {
      await settle();
      const header = host.querySelector<HTMLButtonElement>(".tab-group-header")!;
      expect(header.title).toBe("SSH");
      expect(header.querySelector(".lucide-plug-zap.text-violet-600")).not.toBeNull();
      expect(header.querySelector("img")).toBeNull();
      // The group uses the common plugin icon; the page keeps its own asset.
      for (let index = 0; index < 20 && !host.querySelector(`[data-tab-id="${pluginTabId}"] img`); index += 1) {
        await new Promise((resolveTimeout) => setTimeout(resolveTimeout, 5));
      }
      expect(host.querySelector(`[data-tab-id="${pluginTabId}"] img`)).not.toBeNull();
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("keeps connectionless plugin and SQL groups separate when switching the two-row rail", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabGroupRows = "two-row";
    settings.editorSettings.tabPlacement = "top";
    const pluginTabId = store.openPluginWorkbench("io.dbx.ssh", "io.dbx.ssh.workbench", { title: "SSH server" });
    const queryTabId = store.createTab("", "", "Unbound SQL", "query");
    const { app, host, activeTab } = mountBar(store.groups[0]!.id, store.tabs.slice(), queryTabId, pinia, {
      "onActivate-tab": (tabId: string) => {
        activeTab.id = tabId;
      },
    });

    try {
      await settle();
      const headers = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header"));
      expect(headers.map((header) => header.title).sort()).toEqual(["Plugins", "Ungrouped"]);
      const pluginHeader = headers.find((header) => header.title === "Plugins")!;
      const queryHeader = headers.find((header) => header.title === "Ungrouped")!;
      expect(pluginHeader.querySelector(".lucide-plug-zap")).not.toBeNull();
      expect(queryHeader.querySelector(".lucide-database")).not.toBeNull();
      expect(host.querySelector(".tab-group-header img[src$='/pulsar.svg']")).toBeNull();
      expect(host.querySelector(`[data-tab-id="${queryTabId}"]`)).not.toBeNull();
      expect(host.querySelector(`[data-tab-id="${pluginTabId}"]`)).toBeNull();
      expect(host.querySelector(".tab-overflow-control")).not.toBeNull();

      pluginHeader.click();
      await settle();
      expect(host.querySelector(`[data-tab-id="${pluginTabId}"]`)).not.toBeNull();
      expect(host.querySelector(`[data-tab-id="${queryTabId}"]`)).toBeNull();
      expect(host.querySelector(".tab-overflow-control")).not.toBeNull();

      queryHeader.click();
      await settle();
      expect(host.querySelector(`[data-tab-id="${queryTabId}"]`)).not.toBeNull();
      expect(host.querySelector(`[data-tab-id="${pluginTabId}"]`)).toBeNull();
      expect(host.querySelector(".tab-overflow-control")).not.toBeNull();
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("keeps the tab overflow control available for every multi-tab group in two-row mode", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabGroupRows = "two-row";
    settings.editorSettings.tabPlacement = "top";
    const mysqlTabId = store.createTab("mysql-1", "app", "MySQL 1", "query");
    store.createTab("mysql-1", "app", "MySQL 2", "query");
    store.createTab("mongo-1", "app", "Mongo 1", "query");
    store.createTab("mongo-1", "app", "Mongo 2", "query");
    const { app, host, activeTab } = mountBar(store.groups[0]!.id, store.tabs.slice(), mysqlTabId, pinia, {
      "onActivate-tab": (tabId: string) => {
        activeTab.id = tabId;
      },
    });

    try {
      await settle();
      expect(host.querySelector(".tab-overflow-control")).not.toBeNull();

      const mongoHeader = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header")).find((header) => header.title === "mongo-1");
      expect(mongoHeader).not.toBeUndefined();
      mongoHeader!.click();
      await settle();
      expect(host.querySelector(".tab-overflow-control")).not.toBeNull();
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("hides the horizontal strip scrollbar in two-row wrap mode and only renders it on real overflow in scroll mode", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabGroupRows = "two-row";
    settings.editorSettings.tabLayout = "wrap";
    settings.editorSettings.tabPlacement = "top";
    const mysqlTabId = store.createTab("mysql-1", "app", "MySQL 1", "query");
    store.createTab("mysql-1", "app", "MySQL 2", "query");
    store.createTab("mongo-1", "app", "Mongo 1", "query");
    const { app, host, activeTab } = mountBar(store.groups[0]!.id, store.tabs.slice(), mysqlTabId, pinia, {
      "onActivate-tab": (tabId: string) => {
        activeTab.id = tabId;
      },
    });

    try {
      await settle();
      const scrollEl = host.querySelector<HTMLElement>(".app-tab-scroll")!;
      let clientWidth = 400;
      let scrollWidth = 400;
      Object.defineProperty(scrollEl, "clientWidth", { configurable: true, get: () => clientWidth });
      Object.defineProperty(scrollEl, "scrollWidth", { configurable: true, get: () => scrollWidth });

      // Two-row wrap mode keeps the tab-list control but must never render the horizontal scrollbar.
      expect(host.querySelector(".tab-overflow-control")).not.toBeNull();
      expect(host.querySelector(".app-tab-strip .app-tab-scrollbar")).toBeNull();

      // Even if scroll geometry reports horizontal excess, wrap mode does not scroll horizontally.
      scrollWidth = 900;
      scrollEl.dispatchEvent(new Event("scroll"));
      await settle();
      expect(host.querySelector(".app-tab-strip .app-tab-scrollbar")).toBeNull();

      // Switching to scroll mode with genuine overflow renders the horizontal scrollbar.
      settings.editorSettings.tabLayout = "scroll";
      await settle();
      scrollEl.dispatchEvent(new Event("scroll"));
      await settle();
      expect(host.querySelector(".tab-overflow-control")).not.toBeNull();
      expect(host.querySelector(".app-tab-strip .app-tab-scrollbar")).not.toBeNull();

      // Switching back to wrap mode hides the horizontal scrollbar again.
      settings.editorSettings.tabLayout = "wrap";
      await settle();
      expect(host.querySelector(".app-tab-strip .app-tab-scrollbar")).toBeNull();

      // In scroll mode without overflow, the tab-list control stays while the scrollbar stays hidden.
      settings.editorSettings.tabLayout = "scroll";
      scrollWidth = 400;
      const mongoHeader = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header")).find((header) => header.title === "mongo-1");
      mongoHeader!.click();
      await settle();
      expect(host.querySelector(".tab-overflow-control")).not.toBeNull();
      expect(host.querySelector(".app-tab-strip .app-tab-scrollbar")).toBeNull();
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it.each(["single", "two-row"] as const)("keeps database icons for database-bound plugin pages in %s groups", async (rows) => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [{ id: "pg-1", name: "Postgres", db_type: "postgres", driver_profile: "postgres" } as ConnectionConfig];
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabGroupRows = rows;
    settings.editorSettings.tabPlacement = rows === "single" ? "left" : "top";
    const pluginTabId = store.openPluginWorkbench("io.dbx.example", "io.dbx.example.workbench", { title: "Database tool", connectionId: "pg-1" });
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), pluginTabId, pinia);

    try {
      await settle();
      const header = host.querySelector<HTMLButtonElement>(".tab-group-header")!;
      expect(header.title).toBe("Postgres");
      expect(header.querySelector("img[src$='/postgres.svg']")).not.toBeNull();
      expect(header.querySelector(".lucide-plug-zap")).toBeNull();
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("labels Redis database branches with their indexes and aliases", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "redis-1",
        name: "Redis Cache",
        db_type: "redis",
        driver_profile: "redis",
        host: "127.0.0.1",
        port: 6379,
        color: "",
        redis_database_aliases: { "1": "Sessions" },
      } as ConnectionConfig,
    ];
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "sidebar";
    settings.editorSettings.tabPlacement = "left";
    const db0 = store.createTab("redis-1", "0", "Redis 0", "redis");
    store.createTab("redis-1", "1", "Redis 1", "redis");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), db0, pinia);
    await settle();

    const headers = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header"));
    expect(headers.map((header) => header.title)).toEqual(["Redis Cache", "db0", "db1 · Sessions"]);

    app.unmount();
    host.remove();
  });

  it("collapses every sidebar connection and database branch from a header menu", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "sidebar";
    settings.editorSettings.tabPlacement = "left";
    store.createTab("mysql-1", "app", "App", "query");
    store.createTab("mysql-1", "audit", "Audit", "query");
    store.createTab("pg-1", "app", "Postgres", "query");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), store.activeTabId, pinia);
    await settle();

    host.querySelector<HTMLElement>(".tab-group-header")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    await settle();
    const menu = document.body.querySelector<HTMLElement>("[data-dbx-context-menu]")!;
    const collapseAll = Array.from(menu.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("Collapse all"));
    expect(collapseAll).toBeDefined();
    collapseAll!.click();
    await settle();

    expect(Array.from(host.querySelectorAll(".tab-group-header"), (header) => header.getAttribute("aria-expanded"))).toEqual(["false", "false", "false", "false", "false"]);
    expect(host.querySelectorAll(".tab-group-entry--collapsed")).toHaveLength(3);

    app.unmount();
    host.remove();
  });

  it("sizes the header chevron and rotates it only while the cluster is collapsed", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    const tabId = store.createTab("pg-1", "app", "PG 1", "query");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), tabId, pinia);
    const styles = document.createElement("style");
    styles.textContent = `html { font-size: 16px; }\n${sharedStyles}`;
    document.head.appendChild(styles);

    try {
      await settle();
      const header = host.querySelector<HTMLButtonElement>(".tab-group-header")!;
      // Group headers consistently expose the placement marker.
      expect(header.querySelector(".tab-group-database-icon")).not.toBeNull();
      expect(header.querySelector(".tab-group-marker")).not.toBeNull();
      const chevron = header.querySelector<HTMLElement>(".tab-group-chevron")!;
      expect(getComputedStyle(chevron).width).toBe("14px");
      expect(getComputedStyle(chevron).height).toBe("14px");
      expect(getComputedStyle(chevron).transition).toContain("transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)");
      expect(getComputedStyle(chevron).transform).toBe("rotate(0deg)");

      header.click();
      await settle();
      expect(chevron.classList.contains("tab-group-chevron--collapsed")).toBe(true);
      expect(header.getAttribute("aria-expanded")).toBe("false");
      expect(getComputedStyle(chevron).transform).toBe("rotate(-90deg)");

      header.click();
      await settle();
      expect(chevron.classList.contains("tab-group-chevron--collapsed")).toBe(false);
      expect(getComputedStyle(chevron).transform).toBe("rotate(0deg)");

      // The rail marker appears only under a vertical placement.
      settings.editorSettings.tabPlacement = "left";
      await settle();
      expect(host.querySelector(".tab-group-header .tab-group-marker")).not.toBeNull();
    } finally {
      app.unmount();
      host.remove();
      styles.remove();
    }
  });

  it("exposes the drag-back hit-test anchor and highlights itself as the detached drop target", async () => {
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "PG 1", "query");
    const mainGroup = store.groups[0];
    const { app, host } = mountBar(mainGroup.id, store.tabs.slice(), tabId, pinia, { detachedDropTarget: true });
    await settle();

    const bar = host.querySelector<HTMLElement>(".app-tab-bar");
    // Dropping a detached window over any pane's strip returns the tab, so
    // every strip must carry the hit-test anchor App unions rects over.
    expect(bar?.hasAttribute("data-main-tab-bar")).toBe(true);
    expect(bar?.classList.contains("ring-2")).toBe(true);
    expect(bar?.classList.contains("ring-inset")).toBe(true);

    app.unmount();
    host.remove();
  });

  it.each([
    { groupMode: "connection", menuTarget: "tab" },
    { groupMode: "connection", menuTarget: "header" },
    { groupMode: "sidebar", menuTarget: "tab" },
    { groupMode: "sidebar", menuTarget: "header" },
  ] as const)("preserves other $groupMode groups when closing the active group from its $menuTarget", async ({ groupMode, menuTarget }) => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = groupMode;
    settings.editorSettings.tabPlacement = "left";
    const survivor = store.createTab("mysql-1", "app", "Survivor", "query");
    store.createTab("oracle-1", "audit", "Expanded", "query");
    const closing = store.createTab("pg-1", "reports", "Closing", "query");
    const { app, host } = mountBar(store.focusedGroupId, store.tabs, closing, pinia, {
      get tabs() {
        return store.tabs;
      },
      get activeTabId() {
        return store.activeTabId;
      },
    });
    try {
      await settle();
      const survivorHeader = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header")).find((header) => header.title === "mysql-1")!;
      survivorHeader.click();
      await settle();
      expect(survivorHeader.getAttribute("aria-expanded")).toBe("false");
      const states = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header"), (header) => [header.title, header.getAttribute("aria-expanded")]);
      const target = menuTarget === "tab" ? host.querySelector<HTMLElement>(`[data-tab-id="${closing}"]`)! : Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header")).find((header) => header.title === "pg-1")!;
      target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
      await settle();
      const batchClose = Array.from(document.body.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent?.includes("Close multiple tabs"));
      if (batchClose) {
        batchClose.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
        await settle();
      }
      const closeGroup = Array.from(document.body.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent?.includes("Close group"));
      expect(closeGroup).toBeDefined();
      closeGroup!.click();
      await settle();
      expect(store.tabs.map((tab) => tab.id)).not.toContain(closing);
      expect(store.activeTabId).toBe(survivor);
      for (const header of host.querySelectorAll<HTMLButtonElement>(".tab-group-header")) {
        expect([header.title, header.getAttribute("aria-expanded")]).toEqual(states.find(([title]) => title === header.title));
      }
      store.activateTab(store.tabs.find((tab) => tab.id !== survivor)!.id);
      await settle();
      store.activateTab(survivor);
      await settle();
      expect(survivorHeader.getAttribute("aria-expanded")).toBe("true");
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("closes other tabs in the invoking pane and section when clicking the bulk close row", async () => {
    const store = useQueryStore();
    const target = store.createTab("pg-1", "app", "Keep", "query");
    const other = store.createTab("pg-1", "app", "Close", "query");
    const pinned = store.createTab("pg-1", "app", "Pinned", "query");
    const elsewhere = store.createTab("pg-1", "app", "Other pane", "query");
    store.togglePinnedTab(pinned);
    const mainGroup = store.groups[0];
    store.groups = [mainGroup, { id: "second-group", tabIds: [], activeTabId: null }];
    store.moveTabToGroup(elsewhere, "second-group");
    const { app, host } = mountBar(
      mainGroup.id,
      store.tabs.filter((tab) => tab.id !== elsewhere),
      other,
      pinia,
    );

    try {
      await settle();
      host.querySelector(`[data-tab-id="${target}"]`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      await settle();
      const batchClose = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent === "Close multiple tabs")!;
      batchClose.click();
      await settle();
      expect(new Set(store.tabs.map((tab) => tab.id))).toEqual(new Set([target, pinned, elsewhere]));
      expect(store.activeTabId).toBe(target);
      expect(document.querySelector("[data-dbx-context-menu]")).toBeNull();
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("closing a group stays within the invoking pane, sparing the same-key cluster elsewhere", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    const pgA = store.createTab("pg-1", "app", "PG 1", "query");
    const pgB = store.createTab("pg-1", "app", "PG 2", "query");
    const my = store.createTab("mysql-1", "app", "MY 1", "query");
    const mainGroup = store.groups[0];
    store.groups = [mainGroup, { id: "second-group", tabIds: [], activeTabId: null }];
    store.moveTabToGroup(pgB, "second-group");
    const mountedTabs = store.tabs.filter((tab) => tab.id === pgA || tab.id === my);
    const { app, host } = mountBar(mainGroup.id, mountedTabs, pgA, pinia);
    await settle();

    // The pg cluster spans main (pgA) and second-group (pgB). Closing the
    // group from THIS pane's menu is bar-local: main loses its pg cluster,
    // while the same-key cluster in second-group survives untouched.
    const pgPill = host.querySelector<HTMLElement>(`[data-tab-id="${pgA}"]`)!;
    expect(pgPill).not.toBeNull();
    pgPill.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    await settle();

    const menu = document.body.querySelector<HTMLElement>("[data-dbx-context-menu]")!;
    expect(menu).not.toBeNull();
    Array.from(menu.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.includes("Close multiple tabs"))!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    await settle();
    const closeGroupItem = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent?.includes("Close group"));
    expect(closeGroupItem).toBeDefined();
    closeGroupItem!.click();
    await settle();

    const remainingIds = store.tabs.map((tab) => tab.id);
    expect(remainingIds).not.toContain(pgA);
    expect(remainingIds).toEqual(expect.arrayContaining([pgB, my]));
    // second-group keeps its tab, so it is not pruned either.
    expect(store.groups.map((group) => group.id)).toEqual(expect.arrayContaining(["second-group"]));
    expect(store.groups.find((group) => group.id === "second-group")?.tabIds).toEqual([pgB]);
    expect(store.groups.find((group) => group.id === mainGroup.id)?.tabIds).toEqual([my]);

    app.unmount();
    host.remove();
  });

  it("closing a group spares the pinned cluster that shares its key", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    const pgA = store.createTab("pg-1", "app", "PG 1", "query");
    const pgB = store.createTab("pg-1", "app", "PG 2", "query");
    store.togglePinnedTab(pgB);
    const mainGroup = store.groups[0];
    const { app, host } = mountBar(mainGroup.id, store.tabs.slice(), pgA, pinia);
    await settle();

    const pgPill = host.querySelector<HTMLElement>(`[data-tab-id="${pgA}"]`)!;
    pgPill.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    await settle();
    const menu = document.body.querySelector<HTMLElement>("[data-dbx-context-menu]")!;
    Array.from(menu.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.includes("Close multiple tabs"))!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    await settle();
    const closeGroupItem = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent?.includes("Close group"));
    expect(closeGroupItem).toBeDefined();
    closeGroupItem!.click();
    await settle();

    // The regular cluster is gone; the pinned tab with the same key survives.
    const remainingIds = store.tabs.map((tab) => tab.id);
    expect(remainingIds).toEqual([pgB]);

    app.unmount();
    host.remove();
  });

  it("offers the detach entry only for query and data tabs and emits the tab upward", async () => {
    const store = useQueryStore();
    const queryId = store.createTab("pg-1", "app", "PG 1", "query");
    const mongoId = store.createTab("mongo-1", "app", "MG 1", "mongo");
    const mainGroup = store.groups[0];
    const detached: string[] = [];
    const { app, host } = mountBar(mainGroup.id, store.tabs.slice(), queryId, pinia, { canDetachTabs: true, "onDetach-tab": (tab: { id: string }) => detached.push(tab.id) });
    await settle();

    const openMenu = async (tabId: string) => {
      host.querySelector<HTMLElement>(`[data-tab-id="${tabId}"]`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
      await settle();
      const menu = document.body.querySelector<HTMLElement>("[data-dbx-context-menu]")!;
      return Array.from(menu.querySelectorAll<HTMLButtonElement>("button"));
    };

    // Query tab: the entry exists and routes the whole tab object upward.
    const queryItems = await openMenu(queryId);
    const detachItem = queryItems.find((button) => button.textContent?.includes("Open in new window"));
    expect(detachItem).toBeDefined();
    detachItem!.click();
    await settle();
    expect(detached).toEqual([queryId]);

    // Non-query/data tab: the entry is not rendered at all.
    const mongoItems = await openMenu(mongoId);
    expect(mongoItems.find((button) => button.textContent?.includes("Open in new window"))).toBeUndefined();

    app.unmount();
    host.remove();
  });

  it.each([
    { placement: "left", groupMode: "database-type" },
    { placement: "left", groupMode: "connection" },
    { placement: "left", groupMode: "sidebar" },
    { placement: "left", groupMode: "none" },
    { placement: "right", groupMode: "sidebar" },
    { placement: "top", groupMode: "connection" },
    { placement: "bottom", groupMode: "connection" },
  ] as const)("opens every tab type in a new window with $placement $groupMode navigation", async ({ placement, groupMode }) => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabPlacement = placement;
    settings.editorSettings.tabGroupMode = groupMode;
    for (const mode of ["query", "data", "objects", "structure", "mongo"] as const) {
      store.createTab("pg-1", "app", mode, mode);
    }
    store.openPluginWorkbench("io.dbx.ssh", "io.dbx.ssh.workbench", { title: "SSH server", connectionId: "pg-1", forceNew: true });
    const coordinator = {
      openTabInNewWindow: vi.fn(async () => {}),
      otherTabWindows: ref([]),
      refreshOtherTabWindows: vi.fn(async () => {}),
    } as unknown as ReturnType<typeof useTabWindowTransfer>;
    const detached = vi.fn();
    const { app, host } = mountBar(store.groups[0].id, store.tabs.slice(), store.activeTabId, pinia, { canDetachTabs: true, "onDetach-tab": detached }, coordinator);
    try {
      await settle();
      for (const tab of store.tabs) {
        host.querySelector<HTMLElement>(`[data-tab-id="${tab.id}"]`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
        await settle();
        const open = Array.from(document.body.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent?.includes("Open in new window"));
        expect(open, `${tab.mode} tab`).toBeDefined();
        open!.click();
        await settle();
        expect(coordinator.openTabInNewWindow).toHaveBeenLastCalledWith(tab);
      }
      expect(coordinator.openTabInNewWindow).toHaveBeenCalledTimes(store.tabs.length);
      expect(detached).not.toHaveBeenCalled();
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("renders plugin workbench tabs with the plugin icon instead of the code fallback", async () => {
    const store = useQueryStore();
    const pluginTabId = store.openPluginWorkbench("io.dbx.ssh", "io.dbx.ssh.workbench", { title: "SSH server", connectionId: "ssh-1", forceNew: true });
    const { app, host } = mountBar(store.groups[0].id, store.tabs.slice(), pluginTabId, pinia);
    await settle();
    // PluginIcon loads the asset asynchronously; wait for the blob <img> to appear.
    for (let i = 0; i < 20 && !host.querySelector(`[data-tab-id="${pluginTabId}"] img`); i += 1) {
      await new Promise((resolveTimeout) => setTimeout(resolveTimeout, 5));
    }

    const pill = host.querySelector<HTMLElement>(`[data-tab-id="${pluginTabId}"]`);
    expect(pill).toBeTruthy();
    expect(pill!.querySelector("img")).toBeTruthy();

    app.unmount();
    host.remove();
  });
});

describe("EditorGroupTabBar special page navigation", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    setActivePinia(createPinia());
  });

  function mountSpecialBar(extraProps: Record<string, unknown> = {}) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    const tabId = store.createTab("pg-1", "app", "Query", "query");
    const specialPageTabs = reactive({ settingsOpen: true, settingsActive: true, driverStoreOpen: true, driverStoreActive: false, driverUpdateCount: 105 });
    const events: string[] = [];
    const mounted = mountBar(store.focusedGroupId, store.tabs.slice(), tabId, pinia, {
      specialPageTabs,
      "onActivate-settings": () => events.push("activate-settings"),
      "onActivate-driver-store": () => events.push("activate-driver-store"),
      "onClose-settings": () => events.push("close-settings"),
      "onClose-driver-store": () => events.push("close-driver-store"),
      ...extraProps,
    });
    return { ...mounted, store, settings, tabId, specialPageTabs, events };
  }

  it("returns from a special page when the current two-row group is clicked", async () => {
    const activate = vi.fn();
    const { app, host, settings, tabId } = mountSpecialBar({ "onActivate-tab": activate });
    settings.editorSettings.tabGroupRows = "two-row";
    try {
      await settle();
      const group = host.querySelector<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header");
      expect(group).not.toBeNull();
      group!.click();
      await settle();
      expect(activate).toHaveBeenCalledWith(tabId);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it.each(["classic", "separated"] as const)("keeps grouped tabs and both special pages at every placement in %s layout", async (layout) => {
    const { app, host, settings, store, tabId } = mountSpecialBar();
    settings.editorSettings.appLayout = layout;
    for (const placement of ["top", "bottom", "left", "right"] as const) {
      settings.editorSettings.tabPlacement = placement;
      await settle();
      expect(host.querySelectorAll(".tab-group-header")).toHaveLength(1);
      expect(host.querySelectorAll("[data-settings-page-tab]")).toHaveLength(1);
      expect(host.querySelectorAll("[data-driver-store-tab]")).toHaveLength(1);
      expect(host.querySelector(`[data-tab-id="${tabId}"]`)?.getAttribute("data-active-tab")).toBe("false");
      expect(host.querySelector(".tab-group-header--active")).toBeNull();
      expect(store.activeTabId).toBe(tabId);
      const vertical = placement === "left" || placement === "right";
      expect(host.querySelector(".app-tab-bar")?.classList.contains("vertical-tab-layout")).toBe(vertical);
      // The vertical rail keeps the classic top bar's muted tone (#13236).
      expect(host.querySelector(".app-tab-bar")?.classList.contains("bg-muted")).toBe(vertical || layout === "classic");
      const special = host.querySelector<HTMLElement>("[data-settings-page-tab]")!;
      expect(special.classList.contains("h-8")).toBe(vertical);
      expect(special.style.boxShadow).toBe(vertical ? "" : layout === "classic" ? "inset 0 -2px 0 color-mix(in srgb, var(--foreground) 72%, transparent)" : "");
    }
    app.unmount();
    host.remove();
  });

  it.each(["left", "right"] as const)("keeps collapsed %s special tabs accessible and closable without labels or badges", async (placement) => {
    const { app, host, settings, events } = mountSpecialBar({ tabBarCollapsed: true });
    settings.editorSettings.tabPlacement = placement;
    await settle();
    for (const [selector, action] of [
      ["[data-settings-page-tab]", "settings"],
      ["[data-driver-store-tab]", "driver-store"],
    ]) {
      const tab = host.querySelector<HTMLElement>(selector!)!;
      expect(tab.getAttribute("aria-label")).toBe(tab.title);
      expect(tab.getAttribute("tabindex")).toBe("0");
      expect(tab.textContent?.trim()).toBe("");
      expect(tab.querySelector("button")).toBeNull();
      tab.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      tab.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      tab.dispatchEvent(new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true }));
      expect(events).toEqual(expect.arrayContaining([`activate-${action}`, `close-${action}`]));
      expect(events.filter((event) => event === `activate-${action}`)).toHaveLength(2);
    }
    app.unmount();
    host.remove();
  });

  it.each(["classic", "separated"] as const)("lets side-tab wrappers size to their rows while preserving the %s horizontal layout", async (layout) => {
    const { app, host, settings, tabId } = mountSpecialBar();
    settings.editorSettings.appLayout = layout;
    for (const placement of ["top", "left", "bottom", "right", "top"] as const) {
      settings.editorSettings.tabPlacement = placement;
      await settle();
      const tab = host.querySelector<HTMLElement>(`[data-tab-id="${tabId}"]`)!;
      const wrapper = tab.closest<HTMLElement>(".app-tab-scroll > div")!;
      expect(wrapper).not.toBeNull();
      expect(wrapper).not.toBe(tab);
      const horizontal = placement === "top" || placement === "bottom";
      expect(wrapper.classList.contains("h-full")).toBe(layout === "classic" && horizontal);
    }
    app.unmount();
    host.remove();
  });

  it("restores normal activation without resetting a collapsed semantic group", async () => {
    const { app, host, specialPageTabs, tabId, store } = mountSpecialBar();
    await settle();
    const header = host.querySelector<HTMLButtonElement>(".tab-group-header")!;
    header.click();
    await settle();
    expect(header.getAttribute("aria-expanded")).toBe("false");
    specialPageTabs.settingsActive = false;
    await settle();
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(store.activeTabId).toBe(tabId);
    header.click();
    await settle();
    expect(host.querySelector(`[data-tab-id="${tabId}"]`)?.getAttribute("data-active-tab")).toBe("true");
    expect(host.querySelector(".tab-group-header--active")).not.toBeNull();
    app.unmount();
    host.remove();
  });

  it("preserves special-tab context menu close scope and prevents close-button activation", async () => {
    const { app, host, events, store, tabId } = mountSpecialBar();
    await settle();
    const tab = host.querySelector<HTMLElement>("[data-settings-page-tab]")!;
    tab.querySelector<HTMLButtonElement>("button")!.click();
    expect(events).toEqual(["close-settings"]);
    tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    await settle();
    const menu = document.body.querySelector<HTMLElement>("[data-dbx-context-menu]")!;
    const closeOther = Array.from(menu.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("Close other tabs"))!;
    expect(closeOther).toBeDefined();
    closeOther.click();
    await settle();
    expect(events).toEqual(["close-settings", "close-driver-store"]);
    expect(store.tabs.map((item) => item.id)).toEqual([tabId]);
    app.unmount();
    host.remove();
  });
});

describe("EditorGroupTabBar group header drag reordering", () => {
  let pinia: ReturnType<typeof createPinia>;

  beforeEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    pinia = createPinia();
    setActivePinia(pinia);
  });

  function pointerDown(element: HTMLElement, x: number, y: number, options: Partial<PointerEventInit> = {}) {
    element.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        clientX: x,
        clientY: y,
        pointerId: 1,
        pointerType: "mouse",
        ...options,
      }),
    );
  }

  function pointerMove(x: number, y: number, options: Partial<PointerEventInit> = {}) {
    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        buttons: 1,
        clientX: x,
        clientY: y,
        pointerId: 1,
        pointerType: "mouse",
        ...options,
      }),
    );
  }

  function pointerUp(x: number, y: number, options: Partial<PointerEventInit> = {}) {
    window.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        buttons: 0,
        clientX: x,
        clientY: y,
        pointerId: 1,
        pointerType: "mouse",
        ...options,
      }),
    );
  }

  function mockRect(element: HTMLElement, rect: { left: number; top: number; width: number; height: number }) {
    element.getBoundingClientRect = () =>
      ({
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        x: rect.left,
        y: rect.top,
        toJSON: () => ({}),
      }) as DOMRect;
  }

  it("reorders two-row group headers via pointer events, prevents native dragstart, and suppresses the trailing click", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabGroupRows = "two-row";
    settings.editorSettings.tabPlacement = "top";
    settings.editorSettings.tabSortMode = "manual";
    const persistSpy = vi.spyOn(settings, "updateEditorSettingsAndPersist").mockImplementation(async (partial) => {
      settings.updateEditorSettings(partial);
    });

    const alphaId = store.createTab("alpha-1", "app", "Alpha 1", "query");
    store.createTab("beta-1", "app", "Beta 1", "query");
    store.createTab("gamma-1", "app", "Gamma 1", "query");
    const activateTab = vi.fn();
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), alphaId, pinia, {
      "onActivate-tab": activateTab,
    });

    try {
      await settle();
      const headers = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header"));
      expect(headers.map((header) => header.title)).toEqual(["alpha-1", "beta-1", "gamma-1"]);
      // Pointer-driven drag replaces HTML5 draggable so WebView2's native file-drop target cannot block it.
      expect(headers.every((header) => header.getAttribute("draggable") === null)).toBe(true);
      expect(headers.every((header) => header.dataset.tabGroupDraggable === "true")).toBe(true);

      const nativeDragStart = new Event("dragstart", { bubbles: true, cancelable: true });
      headers[0]!.dispatchEvent(nativeDragStart);
      expect(nativeDragStart.defaultPrevented).toBe(true);

      mockRect(headers[0]!, { left: 0, top: 0, width: 80, height: 28 });
      mockRect(headers[1]!, { left: 84, top: 0, width: 80, height: 28 });
      mockRect(headers[2]!, { left: 168, top: 0, width: 80, height: 28 });

      const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(headers[2]!);

      // Drag alpha-1 onto the right half of gamma-1 -> [beta-1, gamma-1, alpha-1].
      pointerDown(headers[0]!, 40, 14);
      pointerMove(230, 14);
      await settle();
      expect(headers[0]!.style.opacity).toBe("0.4");
      expect(headers[2]!.style.boxShadow).toBe("inset -2px 0 var(--ring)");
      expect(document.body.style.cursor).toBe("grabbing");

      pointerUp(230, 14);
      // A click fired synchronously on pointerup must be swallowed instead of switching groups.
      headers[2]!.click();
      await settle();

      expect(activateTab).not.toHaveBeenCalled();
      expect(document.body.style.cursor).toBe("");
      expect(persistSpy).toHaveBeenCalledWith({ tabGroupOrders: { connection: ["beta-1", "gamma-1", "alpha-1"] } });
      expect(Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header"), (header) => header.title)).toEqual(["beta-1", "gamma-1", "alpha-1"]);

      // Dropping into the empty tail of the rail moves beta-1 after alpha-1.
      const rail = host.querySelector<HTMLElement>(".tab-group-rail-scroll")!;
      const reordered = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header"));
      mockRect(reordered[0]!, { left: 0, top: 0, width: 80, height: 28 });
      mockRect(reordered[1]!, { left: 84, top: 0, width: 80, height: 28 });
      mockRect(reordered[2]!, { left: 168, top: 0, width: 80, height: 28 });
      elementFromPoint.mockReturnValue(rail);

      pointerDown(reordered[0]!, 40, 14);
      pointerMove(320, 14);
      await settle();
      expect(reordered[2]!.style.boxShadow).toBe("inset -2px 0 var(--ring)");
      pointerUp(320, 14);
      await settle();

      expect(Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header"), (header) => header.title)).toEqual(["gamma-1", "alpha-1", "beta-1"]);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("reorders two-row groups accurately on first drag when pinned and regular tabs coexist", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabGroupRows = "two-row";
    settings.editorSettings.tabPlacement = "top";
    settings.editorSettings.tabSortMode = "manual";
    vi.spyOn(settings, "updateEditorSettingsAndPersist").mockImplementation(async (partial) => {
      settings.updateEditorSettings(partial);
    });

    const pgTabId = store.createTab("pg-1", "app", "PG 1", "query");
    store.togglePinnedTab(pgTabId);
    const mysqlTabId = store.createTab("mysql-1", "app", "MySQL 1", "query");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), mysqlTabId, pinia);

    try {
      await settle();
      const headers = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header"));
      expect(headers.map((header) => header.title)).toEqual(["mysql-1", "pg-1"]);
      mockRect(headers[0]!, { left: 0, top: 0, width: 80, height: 28 });
      mockRect(headers[1]!, { left: 84, top: 0, width: 80, height: 28 });

      vi.spyOn(document, "elementFromPoint").mockReturnValue(headers[0]!);

      pointerDown(headers[1]!, 120, 14);
      pointerMove(10, 14);
      await settle();
      pointerUp(10, 14);
      await settle();

      expect(Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header"), (header) => header.title)).toEqual(["pg-1", "mysql-1"]);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("reorders single-row groups when dropping over another group's member tab and keeps collapsed state intact", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabGroupRows = "single";
    settings.editorSettings.tabPlacement = "top";
    settings.editorSettings.tabSortMode = "manual";
    vi.spyOn(settings, "updateEditorSettingsAndPersist").mockImplementation(async (partial) => {
      settings.updateEditorSettings(partial);
    });

    const mysqlTabId = store.createTab("mysql-1", "app", "MySQL 1", "query");
    const pgTab1 = store.createTab("pg-1", "app", "PG 1", "query");
    const pgTab2 = store.createTab("pg-1", "app", "PG 2", "query");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), mysqlTabId, pinia);

    try {
      await settle();
      const headers = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header"));
      expect(headers.map((header) => header.title)).toEqual(["mysql-1", "pg-1"]);
      const pgEntry1 = host.querySelector<HTMLElement>(`[data-tab-id="${pgTab1}"]`)!.closest<HTMLElement>(".tab-group-entry")!;
      const pgEntry2 = host.querySelector<HTMLElement>(`[data-tab-id="${pgTab2}"]`)!.closest<HTMLElement>(".tab-group-entry")!;
      const pgPill2 = host.querySelector<HTMLElement>(`[data-tab-id="${pgTab2}"]`)!;

      mockRect(headers[0]!, { left: 0, top: 0, width: 70, height: 28 });
      mockRect(headers[1]!, { left: 160, top: 0, width: 70, height: 28 });
      mockRect(pgEntry1, { left: 230, top: 0, width: 90, height: 28 });
      mockRect(pgEntry2, { left: 320, top: 0, width: 90, height: 28 });

      vi.spyOn(document, "elementFromPoint").mockReturnValue(pgPill2);

      pointerDown(headers[0]!, 35, 14);
      pointerMove(390, 14);
      await settle();
      expect(pgPill2.style.boxShadow).toBe("inset -2px 0 var(--ring)");

      pointerUp(390, 14);
      headers[0]!.click();
      await settle();

      const reordered = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header"));
      expect(reordered.map((header) => header.title)).toEqual(["pg-1", "mysql-1"]);
      // The suppressed click after drag must not collapse mysql-1.
      expect(reordered[1]!.getAttribute("aria-expanded")).toBe("true");
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("reorders vertical sidebar connection groups and unbound empty-key groups while respecting sort mode and pane isolation", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "sidebar";
    settings.editorSettings.tabPlacement = "left";
    settings.editorSettings.tabSortMode = "manual";
    vi.spyOn(settings, "updateEditorSettingsAndPersist").mockImplementation(async (partial) => {
      settings.updateEditorSettings(partial);
    });

    const mysqlId = store.createTab("mysql-1", "app", "MySQL 1", "query");
    store.createTab("pg-1", "app", "PG 1", "query");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), mysqlId, pinia);

    try {
      await settle();
      const connHeaders = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-tree-level="connection"]'));
      const dbHeaders = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-tree-level="database"]'));
      expect(connHeaders.map((header) => header.title)).toEqual(["mysql-1", "pg-1"]);
      expect(dbHeaders.every((header) => header.dataset.tabGroupDraggable === undefined)).toBe(true);

      mockRect(connHeaders[0]!, { left: 0, top: 0, width: 200, height: 28 });
      mockRect(connHeaders[1]!, { left: 0, top: 90, width: 200, height: 28 });

      // Cross-pane drop target must be ignored.
      const foreignBar = document.createElement("div");
      foreignBar.dataset.groupId = "other-pane";
      const foreignHeader = document.createElement("button");
      foreignHeader.dataset.tabGroupReorderKey = "pg-1";
      foreignHeader.dataset.tabGroupReorderSection = "regular";
      mockRect(foreignHeader, { left: 0, top: 90, width: 200, height: 28 });
      foreignBar.appendChild(foreignHeader);
      document.body.appendChild(foreignBar);

      const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(foreignHeader);

      pointerDown(connHeaders[0]!, 50, 14);
      pointerMove(50, 110);
      await settle();
      pointerUp(50, 110);
      await settle();
      expect(Array.from(host.querySelectorAll<HTMLButtonElement>('[data-tree-level="connection"]'), (header) => header.title)).toEqual(["mysql-1", "pg-1"]);

      // Same-pane vertical reorder works when moving pg-1 above mysql-1.
      elementFromPoint.mockReturnValue(connHeaders[0]!);
      pointerDown(connHeaders[1]!, 50, 104);
      pointerMove(50, 6);
      await settle();
      expect(connHeaders[0]!.style.boxShadow).toBe("inset 0 2px var(--ring)");
      pointerUp(50, 6);
      await settle();
      expect(Array.from(host.querySelectorAll<HTMLButtonElement>('[data-tree-level="connection"]'), (header) => header.title)).toEqual(["pg-1", "mysql-1"]);

      // Non-manual sort mode disables group header dragging.
      settings.editorSettings.tabSortMode = "title-asc";
      await settle();
      expect(host.querySelectorAll('[data-tab-group-draggable="true"]')).toHaveLength(0);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("supports reordering empty-key unbound SQL groups alongside plugin groups and cleans up on pointercancel", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabGroupRows = "two-row";
    settings.editorSettings.tabPlacement = "top";
    settings.editorSettings.tabSortMode = "manual";
    vi.spyOn(settings, "updateEditorSettingsAndPersist").mockImplementation(async (partial) => {
      settings.updateEditorSettings(partial);
    });

    const pluginId = store.openPluginWorkbench("io.dbx.ssh", "io.dbx.ssh.workbench", { title: "SSH" });
    store.createTab("", "", "Unbound SQL", "query");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), pluginId, pinia);

    try {
      await settle();
      const headers = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header"));
      expect(headers.map((header) => header.title)).toEqual(["Ungrouped", "Plugins"]);
      expect(headers[0]!.dataset.tabGroupReorderKey).toBe("");
      expect(headers[1]!.dataset.tabGroupReorderKey).toBe("connectionless:plugin");
      mockRect(headers[0]!, { left: 0, top: 0, width: 90, height: 28 });
      mockRect(headers[1]!, { left: 94, top: 0, width: 90, height: 28 });

      vi.spyOn(document, "elementFromPoint").mockReturnValue(headers[1]!);

      // pointercancel cleans up without reordering and must not swallow the next click.
      pointerDown(headers[0]!, 45, 14);
      pointerMove(160, 14);
      await settle();
      expect(document.body.style.cursor).toBe("grabbing");
      window.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 1 }));
      await settle();
      expect(document.body.style.cursor).toBe("");
      expect(Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header"), (header) => header.title)).toEqual(["Ungrouped", "Plugins"]);

      // Completing the drag moves empty-key Ungrouped after Plugins.
      pointerDown(headers[0]!, 45, 14);
      pointerMove(170, 14);
      await settle();
      pointerUp(170, 14);
      await settle();
      expect(Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header"), (header) => header.title)).toEqual(["Plugins", "Ungrouped"]);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("preserves unrelated regular-section group order when reordering inside the pinned section", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabGroupRows = "single";
    settings.editorSettings.tabPlacement = "top";
    settings.editorSettings.tabSortMode = "manual";
    const persistSpy = vi.spyOn(settings, "updateEditorSettingsAndPersist").mockImplementation(async (partial) => {
      settings.updateEditorSettings(partial);
    });

    const alphaRegular = store.createTab("alpha-1", "app", "Alpha", "query");
    store.createTab("pg-1", "app", "PG regular", "query");
    const mysqlPinned = store.createTab("mysql-1", "app", "MySQL pinned", "query");
    const pgPinned = store.createTab("pg-1", "app", "PG pinned", "query");
    store.togglePinnedTab(mysqlPinned);
    store.togglePinnedTab(pgPinned);
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), alphaRegular, pinia);

    try {
      await settle();
      const fixedHeaders = Array.from(host.querySelectorAll<HTMLButtonElement>('.tab-group-header[data-tab-group-reorder-section="fixed"]'));
      const regularHeaders = Array.from(host.querySelectorAll<HTMLButtonElement>('.tab-group-header[data-tab-group-reorder-section="regular"]'));
      expect(fixedHeaders.map((header) => header.title)).toEqual(["mysql-1", "pg-1"]);
      expect(regularHeaders.map((header) => header.title)).toEqual(["alpha-1", "pg-1"]);

      mockRect(fixedHeaders[0]!, { left: 0, top: 0, width: 80, height: 28 });
      mockRect(fixedHeaders[1]!, { left: 160, top: 0, width: 80, height: 28 });
      vi.spyOn(document, "elementFromPoint").mockReturnValue(fixedHeaders[0]!);

      // Reorder pg-1 before mysql-1 in the pinned section; alpha-1 must remain before pg-1 in the regular section.
      pointerDown(fixedHeaders[1]!, 200, 14);
      pointerMove(10, 14);
      await settle();
      pointerUp(10, 14);
      await settle();

      expect(persistSpy).toHaveBeenCalledWith({ tabGroupOrders: { connection: ["alpha-1", "pg-1", "mysql-1"] } });
      expect(Array.from(host.querySelectorAll<HTMLButtonElement>('.tab-group-header[data-tab-group-reorder-section="fixed"]'), (header) => header.title)).toEqual(["pg-1", "mysql-1"]);
      expect(Array.from(host.querySelectorAll<HTMLButtonElement>('.tab-group-header[data-tab-group-reorder-section="regular"]'), (header) => header.title)).toEqual(["alpha-1", "pg-1"]);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("clears click suppression on blur and pointercancel so subsequent header clicks are never swallowed", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "sidebar";
    settings.editorSettings.tabPlacement = "left";
    settings.editorSettings.tabSortMode = "manual";

    const mysqlId = store.createTab("mysql-1", "app", "MySQL 1", "query");
    store.createTab("pg-1", "app", "PG 1", "query");
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), mysqlId, pinia);

    try {
      await settle();
      const connHeader = host.querySelector<HTMLButtonElement>('[data-tree-level="connection"]')!;
      const dbHeader = host.querySelector<HTMLButtonElement>('[data-tree-level="database"]')!;
      expect(dbHeader.getAttribute("aria-expanded")).toBe("true");
      vi.spyOn(document, "elementFromPoint").mockReturnValue(connHeader);

      // Start an active drag, then cancel via window blur.
      pointerDown(connHeader, 40, 10);
      pointerMove(40, 40);
      await settle();
      window.dispatchEvent(new Event("blur"));
      await settle();

      // Clicking a non-draggable database header (no pointerdown handler) must still toggle it immediately.
      dbHeader.click();
      await settle();
      expect(dbHeader.getAttribute("aria-expanded")).toBe("false");

      // Same guarantee for pointercancel followed by keyboard-style click without pointerdown.
      pointerDown(connHeader, 40, 10);
      pointerMove(40, 40);
      await settle();
      window.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 1 }));
      await settle();

      dbHeader.click();
      await settle();
      expect(dbHeader.getAttribute("aria-expanded")).toBe("true");
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("renders username@connection labels in tab pills and connection group headers with fallback for userless connections", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      { id: "dev-order", name: "order-db", username: "dev_user", db_type: "mysql", database: "orders" } as ConnectionConfig,
      { id: "test-order", name: "order-db", username: "test_user", db_type: "mysql", database: "orders" } as ConnectionConfig,
      { id: "local-sqlite", name: "local.db", username: "", db_type: "sqlite", database: "main" } as ConnectionConfig,
    ];
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.compactTabTitle = true;
    settings.editorSettings.tabGroupMode = "none";
    settings.editorSettings.connectionTabTitleFormat = "connection";

    const devTabId = store.createTab("dev-order", "orders", undefined, "query");
    const testTabId = store.createTab("test-order", "orders", undefined, "query");
    const sqliteTabId = store.createTab("local-sqlite", "main", undefined, "query");

    const { app, host } = mountBar(store.groups[0]!.id, store.tabs.slice(), devTabId, pinia);

    try {
      await settle();
      const tabLabel = (id: string) => {
        const pill = host.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!;
        const base = pill.querySelector<HTMLElement>("[data-tab-title-base]")?.textContent?.trim() ?? "";
        const suffix = pill.querySelector<HTMLElement>("[data-tab-title-suffix]")?.textContent?.trim() ?? "";
        return suffix ? `${base} ${suffix}` : base;
      };

      expect(tabLabel(devTabId)).toBe("order-db 1");
      expect(tabLabel(testTabId)).toBe("order-db 2");
      expect(tabLabel(sqliteTabId)).toBe("local.db");

      settings.editorSettings.connectionTabTitleFormat = "user-at-connection";
      await settle();

      expect(tabLabel(devTabId)).toBe("dev_user@order-db");
      expect(tabLabel(testTabId)).toBe("test_user@order-db");
      expect(tabLabel(sqliteTabId)).toBe("local.db");

      settings.editorSettings.tabGroupMode = "connection";
      await settle();

      const groupHeaders = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header"), (header) => header.title);
      expect(groupHeaders).toEqual(["dev_user@order-db", "local.db", "test_user@order-db"]);
    } finally {
      app.unmount();
      host.remove();
    }
  });
});

describe("EditorGroupTabBar group close actions (#16437)", () => {
  let pinia: ReturnType<typeof createPinia>;

  beforeEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    pinia = createPinia();
    setActivePinia(pinia);
  });

  async function openContextMenuOn(target: HTMLElement) {
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 16, clientY: 16 }));
    await settle();
    return document.body.querySelector<HTMLElement>("[data-dbx-context-menu]")!;
  }

  async function openBatchCloseSubmenu(tabEl: HTMLElement) {
    const menu = await openContextMenuOn(tabEl);
    const batchClose = Array.from(menu.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("Close multiple tabs"));
    expect(batchClose).toBeDefined();
    batchClose!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await settle();
    return Array.from(document.body.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button"));
  }

  function findMenuButton(label: string) {
    return Array.from(document.body.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent?.trim() === label);
  }

  it.each([
    { groupMode: "connection", rows: "single", placement: "top" },
    { groupMode: "connection", rows: "two-row", placement: "top" },
    { groupMode: "database", rows: "single", placement: "left" },
  ] as const)("closes other groups from the group header in $groupMode $rows layout while sparing pinned tabs and other panes", async ({ groupMode, rows, placement }) => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = groupMode;
    settings.editorSettings.tabGroupRows = rows;
    settings.editorSettings.tabPlacement = placement;

    const pg1 = store.createTab("pg-1", "app", "PG 1", "query");
    const pg2 = store.createTab("pg-1", "app", "PG 2", "query");
    const myPinned = store.createTab("mysql-1", "app", "MY Pinned", "query");
    store.togglePinnedTab(myPinned);
    const my1 = store.createTab("mysql-1", "audit", "MY 1", "query");
    const unbound = store.createTab("", "", "Scratch", "query");
    const otherPane = store.createTab("oracle-1", "app", "Other Pane", "query");
    const mainGroupId = store.groups[0]!.id;
    store.splitTabRight(otherPane);
    store.focusGroup(mainGroupId);
    store.activateTab(my1);

    const localTabs = store.groups[0]!.tabIds.map((id) => store.tabs.find((tab) => tab.id === id)!);
    const { app, host } = mountBar(mainGroupId, localTabs, my1, pinia);

    try {
      await settle();
      const targetTitle = groupMode === "database" ? "app · pg-1" : "pg-1";
      const header = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header")).find((item) => item.title === targetTitle)!;
      expect(header).toBeDefined();

      await openContextMenuOn(header);
      const closeOthers = findMenuButton("Close other groups");
      expect(closeOthers).toBeDefined();
      expect(closeOthers!.disabled).toBe(false);
      closeOthers!.click();
      await settle();

      expect(store.tabs.map((tab) => tab.id)).toEqual(expect.arrayContaining([pg1, pg2, myPinned, otherPane]));
      expect(store.tabs.map((tab) => tab.id)).not.toContain(my1);
      expect(store.tabs.map((tab) => tab.id)).not.toContain(unbound);
      // The active tab (my1) closed, so focus lands on the kept group rather than jumping to the pinned tab or other pane.
      expect(store.activeTabId).toBe(pg1);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("closes other groups at both connection and database levels in sidebar tree mode and preserves search-hidden members", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "sidebar";
    settings.editorSettings.tabPlacement = "left";

    const appUsers = store.createTab("mysql-1", "app", "Users", "query");
    const appOrders = store.createTab("mysql-1", "app", "Orders", "query");
    const auditLog = store.createTab("mysql-1", "audit", "Audit", "query");
    const pgTab = store.createTab("pg-1", "app", "PG Query", "query");
    const standalone = store.createTab("", "", "Scratch", "query");
    const pinnedPg = store.createTab("pg-1", "app", "PG Pinned", "query");
    store.togglePinnedTab(pinnedPg);
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs, pgTab, pinia, {
      get tabs() {
        return store.tabs;
      },
      get activeTabId() {
        return store.activeTabId;
      },
    });

    try {
      await settle();
      // Filter the vertical strip so Orders is hidden while closing other groups from mysql-1's connection header.
      const searchInput = host.querySelector<HTMLInputElement>('input[type="search"]')!;
      searchInput.value = "Users";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();

      const connHeader = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-tree-level="connection"]')).find((item) => item.title === "mysql-1")!;
      await openContextMenuOn(connHeader);
      const closeOtherConn = findMenuButton("Close other groups");
      expect(closeOtherConn).toBeDefined();
      expect(closeOtherConn!.disabled).toBe(false);
      closeOtherConn!.click();
      await settle();

      // Orders and Audit belong to mysql-1 and survive even though the search box hid them; pgTab and standalone close; pinnedPg survives.
      expect(store.tabs.map((tab) => tab.id)).toEqual(expect.arrayContaining([appUsers, appOrders, auditLog, pinnedPg]));
      expect(store.tabs.map((tab) => tab.id)).not.toContain(pgTab);
      expect(store.tabs.map((tab) => tab.id)).not.toContain(standalone);

      // Clear search and right-click the "app" database header: audit closes while appUsers & appOrders survive.
      searchInput.value = "";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();

      const dbHeader = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-tree-level="database"]')).find((item) => item.title === "app" && !item.querySelector(".tab-group-pin"))!;
      expect(dbHeader).toBeDefined();
      await openContextMenuOn(dbHeader);
      const closeOtherDb = findMenuButton("Close other groups");
      expect(closeOtherDb).toBeDefined();
      expect(closeOtherDb!.disabled).toBe(false);
      closeOtherDb!.click();
      await settle();

      expect(store.tabs.map((tab) => tab.id)).toEqual(expect.arrayContaining([appUsers, appOrders, pinnedPg]));
      expect(store.tabs.map((tab) => tab.id)).not.toContain(auditLog);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("disables Close other groups when no other closeable groups exist and keeps pinned section symmetry in single-row mode", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabGroupRows = "single";
    settings.editorSettings.tabPlacement = "top";

    const pgReg = store.createTab("pg-1", "app", "PG Regular", "query");
    const pgPinned = store.createTab("pg-1", "app", "PG Pinned", "query");
    const myPinned = store.createTab("mysql-1", "app", "MY Pinned", "query");
    store.togglePinnedTab(pgPinned);
    store.togglePinnedTab(myPinned);

    const { app, host } = mountBar(store.groups[0]!.id, store.tabs, pgReg, pinia, {
      get tabs() {
        return store.tabs;
      },
      get activeTabId() {
        return store.activeTabId;
      },
    });

    try {
      await settle();
      const regularHeader = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header")).find((item) => item.title === "pg-1" && !item.querySelector(".tab-group-pin"))!;
      await openContextMenuOn(regularHeader);
      const disabledBtn = findMenuButton("Close other groups");
      expect(disabledBtn).toBeDefined();
      expect(disabledBtn!.disabled).toBe(true);

      // Pinned section has two pinned groups: closing other groups from pinned pg-1 closes pinned mysql-1 only.
      const pinnedHeader = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header")).find((item) => item.title === "pg-1" && !!item.querySelector(".tab-group-pin"))!;
      await openContextMenuOn(pinnedHeader);
      const pinnedCloseOthers = findMenuButton("Close other groups");
      expect(pinnedCloseOthers).toBeDefined();
      expect(pinnedCloseOthers!.disabled).toBe(false);
      pinnedCloseOthers!.click();
      await settle();

      expect(store.tabs.map((tab) => tab.id)).toEqual(expect.arrayContaining([pgReg, pgPinned]));
      expect(store.tabs.map((tab) => tab.id)).not.toContain(myPinned);

      // In two-row mode with only one group left (pg-1), Close other groups is disabled on the rail.
      settings.editorSettings.tabGroupRows = "two-row";
      await settle();
      const railHeader = host.querySelector<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header")!;
      await openContextMenuOn(railHeader);
      expect(findMenuButton("Close other groups")?.disabled).toBe(true);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("prompts for confirmation when closing other groups includes a dirty unsaved tab", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.confirmUnsavedSqlClose = true;

    const pg1 = store.createTab("pg-1", "app", "PG 1", "query");
    const myDirty = store.createTab("mysql-1", "app", "MY Dirty", "query");
    store.tabs.find((tab) => tab.id === myDirty)!.sql = "SELECT 1;";
    const { app, host } = mountBar(store.groups[0]!.id, store.tabs, myDirty, pinia, {
      get tabs() {
        return store.tabs;
      },
      get activeTabId() {
        return store.activeTabId;
      },
    });

    try {
      await settle();
      const pgHeader = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-header")).find((item) => item.title === "pg-1")!;
      await openContextMenuOn(pgHeader);
      findMenuButton("Close other groups")!.click();
      await settle();

      expect(store.showCloseConfirm).toBe(true);
      expect(store.closeConfirmDirtyTabIds).toEqual([myDirty]);
      expect(store.tabs.map((tab) => tab.id)).toEqual(expect.arrayContaining([pg1, myDirty]));

      store.cancelClosePendingTab();
      await settle();
      expect(store.tabs.map((tab) => tab.id)).toEqual(expect.arrayContaining([pg1, myDirty]));

      await openContextMenuOn(pgHeader);
      findMenuButton("Close other groups")!.click();
      await settle();
      store.forceCloseAllPendingTabs();
      await settle();
      expect(store.tabs.map((tab) => tab.id)).toEqual([pg1]);
      expect(store.activeTabId).toBe(pg1);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("closes only other tabs in the current group from a tab menu while preserving target, pinned tabs, other groups, and other panes", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabPlacement = "top";

    const pg1 = store.createTab("pg-1", "app", "PG 1", "query");
    const pg2 = store.createTab("pg-1", "app", "PG 2", "query");
    const pg3 = store.createTab("pg-1", "app", "PG 3", "query");
    const pgPinned = store.createTab("pg-1", "app", "PG Pinned", "query");
    store.togglePinnedTab(pgPinned);
    const my1 = store.createTab("mysql-1", "app", "MY 1", "query");
    const otherPanePg = store.createTab("pg-1", "app", "Other Pane PG", "query");
    const mainGroupId = store.groups[0]!.id;
    store.splitTabRight(otherPanePg);
    store.focusGroup(mainGroupId);
    store.activateTab(pg2);

    const localTabs = store.groups[0]!.tabIds.map((id) => store.tabs.find((tab) => tab.id === id)!);
    const { app, host } = mountBar(mainGroupId, localTabs, pg2, pinia);

    try {
      await settle();
      const pg1Pill = host.querySelector<HTMLElement>(`[data-tab-id="${pg1}"]`)!;
      await openBatchCloseSubmenu(pg1Pill);
      const closeInGroup = findMenuButton("Close other tabs in group");
      expect(closeInGroup).toBeDefined();
      expect(closeInGroup!.disabled).toBe(false);
      closeInGroup!.click();
      await settle();

      expect(store.tabs.map((tab) => tab.id)).toEqual(expect.arrayContaining([pg1, pgPinned, my1, otherPanePg]));
      expect(store.tabs.map((tab) => tab.id)).not.toContain(pg2);
      expect(store.tabs.map((tab) => tab.id)).not.toContain(pg3);
      expect(store.activeTabId).toBe(pg1);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("scopes Close other tabs in group to the immediate database branch in sidebar mode and respects dirty confirmation", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "sidebar";
    settings.editorSettings.tabPlacement = "left";
    settings.editorSettings.confirmUnsavedSqlClose = true;

    const app1 = store.createTab("mysql-1", "app", "App 1", "query");
    const app2Dirty = store.createTab("mysql-1", "app", "App 2", "query");
    store.tabs.find((tab) => tab.id === app2Dirty)!.sql = "SELECT 42;";
    const audit1 = store.createTab("mysql-1", "audit", "Audit 1", "query");
    const pg1 = store.createTab("pg-1", "app", "PG 1", "query");
    store.activateTab(pg1);

    const { app, host } = mountBar(store.groups[0]!.id, store.tabs, pg1, pinia, {
      get tabs() {
        return store.tabs;
      },
      get activeTabId() {
        return store.activeTabId;
      },
    });

    try {
      await settle();
      const app1Pill = host.querySelector<HTMLElement>(`[data-tab-id="${app1}"]`)!;
      await openBatchCloseSubmenu(app1Pill);
      const closeInGroup = findMenuButton("Close other tabs in group");
      expect(closeInGroup).toBeDefined();
      expect(closeInGroup!.disabled).toBe(false);
      closeInGroup!.click();
      await settle();

      expect(store.showCloseConfirm).toBe(true);
      expect(store.closeConfirmDirtyTabIds).toEqual([app2Dirty]);

      store.forceCloseAllPendingTabs();
      await settle();

      expect(store.tabs.map((tab) => tab.id)).toEqual(expect.arrayContaining([app1, audit1, pg1]));
      expect(store.tabs.map((tab) => tab.id)).not.toContain(app2Dirty);
      // Active tab in another group was not closed and remains active.
      expect(store.activeTabId).toBe(pg1);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("disables Close other tabs in group for single-tab groups and hides it for ungrouped tabs", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabPlacement = "left";

    const pgSolo = store.createTab("pg-1", "app", "PG Solo", "query");
    const pgPinned = store.createTab("pg-1", "app", "PG Pinned", "query");
    store.togglePinnedTab(pgPinned);
    store.createTab("mysql-1", "app", "MY 1", "query");
    store.createTab("mysql-1", "app", "MY 2", "query");
    const standalone = store.createTab("", "", "Scratch", "query");

    const { app, host } = mountBar(store.groups[0]!.id, store.tabs, pgSolo, pinia, {
      get tabs() {
        return store.tabs;
      },
      get activeTabId() {
        return store.activeTabId;
      },
    });

    try {
      await settle();
      // Single regular tab in pg-1 (pinned tab is in a separate section): disabled.
      const pgSoloPill = host.querySelector<HTMLElement>(`[data-tab-id="${pgSolo}"]`)!;
      await openBatchCloseSubmenu(pgSoloPill);
      const disabledBtn = findMenuButton("Close other tabs in group");
      expect(disabledBtn).toBeDefined();
      expect(disabledBtn!.disabled).toBe(true);

      // Sidebar mode standalone connectionless tab renders outside any group: hidden.
      settings.editorSettings.tabGroupMode = "sidebar";
      await settle();
      const standalonePill = host.querySelector<HTMLElement>(`[data-tab-id="${standalone}"]`)!;
      await openBatchCloseSubmenu(standalonePill);
      expect(findMenuButton("Close other tabs in group")).toBeUndefined();
      expect(findMenuButton("Close group")).toBeUndefined();

      // Grouping disabled ("none"): hidden.
      settings.editorSettings.tabGroupMode = "none";
      await settle();
      await openBatchCloseSubmenu(host.querySelector<HTMLElement>(`[data-tab-id="${pgSolo}"]`)!);
      expect(findMenuButton("Close other tabs in group")).toBeUndefined();
    } finally {
      app.unmount();
      host.remove();
    }
  });
});
