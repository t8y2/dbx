// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import type { TreeNode, TreeNodeType } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

const t = i18n.global.t;

async function menuFor(type: TreeNodeType, driverProfile?: string, meta?: TreeNode["meta"]) {
  const pinia = createPinia();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const onCreateLinkedServer = vi.fn();
  const onOpenLinkedServerProperties = vi.fn();
  const onTestLinkedServer = vi.fn();
  const onDropLinkedServer = vi.fn();
  const onToggleServerTrigger = vi.fn();
  const onDropServerTrigger = vi.fn();
  const connection: TreeNode = { id: "c", type: "connection", connectionId: "c", label: "SQL" };
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node: connection, depth: 0, onCreateLinkedServer, onOpenLinkedServerProperties, onTestLinkedServer, onDropLinkedServer, onToggleServerTrigger, onDropServerTrigger }) })
    .use(pinia)
    .use(i18n);
  useConnectionStore(pinia).connections = [{ id: "c", name: "SQL", db_type: "sqlserver", driver_profile: driverProfile, host: "localhost", port: 1433, username: "", password: "" }];
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();
  const node: TreeNode = { id: "n", type, connectionId: "c", database: "master", label: "tree.linkedServers", linkedServer: type === "linked-server" ? "SRV" : undefined, meta };
  const menu = (await host.value!.buildContextMenu(node)).filter((item) => !item.separator);
  return { menu, labels: menu.map((item) => item.label), onCreateLinkedServer, onOpenLinkedServerProperties, onTestLinkedServer, onDropLinkedServer, onToggleServerTrigger, onDropServerTrigger };
}

it("creates a linked server from its folder", async () => {
  const { menu, labels, onCreateLinkedServer } = await menuFor("linked-server-root");
  expect(labels).toEqual([t("tree.linkedServer.new"), t("contextMenu.refreshChildren")]);
  menu[0].action!();
  expect(onCreateLinkedServer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ connectionId: "c" }));
});

it("creates a linked server from the New submenu of Server Objects", async () => {
  const { menu, labels, onCreateLinkedServer } = await menuFor("sqlserver-server-objects");
  expect(labels).toEqual([t("tree.linkedServer.newMenu"), t("contextMenu.refreshChildren")]);
  expect(menu[0].children!.map((item) => item.label)).toEqual([t("tree.linkedServer.newMenuItem")]);
  menu[0].children![0].action!();
  expect(onCreateLinkedServer).toHaveBeenCalledOnce();
});

it.each([
  ["server triggers", "sqlserver-server-triggers", undefined],
  ["the legacy driver", "linked-server-root", "sqlserver-legacy"],
] as const)("offers only refresh for %s", async (_name, type, driverProfile) => {
  const { labels } = await menuFor(type, driverProfile);
  expect(labels).toEqual([t("contextMenu.refreshChildren")]);
});

it("tests, opens and deletes a linked server", async () => {
  const { menu, onTestLinkedServer, onOpenLinkedServerProperties, onDropLinkedServer } = await menuFor("linked-server");
  const items = menu.slice(-3);
  expect(items.map((item) => item.label)).toEqual([t("tree.linkedServer.test"), t("tree.linkedServer.properties"), t("common.delete")]);
  for (const item of items) item.action!();
  for (const handler of [onTestLinkedServer, onOpenLinkedServerProperties, onDropLinkedServer]) expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ connectionId: "c", linkedServer: "SRV" }));
});

it("offers none of them with the legacy driver", async () => {
  const { labels } = await menuFor("linked-server", "sqlserver-legacy");
  for (const key of ["tree.linkedServer.test", "tree.linkedServer.properties", "common.delete"]) expect(labels).not.toContain(t(key));
});

it.each([
  [true, "tree.serverTrigger.disable"],
  [false, "tree.serverTrigger.enable"],
])("offers the opposite state of a server trigger that is enabled: %s", async (enabled, key) => {
  const { menu, labels, onToggleServerTrigger, onDropServerTrigger } = await menuFor("sqlserver-server-trigger", undefined, { name: "t", enabled, events: [], is_clr: false });
  expect(labels).toEqual([t("tree.serverTrigger.viewDefinition"), t(key), t("contextMenu.copyName"), t("common.delete")]);
  menu[1].action!();
  menu[3].action!();
  expect(onToggleServerTrigger).toHaveBeenCalledOnce();
  expect(onDropServerTrigger).toHaveBeenCalledOnce();
});
