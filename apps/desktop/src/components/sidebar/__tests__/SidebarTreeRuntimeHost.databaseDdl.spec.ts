// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import type { SidebarDangerDialogRequest } from "@/lib/sidebar/sidebarDangerDialog";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import type { TreeNode } from "@/types/database";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return { ...actual, listPlugins: vi.fn().mockResolvedValue([]), buildDropDatabaseSql: vi.fn().mockResolvedValue("DROP DATABASE [sales]"), executeQuery: vi.fn() };
});

import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import { useConnectionStore } from "@/stores/connectionStore";

const connections = [
  { id: "mysql", name: "MySQL", db_type: "mysql", host: "localhost", port: 3306, username: "root", password: "" },
  { id: "mysql-profile", name: "MySQL", db_type: "mysql", driver_profile: "mysql", host: "localhost", port: 3306, username: "root", password: "" },
  { id: "mariadb", name: "MariaDB", db_type: "mysql", driver_profile: "mariadb", host: "localhost", port: 3306, username: "root", password: "" },
  { id: "doris", name: "Doris", db_type: "mysql", driver_profile: "doris", host: "localhost", port: 9030, username: "root", password: "" },
  { id: "goldendb", name: "GoldenDB", db_type: "goldendb", host: "localhost", port: 3306, username: "root", password: "" },
  { id: "gbase", name: "GBase", db_type: "gbase", host: "localhost", port: 5258, username: "root", password: "" },
  { id: "jdbc-mysql", name: "JDBC MySQL", db_type: "jdbc", connection_string: "jdbc:mysql://localhost:3306/shop", host: "", port: 0, username: "root", password: "" },
  { id: "jdbc-hive2", name: "JDBC Hive", db_type: "jdbc", connection_string: "jdbc:hive2://localhost:10000/default", host: "", port: 0, username: "root", password: "" },
  { id: "jdbc-kyuubi", name: "JDBC Kyuubi", db_type: "jdbc", connection_string: "jdbc:kyuubi://localhost:10009/default", host: "", port: 0, username: "root", password: "" },
  { id: "manticore", name: "Manticore", db_type: "mysql", driver_profile: "manticoresearch", host: "localhost", port: 9306, username: "", password: "" },
  { id: "sqlserver", name: "SQL Server", db_type: "sqlserver", host: "localhost", port: 1433, username: "owner", password: "" },
  { id: "postgres", name: "Postgres", db_type: "postgres", host: "localhost", port: 5432, username: "postgres", password: "" },
];
const databaseNode = (connectionId: string, database: string): TreeNode => ({ id: `${connectionId}:${database}`, type: "database", label: database, connectionId, database });
const mountedApps: App<Element>[] = [];
const tr = (key: string) => i18n.global.t(key);

async function mountHost(onOpenDatabaseDdl = vi.fn(), onOpenDangerDialog?: (request: SidebarDangerDialogRequest) => void) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useConnectionStore().connections = connections as never;
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
  const root = defineComponent({ setup: () => () => h(SidebarTreeRuntimeHost, { ref: host, node: databaseNode("mysql", "shop"), depth: 0, onOpenDatabaseDdl, onOpenDangerDialog }) });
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
  return host.value as { buildContextMenu(node: TreeNode): ContextMenuItem[] };
}

const viewDdl = (items: ContextMenuItem[]) => items.find((entry) => entry.label === tr("contextMenu.viewDdl"));

describe("database node DDL actions", () => {
  afterEach(() => {
    for (const app of mountedApps.splice(0)) app.unmount();
    document.body.innerHTML = "";
  });

  it("keeps the database when closing existing connections is cancelled during transaction settlement", async () => {
    const openDialog = vi.fn<(request: SidebarDangerDialogRequest) => void>();
    const host = await mountHost(undefined, openDialog);
    const store = useConnectionStore();
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    const close = vi.spyOn(store, "closeDatabaseConnection").mockResolvedValue(false);
    const updateTree = vi.spyOn(store, "updateDatabaseVGroupMember");
    const node = databaseNode("sqlserver", "sales");
    const drop = host
      .buildContextMenu(node)
      .flatMap((item) => item.children ?? [])
      .find((item) => item.sidebarActionId === "contextMenu.dropDatabase");
    await drop!.action!();
    await nextTick();
    const [request] = openDialog.mock.calls[0]!;
    expect(request.option?.checked).toBe(true);

    await request.confirm();

    expect(close).toHaveBeenCalledExactlyOnceWith("sqlserver", "sales");
    expect(api.executeQuery).not.toHaveBeenCalled();
    expect(updateTree).not.toHaveBeenCalled();
  });

  it.each(["mysql", "mysql-profile"])("offers View DDL on a %s database and asks the parent to open the dialog", async (connectionId) => {
    const onOpenDatabaseDdl = vi.fn();
    const host = await mountHost(onOpenDatabaseDdl);
    const node = databaseNode(connectionId, "shop");
    const item = viewDdl(host.buildContextMenu(node));
    expect(item).toBeDefined();

    await item!.action!();

    expect(onOpenDatabaseDdl).toHaveBeenCalledTimes(1);
    expect(onOpenDatabaseDdl.mock.calls[0]![0]).toMatchObject({ connectionId, database: "shop", type: "database" });
  });

  it.each(["mariadb", "doris", "goldendb", "gbase", "jdbc-mysql", "jdbc-hive2", "jdbc-kyuubi", "manticore", "postgres"])("keeps View DDL hidden on a %s database", async (connectionId) => {
    const host = await mountHost();
    expect(viewDdl(host.buildContextMenu(databaseNode(connectionId, "app")))).toBeUndefined();
  });
});
