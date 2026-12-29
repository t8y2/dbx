// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { shouldActivateTreeNodeOnSingleClick } from "@/lib/sidebar/treeNodeClick";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { TreeNode } from "@/types/database";
import { sidebarTreeContextKey } from "@/lib/sidebar/sidebarTreeContext";
import { createSidebarTreeRuntime, sidebarTreeRuntimeKey } from "@/lib/sidebar/sidebarTreeRuntime";
import TreeItem from "../TreeItem.vue";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

it.each(["single", "double"] as const)("toggles a virtual IoTDB folder once per %s activation without loading metadata", async (activation) => {
  const pinia = createPinia();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const folder: TreeNode = { id: "folder", type: "iotdb-path", connectionId: "c", label: "floor" };
  const onNodeToggled = vi.fn();
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node: folder, depth: 1, onNodeToggled }) })
    .use(pinia)
    .use(i18n);
  useSettingsStore(pinia).editorSettings.sidebarActivation = activation;
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "c", name: "IoTDB", db_type: "iotdb", host: "localhost", port: 6667, username: "test", password: "" }];
  const load = vi.spyOn(store, "loadTreeNodeChildren");
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();

  if (shouldActivateTreeNodeOnSingleClick(folder.type, activation)) {
    host.value!.handleRowClick(folder, 1);
    host.value!.handleRowClick(folder, 2);
  }
  host.value!.handleRowDoubleClick(folder, new MouseEvent("dblclick", { detail: 2 }));
  expect(onNodeToggled).toHaveBeenCalledExactlyOnceWith(folder, true);
  const expanded = { ...folder, isExpanded: true };
  host.value!.toggleNode(expanded);
  expect(onNodeToggled).toHaveBeenLastCalledWith(expanded, false);
  expect(host.value!.buildContextMenu(folder)).toEqual([]);
  expect(load).not.toHaveBeenCalled();
});

it("keeps folder icons and highlights just the visible device name", async () => {
  const pinia = createPinia();
  const folder: TreeNode = { id: "folder", type: "iotdb-path", connectionId: "c", label: "floor", isExpanded: true };
  const device: TreeNode = { id: "device", type: "table", connectionId: "c", label: "floor.sensor", tableName: "floor.sensor" };
  const app = createApp({ render: () => [h(TreeItem, { node: folder, depth: 1 }), h(TreeItem, { node: device, depth: 2, deviceLabel: "sensor" })] })
    .use(pinia)
    .use(i18n)
    .provide(sidebarTreeRuntimeKey, createSidebarTreeRuntime())
    .provide(sidebarTreeContextKey, {
      getVisibleNodes: () => [folder, device],
      getVisibleNodeIndex: () => -1,
      getSearchHighlight: (node) => (node.id === device.id ? { matchLabel: (text) => [[0, text.length]], matchComment: null, matchSecondary: null } : null),
    });
  useSettingsStore(pinia).editorSettings.sidebarHiddenTablePrefixes = ["sen"];
  const root = document.createElement("div");
  app.mount(root);
  onTestFinished(() => app.unmount());
  await nextTick();
  expect(root.querySelector(".lucide-folder-open")).not.toBeNull();
  expect(root.querySelector("mark")?.textContent).toBe("sensor");
});
