// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import type { TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";
import { renameObjectName, showRenameObjectDialog } from "../sidebarTreeDialogState";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  capturePostgresSchemaRenameTarget: vi.fn(async () => "polar-target"),
  deleteSchemaCachePrefix: async () => undefined,
  executeQuery: vi.fn(async () => ({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 })),
}));

it.each(["node", "picker"])("renames a writable PolarDB PostgreSQL schema from the %s without using it as the execution context", async (entry) => {
  vi.clearAllMocks();
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "polar", name: "PolarDB", db_type: "postgres", driver_profile: "polardb-postgres", host: "localhost", port: 5432, username: "postgres", password: "" }];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(store, "updateSidebarPreferencesAfterSchemaRename").mockResolvedValue(undefined);
  const reload = vi.spyOn(store, "loadSchemas").mockResolvedValue(undefined);
  vi.spyOn(store, "replacePinnedTreeNode").mockImplementation(() => {});
  const node: TreeNode = { id: "polar:app:orders", type: "schema", label: "orders", connectionId: "polar", database: "app", schema: "orders" };
  const database: TreeNode = { id: "polar:app", type: "database", label: "app", connectionId: "polar", database: "app", children: [node] };
  store.treeNodes = [{ id: "polar", type: "connection", label: "PolarDB", connectionId: "polar", children: [database] }];
  store.setRelationalNavigationSelection({ connectionId: "polar", database: "app", kind: "schema" }, { kind: "named", name: "orders" });
  const picker = () => store.projectRelationalNavigationTree([database])[0]!.children!.find((child) => child.type === "relational-scope")!;
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const onOpenDialogController = vi.fn();
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node, depth: 0, onOpenDialogController }) })
    .use(pinia)
    .use(i18n);
  app.mount(document.createElement("div"));
  onTestFinished(() => {
    app.unmount();
    showRenameObjectDialog.value = false;
    renameObjectName.value = "";
  });
  await nextTick();
  const rename = (target: TreeNode) => host.value!.buildContextMenu(target).find((item) => item.sidebarActionId === "contextMenu.renameSchema");
  expect(rename({ ...node, schema: "pg_catalog" })).toBeUndefined();
  store.connections[0].read_only = true;
  expect(rename(node)).toBeUndefined();
  expect(rename(picker())).toBeUndefined();
  store.connections[0].read_only = false;
  rename(entry === "node" ? node : picker())!.action!();
  renameObjectName.value = "sales";
  await nextTick();
  await onOpenDialogController.mock.lastCall![0].confirmRenameObject();
  expect(api.capturePostgresSchemaRenameTarget).toHaveBeenCalledTimes(2);
  expect(api.executeQuery).toHaveBeenCalledWith("polar", "app", 'ALTER SCHEMA "orders" RENAME TO "sales";', undefined, undefined, expect.anything());
  expect(reload).toHaveBeenCalledWith("polar", "app", { force: true });
});
