// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { createApp, h, nextTick, reactive } from "vue";
import EditorGroupTabBar from "../EditorGroupTabBar.vue";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: { name: "TooltipStub", template: `<div><slot /></div>` },
  TooltipTrigger: { name: "TooltipTriggerStub", template: `<div><slot /></div>` },
  TooltipContent: { name: "TooltipContentStub", template: `<div><slot /></div>` },
}));

// The real Popover only mounts its content while open. These specs assert the
// rendered tab list, so the stub renders content unconditionally.
vi.mock("@/components/ui/popover", () => ({
  Popover: { name: "PopoverStub", template: `<div><slot /></div>` },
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

async function settle() {
  await nextTick();
  await nextTick();
}

function mountBar(activePinia: ReturnType<typeof createPinia>, activeTabId: string) {
  const store = useQueryStore();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const activeTab = reactive({ id: activeTabId });
  const app = createApp({
    render: () => h(EditorGroupTabBar, { groupId: store.groups[0]!.id, tabs: store.tabs.slice(), activeTabId: activeTab.id, "onActivate-tab": (tabId: string) => (activeTab.id = tabId) }),
  });
  app.use(activePinia);
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      messages: {
        en: {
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
  return { app, host };
}

function listedTabIds(host: HTMLElement): string[] {
  return Array.from(host.querySelectorAll<HTMLElement>("[data-overflow-tab-id]")).map((row) => row.dataset.overflowTabId!);
}

describe("EditorGroupTabBar tab list scope", () => {
  let pinia: ReturnType<typeof createPinia>;

  beforeEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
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
    document.head.innerHTML = `<style>${sharedStyles}</style>`;
  });

  it("lists only the selected two-row group of tabs and follows the rail selection", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabGroupRows = "two-row";
    settings.editorSettings.tabPlacement = "top";
    const mysqlTabIds = [store.createTab("mysql-1", "app", "MySQL 1", "query"), store.createTab("mysql-1", "app", "MySQL 2", "query")];
    const mongoTabIds = [store.createTab("mongo-1", "app", "Mongo 1", "query"), store.createTab("mongo-1", "app", "Mongo 2", "query")];
    const { app, host } = mountBar(pinia, mysqlTabIds[0]!);

    try {
      await settle();
      // The detail strip renders the active tab's group only, so the list must
      // not offer the pane's other groups' tabs (#15821).
      expect(listedTabIds(host)).toEqual(mysqlTabIds);

      const mongoHeader = Array.from(host.querySelectorAll<HTMLButtonElement>(".tab-group-rail-scroll .tab-group-header")).find((header) => header.title === "mongo-1");
      expect(mongoHeader).not.toBeUndefined();
      mongoHeader!.click();
      await settle();
      expect(listedTabIds(host)).toEqual(mongoTabIds);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("searches within the selected group instead of the whole pane", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "connection";
    settings.editorSettings.tabGroupRows = "two-row";
    settings.editorSettings.tabPlacement = "top";
    const mysqlTabIds = [store.createTab("mysql-1", "app", "MySQL 1", "query"), store.createTab("mysql-1", "app", "MySQL 2", "query")];
    store.createTab("mongo-1", "app", "Mongo 1", "query");
    const { app, host } = mountBar(pinia, mysqlTabIds[0]!);

    try {
      await settle();
      const search = host.querySelector<HTMLInputElement>("[data-group-tab-search-input]")!;
      expect(search).not.toBeNull();

      // A term matching a tab in another group must not leak that tab in.
      search.value = "Mongo";
      search.dispatchEvent(new Event("input"));
      await settle();
      expect(listedTabIds(host)).toEqual([]);
      expect(host.textContent).toContain("No matching tabs");

      search.value = "MySQL 2";
      search.dispatchEvent(new Event("input"));
      await settle();
      expect(listedTabIds(host)).toEqual([mysqlTabIds[1]]);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("keeps the whole pane list when tab grouping is off", async () => {
    const store = useQueryStore();
    const settings = useSettingsStore();
    settings.editorSettings.tabGroupMode = "none";
    settings.editorSettings.tabGroupRows = "two-row";
    settings.editorSettings.tabPlacement = "top";
    const mysqlTabIds = [store.createTab("mysql-1", "app", "MySQL 1", "query"), store.createTab("mysql-1", "app", "MySQL 2", "query")];
    const mongoTabId = store.createTab("mongo-1", "app", "Mongo 1", "query");
    const { app, host } = mountBar(pinia, mysqlTabIds[0]!);

    try {
      await settle();
      // Two-row layout requires grouping, so this falls back to the single-row
      // strip; the tab list renders once the strip reports overflow.
      const scrollEl = host.querySelector<HTMLElement>(".app-tab-scroll");
      expect(scrollEl).not.toBeNull();
      Object.defineProperty(scrollEl, "clientWidth", { configurable: true, get: () => 100 });
      Object.defineProperty(scrollEl, "scrollWidth", { configurable: true, get: () => 500 });
      scrollEl!.dispatchEvent(new Event("scroll"));
      await settle();
      expect(listedTabIds(host)).toEqual([...mysqlTabIds, mongoTabId]);
    } finally {
      app.unmount();
      host.remove();
    }
  });
});
