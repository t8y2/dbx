// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

it.each(["hbase", "mysql"] as const)("keeps exactly one date grouping action and toggle for %s table groups", async (db_type) => {
  const pinia = createPinia();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const node: TreeNode = { id: "connection", type: "connection", connectionId: "connection", label: "Test" };
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node, depth: 0 }) })
    .use(pinia)
    .use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "connection", name: "Test", db_type, host: "localhost", port: 1234, username: "test", password: "" }];
  useSettingsStore(pinia).editorSettings.sidebarMenuLayout = "full";
  vi.spyOn(store, "tableVGroupLayoutFor").mockReturnValue({ groups: [{ id: "manual", name: "manual", collapsed: false }], order: [] });
  const group = vi.spyOn(store, "groupLoadedDateTables").mockImplementation(() => {});
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();
  const container: TreeNode = { id: "group", type: "group-tables", connectionId: "connection", database: "lab", label: "tables", children: ["events_20240301", "events_20240302"].map((label) => ({ label, id: label, type: "table" as const })) };
  const menu = host.value!.buildContextMenu(container);
  const action = menu.filter((item) => item.label === i18n.global.t("tableVGroup.groupByDate"));
  expect(action).toHaveLength(1);
  expect(menu.filter((item) => item.label === i18n.global.t("tableVGroup.disableGroups"))).toHaveLength(1);
  await action[0]!.action!();
  expect(group).toHaveBeenCalledOnce();
  expect(group).toHaveBeenCalledWith(container);
});
