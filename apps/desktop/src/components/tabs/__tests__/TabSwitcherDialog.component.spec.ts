// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryTab } from "@/types/database";

const mockState = vi.hoisted(() => ({
  tabs: [] as QueryTab[],
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string) =>
      ({
        "tabs.switcherTitle": "Switch Tab",
        "tabs.switcherHint": "keep pressing to move, release to switch",
        "quickOpen.close": "Close",
      })[key] ?? key,
  }),
}));

vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => mockState,
}));

vi.mock("@/lib/tabs/tabPresentation", () => ({
  connectionColor: () => "",
  connectionDisplayName: (connectionId: string) => connectionId,
  tabDisplayTitle: (tab: { title: string }) => tab.title,
  tabDisplayTitles: (tabs: Array<{ id: string; title: string }>) => new Map(tabs.map((tab) => [tab.id, tab.title])),
  tabModeLabel: (tab: { mode?: string }) => tab.mode ?? "query",
}));

vi.mock("@/components/layout/TabModeIcon.vue", () => ({
  default: defineComponent({
    setup: () => () => h("span", { "data-test": "tab-mode-icon" }),
  }),
}));

import TabSwitcherDialog from "@/components/tabs/TabSwitcherDialog.vue";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

function queryTab(id: string, title: string, connectionId = "local-pg", database = "app"): QueryTab {
  return {
    id,
    title,
    connectionId,
    database,
    sql: "",
    mode: "query",
    isExecuting: false,
  } as QueryTab;
}

function mountDialog(props: { open: boolean; tabs: QueryTab[]; selectedIndex: number; shortcutHint: string; reverseShortcutHint?: string }) {
  const onSelect = vi.fn();
  const onUpdateOpen = vi.fn();
  const onUpdateSelectedIndex = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(
    defineComponent({
      setup() {
        return () =>
          h(TabSwitcherDialog, {
            ...props,
            onSelect,
            "onUpdate:open": onUpdateOpen,
            "onUpdate:selectedIndex": onUpdateSelectedIndex,
          });
      },
    }),
  );
  app.mount(host);
  mountedApps.push({ app, host });
  return { onSelect, onUpdateOpen, onUpdateSelectedIndex };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockState.tabs = [queryTab("t1", "orders.sql"), queryTab("t2", "users.sql"), queryTab("t3", "audit.sql")];
});

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  document.body.innerHTML = "";
});

describe("TabSwitcherDialog", () => {
  it("renders both forward and reverse shortcut hints and highlights the wrapped backward selection", async () => {
    const { onSelect } = mountDialog({
      open: true,
      tabs: mockState.tabs,
      selectedIndex: 2,
      shortcutHint: "Ctrl + Tab",
      reverseShortcutHint: "Ctrl + Shift + Tab",
    });
    await nextTick();

    const forwardKbd = document.body.querySelector("[data-tab-switcher-shortcut-hint]");
    const reverseKbd = document.body.querySelector("[data-tab-switcher-reverse-shortcut-hint]");
    expect(forwardKbd?.textContent?.trim()).toBe("Ctrl + Tab");
    expect(reverseKbd?.textContent?.trim()).toBe("Ctrl + Shift + Tab");

    const rows = Array.from(document.body.querySelectorAll<HTMLElement>("[data-tab-switcher-row]"));
    expect(rows.map((row) => row.getAttribute("aria-selected"))).toEqual(["false", "false", "true"]);

    rows[2]!.click();
    expect(onSelect).toHaveBeenCalledWith("t3");
  });

  it("omits the reverse shortcut pill when reverseShortcutHint is empty", async () => {
    mountDialog({
      open: true,
      tabs: mockState.tabs,
      selectedIndex: 1,
      shortcutHint: "Ctrl + Shift + Tab",
      reverseShortcutHint: "",
    });
    await nextTick();

    expect(document.body.querySelector("[data-tab-switcher-shortcut-hint]")?.textContent?.trim()).toBe("Ctrl + Shift + Tab");
    expect(document.body.querySelector("[data-tab-switcher-reverse-shortcut-hint]")).toBeNull();
  });
});
