import { createPinia, disposePinia, setActivePinia } from "pinia";
import { expect, it, onTestFinished } from "vitest";
import { openQueryTabGroup } from "../../apps/desktop/src/lib/tabs/queryTabGroupFile";
import { useQueryStore } from "../../apps/desktop/src/stores/queryStore";

it("reopens a named group repeatedly as independent disconnected drafts in the chosen pane", () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  onTestFinished(() => {
    disposePinia(pinia);
    setActivePinia(undefined);
  });
  const store = useQueryStore();
  store.createTab("demo", "db", "月报", "query", undefined, "SELECT 0");
  const group = {
    name: "财务",
    tabs: [
      { title: "月报", sql: "SELECT 1" },
      { title: "明细", sql: "SELECT 2" },
    ],
  };
  openQueryTabGroup(store, group);
  openQueryTabGroup(store, group);
  expect(store.tabs.map((tab) => tab.sql)).toEqual(["SELECT 0", "SELECT 1", "SELECT 2", "SELECT 1", "SELECT 2"]);
  expect(new Set(store.tabs.map((tab) => tab.id)).size).toBe(5);
  expect(store.activeTabId).toBe(store.tabs[3].id);
  for (const tab of store.tabs.slice(1)) {
    expect(tab).toMatchObject({ titleSuffix: "财务", connectionId: "", database: "", mode: "query", isExecuting: false });
    expect(tab.savedSqlId).toBeUndefined();
    expect(tab.externalSqlPath).toBeUndefined();
  }
});

it("keeps duplicate titles distinct when reopening old groups with a shared suffix", () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  onTestFinished(() => {
    disposePinia(pinia);
    setActivePinia(undefined);
  });
  const store = useQueryStore();
  const group = {
    name: "财务",
    tabs: [
      { title: "同名", sql: "SELECT 1" },
      { title: "同名", sql: "SELECT 2" },
    ],
  };
  openQueryTabGroup(store, group);
  openQueryTabGroup(store, group);
  expect(new Set(store.tabs.map((tab) => tab.title)).size).toBe(4);
  expect(store.tabs.every((tab) => tab.titleSuffix === group.name)).toBe(true);
  expect(store.tabs.map((tab) => tab.sql)).toEqual(["SELECT 1", "SELECT 2", "SELECT 1", "SELECT 2"]);
});
