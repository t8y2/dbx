// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import type { ConnectionConfig, TreeNode } from "@/types/database";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return { ...actual, listPlugins: vi.fn().mockResolvedValue([]) };
});

import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import { useConnectionStore } from "@/stores/connectionStore";

const connection: ConnectionConfig = {
  id: "oscar-1",
  name: "神通 OSCAR",
  db_type: "oscar",
  host: "localhost",
  port: 2003,
  username: "SYSDBA",
  password: "",
  database: "osrdb",
};

const mountedApps: App<Element>[] = [];
const tr = (key: string) => i18n.global.t(key);

function flattenItems(items: ContextMenuItem[]): ContextMenuItem[] {
  return items.flatMap((item) => [item, ...(item.children ? flattenItems(item.children) : [])]);
}

async function mountHost() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore();
  store.connections = [connection];
  store.connectedIds.add(connection.id);
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
  const root = defineComponent({
    setup: () => () =>
      h(SidebarTreeRuntimeHost, {
        ref: host,
        node: { id: "oscar-1", type: "connection", label: connection.name, connectionId: connection.id },
        depth: 0,
      }),
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp(root);
  app.use(pinia);
  app.use(i18n);
  app.mount(container);
  mountedApps.push(app);
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  return {
    store,
    host: host.value as { buildContextMenu(node: TreeNode): ContextMenuItem[] },
  };
}

describe("Oscar sidebar import context menus (#16291)", () => {
  afterEach(() => {
    for (const app of mountedApps.splice(0)) app.unmount();
    document.body.innerHTML = "";
  });

  it("shows Import Data and SQL File Execution on Oscar database and schema nodes", async () => {
    const { store, host } = await mountHost();

    const dbNode: TreeNode = {
      id: "oscar-1:db:osrdb",
      type: "database",
      label: "osrdb",
      connectionId: connection.id,
      database: "osrdb",
    };
    const dbItems = flattenItems(host.buildContextMenu(dbNode));
    const dbImport = dbItems.find((item) => item.label === tr("contextMenu.importData"));
    expect(dbImport).toBeDefined();
    expect(dbItems.some((item) => item.label === tr("sqlFile.title"))).toBe(true);
    dbImport!.action?.();
    expect(store.tableImportSource).toEqual({
      connectionId: "oscar-1",
      database: "osrdb",
      schema: undefined,
      tableName: undefined,
    });

    const schemaNode: TreeNode = {
      id: "oscar-1:schema:osrdb:SYSDBA",
      type: "schema",
      label: "SYSDBA",
      connectionId: connection.id,
      database: "osrdb",
      schema: "SYSDBA",
    };
    const schemaItems = flattenItems(host.buildContextMenu(schemaNode));
    const schemaImport = schemaItems.find((item) => item.label === tr("contextMenu.importData"));
    expect(schemaImport).toBeDefined();
    expect(schemaItems.some((item) => item.label === tr("sqlFile.title"))).toBe(true);
    schemaImport!.action?.();
    expect(store.tableImportSource).toEqual({
      connectionId: "oscar-1",
      database: "osrdb",
      schema: "SYSDBA",
      tableName: undefined,
    });
  });

  it("shows Import Data on Oscar table group and table nodes and prefills target table", async () => {
    const { store, host } = await mountHost();

    const groupTablesNode: TreeNode = {
      id: "oscar-1:group-tables:osrdb:SYSDBA",
      type: "group-tables",
      label: "Tables",
      connectionId: connection.id,
      database: "osrdb",
      schema: "SYSDBA",
    };
    const groupItems = flattenItems(host.buildContextMenu(groupTablesNode));
    const groupImport = groupItems.find((item) => item.label === tr("contextMenu.importData"));
    expect(groupImport).toBeDefined();
    groupImport!.action?.();
    expect(store.tableImportSource).toEqual({
      connectionId: "oscar-1",
      database: "osrdb",
      schema: "SYSDBA",
      tableName: undefined,
    });

    const tableNode: TreeNode = {
      id: "oscar-1:table:osrdb:SYSDBA:USERS",
      type: "table",
      label: "USERS",
      connectionId: connection.id,
      database: "osrdb",
      schema: "SYSDBA",
      tableName: "USERS",
    };
    const tableItems = flattenItems(host.buildContextMenu(tableNode));
    const tableImport = tableItems.find((item) => item.label === tr("contextMenu.importData"));
    expect(tableImport).toBeDefined();
    tableImport!.action?.();
    expect(store.tableImportSource).toEqual({
      connectionId: "oscar-1",
      database: "osrdb",
      schema: "SYSDBA",
      tableName: "USERS",
    });
  });
});
