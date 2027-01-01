// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { buildTreeNodesFromLayout } from "@/lib/sidebar/sidebarLayout";
import AppSidebar from "../AppSidebar.vue";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
}));

async function sidebar() {
  const pinia = createPinia();
  const app = createApp(AppSidebar, { sidebarWidth: 340 }).use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = ["shared", "a", "nested", "b"].map((id) => ({ id, name: id === "a" || id === "b" ? "orders" : id, db_type: "duckdb" as const, database: ":memory:", host: "", port: 0, username: "", password: "" }));
  store.sidebarLayout = {
    groups: ["East", "Team", "West"].map((name) => ({ id: name, name, collapsed: false })),
    order: [
      {
        type: "group",
        id: "East",
        children: [
          { type: "connection", id: "a" },
          { type: "group", id: "Team", children: [{ type: "connection", id: "nested" }] },
        ],
      },
      { type: "group", id: "West", children: [{ type: "connection", id: "b" }] },
      { type: "connection", id: "shared" },
    ],
  };
  const rebuild = () => {
    store.treeNodes = buildTreeNodesFromLayout(store.sidebarLayout, store.connections, new Set());
  };
  rebuild();
  store.connectedIds.add("a");
  store.connectedIds.add("b");
  const root = document.body.appendChild(document.createElement("div"));
  const vm = app.mount(root) as InstanceType<typeof AppSidebar>;
  onTestFinished(() => {
    app.unmount();
    root.remove();
    vi.restoreAllMocks();
  });
  await nextTick();
  async function choose(name: string) {
    const trigger = root.querySelector<HTMLButtonElement>("[data-sidebar-project] button");
    expect(trigger).toBeTruthy();
    trigger!.click();
    await nextTick();
    const option = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].find((item) => item.textContent?.trim() === name);
    expect(option).toBeTruthy();
    option!.click();
    await nextTick();
  }
  const visible = () => store.connections.filter(({ id }) => root.querySelector(`[data-node-id="${id}"]`)).map(({ id }) => id);
  return { root, store, choose, visible, rebuild, vm };
}

it("shows a root project with its nested group and global connections, without changing the layout", async () => {
  const { store, choose, visible } = await sidebar();
  const before = JSON.stringify(store.sidebarLayout);
  expect(visible()).toEqual(["shared", "a", "nested", "b"]);
  await choose("East");
  expect(visible()).toEqual(["shared", "a", "nested"]);
  store.selectedTreeNodeIds = ["a", "nested"];
  store.selectedTreeNodeId = "nested";
  store.connectionMultiSelectActive = true;
  await choose("West");
  expect(visible()).toEqual(["shared", "b"]);
  expect(store.selectedTreeNodeIds).toEqual([]);
  expect(store.connectionMultiSelectActive).toBe(false);
  expect(JSON.stringify(store.sidebarLayout)).toBe(before);
});

it("limits active-only display and bulk disconnect to the current project", async () => {
  const { store, choose, visible, root, vm } = await sidebar();
  const disconnect = vi.spyOn(store, "disconnect").mockResolvedValue(undefined);
  await choose("East");
  root.querySelector<HTMLButtonElement>("[data-active-connection-filter]")!.click();
  await nextTick();
  expect(visible()).toEqual(["a"]);
  await vm.disconnectAllActiveConnections();
  expect(disconnect.mock.calls).toEqual([["a"]]);
  expect(store.connectedIds.has("b")).toBe(true);
});
