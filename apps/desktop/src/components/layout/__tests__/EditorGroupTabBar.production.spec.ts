// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { assignTabWorkspace } from "@/lib/tabs/tabWorkspace";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import EditorGroupTabBar from "../EditorGroupTabBar.vue";

function mountTabs() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connections = useConnectionStore();
  const settings = useSettingsStore();
  const store = useQueryStore();
  const config = { db_type: "mysql" as const, host: "localhost", port: 3306, username: "", password: "" };
  connections.connections = [
    { ...config, id: "mixed", name: "mixed", production_databases: ["orders"] },
    { ...config, id: "live", name: "live", is_production: true },
  ];
  settings.editorSettings.colorizeConnectionTabs = false;
  const marked = store.createTab("mixed", "orders", "first");
  const live = store.createTab("live", "sample", "second");
  const plain = store.createTab("mixed", "sample", "third");
  const collapsed = ref(false);
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(EditorGroupTabBar, { groupId: store.groups[0]!.id, tabs: store.tabs, activeTabId: store.activeTabId, tabBarCollapsed: collapsed.value, onActivateTab: (id: string) => store.switchTab(id) })));
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    setActivePinia(undefined);
  });
  const tab = (id: string) => host.querySelector<HTMLElement>('[data-tab-id="' + id + '"]')!;
  return { connections, settings, store, marked, live, plain, tab, collapsed };
}

it("marks the exact production context on inactive tabs independently of connection colors", async () => {
  const { connections, store, marked, live, plain, tab } = mountTabs();
  expect(store.activeTabId).toBe(plain);
  expect(tab(plain).textContent).not.toContain("PROD");
  expect(tab(marked).textContent).toContain("PROD");
  expect(tab(live).textContent).toContain("PROD");
  store.tabs.find((item) => item.id === plain)!.database = "orders";
  connections.connections[1]!.is_production = false;
  await nextTick();
  expect(tab(plain).textContent).toContain("PROD");
  expect(tab(live).textContent).not.toContain("PROD");
});

it("keeps the production indicator in the compact vertical rail without expanding the title", async () => {
  const { settings, collapsed, marked, plain, tab } = mountTabs();
  settings.editorSettings.tabPlacement = "left";
  collapsed.value = true;
  await nextTick();
  expect(tab(marked).querySelector("[data-production-marker]")?.getAttribute("aria-label")).toBe(i18n.global.t("production.title"));
  expect(tab(marked).textContent).not.toContain("PROD");
  expect(tab(plain).querySelector("[data-production-marker]")).toBeNull();
});

it("switches whole workspaces without losing the selected production marker or the unsaved draft", async () => {
  const { store, settings, marked, live, plain, tab } = mountTabs();
  const first = store.getExecutionTab(marked)!;
  first.sql = "SELECT 'draft'";
  assignTabWorkspace(first, "tasks");
  assignTabWorkspace(store.getExecutionTab(plain)!, "tasks");
  await nextTick();
  expect(tab(marked).textContent).toContain("PROD");
  expect(tab(plain)).toBeTruthy();
  expect(tab(live)).toBeNull();
  const selector = document.querySelector<HTMLSelectElement>("[data-tab-workspace]")!;
  selector.value = "";
  selector.dispatchEvent(new Event("change"));
  await nextTick();
  expect(store.activeTabId).toBe(live);
  expect(tab(live)).toBeTruthy();
  expect(tab(marked)).toBeNull();
  expect(tab(plain)).toBeNull();
  settings.editorSettings.tabPlacement = "left";
  await nextTick();
  selector.value = "tasks";
  selector.dispatchEvent(new Event("change"));
  await nextTick();
  expect(tab(marked).textContent).toContain("PROD");
  expect(tab(live)).toBeNull();
  expect(first.sql).toBe("SELECT 'draft'");
});
