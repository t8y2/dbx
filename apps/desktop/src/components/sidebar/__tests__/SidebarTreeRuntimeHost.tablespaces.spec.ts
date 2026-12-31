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

it.each(["postgres", "oracle"] as const)("activates the existing %s connection before opening its tablespace query", async (db_type) => {
  const pinia = createPinia();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const node: TreeNode = { id: "b", type: "connection", connectionId: "b", label: "B" };
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node, depth: 0 }) })
    .use(pinia)
    .use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = ["a", "b"].map((id) => ({ id, name: id, db_type, host: "localhost", port: 1234, username: "test", password: "" }));
  store.connectedIds.add("b");
  store.activeConnectionId = "a";
  useSettingsStore(pinia).editorSettings.sidebarMenuLayout = "full";
  const ready = Promise.withResolvers<void>();
  vi.spyOn(store, "ensureConnected").mockImplementation(async () => {
    await ready.promise;
  });
  const queries = useQueryStore(pinia);
  const createTab = vi.spyOn(queries, "createTab").mockImplementation(() => {
    expect(store.activeConnectionId).toBe("b");
    return "space-tab";
  });
  const run = vi.spyOn(queries, "executeTabSql").mockResolvedValue(undefined);
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();
  const menu = host.value!.buildContextMenu({ id: "db", type: "database", connectionId: "b", database: "lab", label: "lab" });
  const action = menu.find((item) => item.label === i18n.global.t("contextMenu.viewTablespaces"))!.action!;
  const pending = action();
  expect(store.activeConnectionId).toBe("a");
  ready.resolve();
  await pending;
  expect(createTab).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledWith("space-tab", expect.stringContaining(db_type === "postgres" ? "pg_tablespace" : "USER_TABLESPACES"));
});
