// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import type { TreeNode } from "@/types/database";

const executeQuery = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  executeQuery,
  listPlugins: vi.fn().mockResolvedValue([]),
}));

import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";

const connection = { id: "sun-1", name: "SUNDB", db_type: "sundb" as const, host: "localhost", port: 22581, username: "LOGIN_USER", password: "" };
const mounted: { app: App; container: HTMLElement }[] = [];

async function mountHost(type: TreeNode["type"], schema?: string, defaultSchema?: string) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore();
  store.connections = [{ ...connection, default_schema: defaultSchema }];
  store.connectedIds.add(connection.id);
  const queryStore = useQueryStore();
  const node: TreeNode = { id: `${connection.id}:${type}`, label: schema ?? "tree.defaultDatabase", type, connectionId: connection.id, database: "", schema };
  const runtime = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp({ setup: () => () => h(SidebarTreeRuntimeHost, { ref: runtime, node, depth: 1 }) });
  app.use(pinia);
  app.use(i18n);
  app.mount(container);
  mounted.push({ app, container });
  await nextTick();
  const host = runtime.value as unknown as { buildContextMenu(node: TreeNode): ContextMenuItem[]; createTableForSelection(node: TreeNode): boolean };
  const action = host.buildContextMenu(node).find((item) => item.sidebarActionId === "contextMenu.createTable")?.action;
  return { action, host, node, queryStore };
}

describe("SUNDB create table in SidebarTreeRuntimeHost", () => {
  beforeEach(() => executeQuery.mockReset());

  afterEach(() => {
    for (const { app, container } of mounted.splice(0)) {
      app.unmount();
      container.remove();
    }
  });

  it.each(["schema", "group-tables"] as const)("preserves the selected schema from a %s node", async (type) => {
    const { action, queryStore } = await mountHost(type, "APP_OWNER", "OTHER_SCHEMA");
    expect(action).toBeDefined();
    await action?.();
    expect(queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId)).toMatchObject({ mode: "structure", database: "", schema: "APP_OWNER", structureTableName: "" });
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it("resolves the current schema from the default database node", async () => {
    executeQuery.mockResolvedValue({ rows: [["Session Owner"]] });
    const { action, queryStore } = await mountHost("database");
    expect(action).toBeDefined();
    await action?.();
    expect(executeQuery).toHaveBeenCalledWith(connection.id, "", "SELECT CURRENT_SCHEMA FROM DUAL");
    expect(queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId)).toMatchObject({ mode: "structure", database: "", schema: "Session Owner", structureTableName: "" });
  });

  it("uses the configured default schema for the database node shortcut", async () => {
    const { host, node, queryStore } = await mountHost("database", undefined, "APP_OWNER");
    expect(host.createTableForSelection(node)).toBe(true);
    expect(queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId)).toMatchObject({ mode: "structure", database: "", schema: "APP_OWNER", structureTableName: "" });
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it("does not open an editor when the database reports no current schema", async () => {
    executeQuery.mockResolvedValue({ rows: [[null]] });
    const { action, queryStore } = await mountHost("database");
    expect(action).toBeDefined();
    await action?.();
    expect(queryStore.tabs).toHaveLength(0);
  });
});
