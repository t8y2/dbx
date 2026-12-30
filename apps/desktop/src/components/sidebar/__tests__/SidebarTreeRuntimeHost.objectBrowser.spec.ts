// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

it.each([
  { type: "database", schema: undefined, filter: undefined },
  { type: "schema", schema: "public", filter: undefined },
  { type: "group-tables", schema: "public", filter: "tables" },
] as const)("opens objects from a $type row without requesting search focus", async ({ type, schema, filter }) => {
  const node: TreeNode = { id: type, type, label: type, connectionId: "postgres", database: "shop", schema };
  const pinia = createPinia();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node, depth: 0 }) })
    .use(pinia)
    .use(i18n);
  const connectionStore = useConnectionStore(pinia);
  connectionStore.connections = [{ id: "postgres", name: "Postgres", db_type: "postgres", host: "localhost", port: 5432, username: "test", password: "" }];
  vi.spyOn(connectionStore, "ensureConnected").mockResolvedValue(undefined);
  Object.assign(useSettingsStore(pinia).editorSettings, {
    sidebarActivation: "double",
    sidebarBrowseObjectsOnDatabaseActivation: true,
    sidebarAutoExpandOnDatabaseActivation: false,
    openQueryOnConnectionOpen: false,
  });
  const queryStore = useQueryStore(pinia);
  const requestSearchFocus = vi.fn();
  window.addEventListener("dbx:focus-object-browser-search", requestSearchFocus);
  app.mount(document.createElement("div"));
  onTestFinished(() => {
    app.unmount();
    window.removeEventListener("dbx:focus-object-browser-search", requestSearchFocus);
  });

  host.value!.handleRowDoubleClick(node, new MouseEvent("dblclick"));

  await vi.waitFor(() => {
    const activeTab = queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId);
    expect(activeTab).toMatchObject({ mode: "objects", database: "shop", schema, objectBrowser: { initialObjectFilter: filter } });
  });
  await nextTick();
  expect(requestSearchFocus).not.toHaveBeenCalled();
});
