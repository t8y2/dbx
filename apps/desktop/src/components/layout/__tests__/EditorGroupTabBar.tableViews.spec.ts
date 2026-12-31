// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { tableViewSlotIndex, tableViewStrip } from "@/lib/tabs/tableViewStrip";
import type { QueryTab } from "@/types/database";
import EditorGroupTabBar from "../EditorGroupTabBar.vue";

vi.mock("vue-i18n", async () => {
  const actual = await vi.importActual<typeof import("vue-i18n")>("vue-i18n");
  return { ...actual, useI18n: () => ({ t: (key: string) => key }) };
});

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  setActivePinia(undefined);
});

it("switches both directions in one visible slot without replacing either draft or closing its peer", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useQueryStore();
  const settings = useSettingsStore();
  const data = store.createTab("conn", "db", "people", "data", "dbo");
  const dataTab = store.tabs.find((tab) => tab.id === data)!;
  dataTab.tableMeta = { tableName: "people", columns: [], primaryKeys: [] };
  dataTab.pendingDataChangeCount = 2;
  const other = store.createTab("conn", "db", "untitled");
  const structure = store.openTableStructure("conn", "db", "dbo", "people");
  const structureTab = store.tabs.find((tab) => tab.id === structure)!;
  structureTab.structureDraft = { dirty: true } as QueryTab["structureDraft"];
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(EditorGroupTabBar, { groupId: store.groups[0]!.id, tabs: store.tabs, activeTabId: store.activeTabId, onActivateTab: (id: string) => store.switchTab(id) })) });
  app.use(pinia);
  app.mount(host);
  unmount = () => {
    app.unmount();
    host.remove();
  };
  await nextTick();
  const visible = () => [...host.querySelectorAll<HTMLElement>("[data-tab-id]")].map((el) => el.dataset.tabId);
  const button = () => host.querySelector<HTMLButtonElement>("[data-table-view-peer]")!;
  expect(visible()).toEqual([structure, other]);
  expect(button().dataset.tableViewPeer).toBe(data);
  expect(button().textContent).toContain("*");
  button().click();
  await nextTick();
  expect(visible()).toEqual([data, other]);
  expect(button().dataset.tableViewPeer).toBe(structure);
  expect(button().textContent).toContain("*");
  button().click();
  await nextTick();
  expect(visible()).toEqual([structure, other]);
  expect(dataTab.pendingDataChangeCount).toBe(2);
  expect(structureTab.structureDraft?.dirty).toBe(true);
  settings.editorSettings.dataTabReuseMode = "always-new";
  await nextTick();
  expect(visible()).toEqual([data, other, structure]);
});

it("does not guess between different scopes, duplicate data tabs or specially named tabs", () => {
  const data = { id: "data", mode: "data", database: "db", connectionId: "conn", schema: "dbo", catalog: "a", tableMeta: { tableName: "People", tableType: "BASE TABLE", columns: [], primaryKeys: [] } } as QueryTab;
  const structure = { id: "structure", mode: "structure", database: "db", connectionId: "conn", schema: "dbo", catalog: "a", structureTableName: "People" } as QueryTab;
  const render = (...tabs: QueryTab[]) => tableViewStrip([data, ...tabs], null, [structure.id]);
  expect(render(structure).tabs).toEqual([structure]);
  expect(render(structure, { ...data, id: "copy" }).pairs.size).toBe(0);
  for (const changes of [{ schema: "other" }, { database: "else" }, { catalog: "b" }, { connectionId: "other" }, { structureTableName: "people" }, { structureTableType: "view" as const }, { structureExactIdentity: true }, { pinned: true }, { customTitle: true }]) {
    expect(render({ ...structure, ...changes }).pairs.size).toBe(0);
  }
});

it.each(["FOREIGN TABLE", "LOCAL TEMPORARY", "TEMP TABLE", "PARTITIONED TABLE"])("resolves overflow actions on either side of the shared %s slot", (kind) => {
  const data = { id: "data", mode: "data", connectionId: "c", database: "db", tableMeta: { tableName: "people", tableType: kind } } as QueryTab;
  const structure = { id: "structure", mode: "structure", connectionId: "c", database: "db", structureTableName: "people" } as QueryTab;
  for (const active of [data, structure]) {
    const { tabs, pairs } = tableViewStrip([{ id: "left" } as QueryTab, data, { id: "right" } as QueryTab, structure], active.id, []);
    expect(tabs.map(({ id }) => id)).toEqual(["left", active.id, "right"]);
    for (const tab of [data, structure]) expect(tableViewSlotIndex(tabs, pairs, tab.id)).toBe(1);
  }
  expect(tableViewSlotIndex([data], new Map(), "missing")).toBe(-1);
});
