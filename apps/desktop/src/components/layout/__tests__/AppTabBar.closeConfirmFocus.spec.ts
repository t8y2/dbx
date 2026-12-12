// @vitest-environment happy-dom
import { createApp, h, nextTick, type App as VueApp } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import AppTabBar from "../AppTabBar.vue";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryTab } from "@/types/database";

function queryTab(id: string, sql: string, originalSql: string): QueryTab {
  return { id, title: id, sql, originalSql, mode: "query", connectionId: "mysql-local", database: "app", isExecuting: false } as QueryTab;
}

const mounted: Array<{ app: VueApp; host: HTMLDivElement }> = [];

function mountTabBar() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useQueryStore();
  const settings = useSettingsStore();
  settings.editorSettings.confirmUnsavedSqlClose = true;
  settings.editorSettings.tabGroupMode = "connection";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({ render: () => h(AppTabBar) });
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mounted.push({ app, host });
  return { store };
}

async function settle() {
  await nextTick();
  await nextTick();
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

/** User-visible reading order of the confirm's footer actions. */
function renderedActions(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-close-confirm-action]")].map((element) => element.dataset.closeConfirmAction ?? "");
}

function focusedAction(): string | undefined {
  return document.activeElement?.getAttribute("data-close-confirm-action") ?? undefined;
}

async function openBulkCloseConfirm() {
  const mountedBar = mountTabBar();
  const { store } = mountedBar;
  store.tabs = [queryTab("Query alpha", "SELECT 1", "SELECT 0"), queryTab("Query beta", "SELECT 2", "SELECT 0")];
  store.groups = [{ id: "main", tabIds: store.tabs.map((tab) => tab.id), activeTabId: "Query alpha" }];
  store.activeTabId = "Query alpha";
  store.focusedGroupId = "main";
  store.closeTabsByIds(["Query alpha", "Query beta"]);
  await settle();
  return mountedBar;
}

async function openSingleCloseConfirm() {
  const mountedBar = mountTabBar();
  const { store } = mountedBar;
  store.tabs = [queryTab("Query alpha", "SELECT 1", "SELECT 0")];
  store.groups = [{ id: "main", tabIds: ["Query alpha"], activeTabId: "Query alpha" }];
  store.activeTabId = "Query alpha";
  store.focusedGroupId = "main";
  store.closeTab("Query alpha");
  await settle();
  return mountedBar;
}

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
});

// Enter activates whatever holds focus, so the regression is "which action owns
// focus when the confirm opens" rather than any key handling of our own.
describe("AppTabBar unsaved-changes confirm default action", () => {
  it("focuses the batch save for a batch close, with current-tab actions first", async () => {
    const { store } = await openBulkCloseConfirm();

    expect(store.showCloseConfirm).toBe(true);
    // Reading order: escape, current-tab pair, batch pair (batch save last).
    expect(renderedActions()).toEqual(["cancel", "discard", "save", "discard-all", "save-all"]);
    expect(focusedAction()).toBe("save-all");
  });

  it("focuses Save for a single dirty tab", async () => {
    const { store } = await openSingleCloseConfirm();

    expect(store.showCloseConfirm).toBe(true);
    expect(renderedActions()).toEqual(["cancel", "discard", "save"]);
    expect(focusedAction()).toBe("save");
  });

  it("never leaves focus on the dismiss action, which is what Enter used to do", async () => {
    await openBulkCloseConfirm();

    expect(focusedAction()).not.toBe("cancel");
  });
});
