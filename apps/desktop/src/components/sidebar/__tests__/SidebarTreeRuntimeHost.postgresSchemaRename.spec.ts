// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import type { TreeNode } from "@/types/database";

const guard = vi.hoisted(() => vi.fn(async ({ execute }: { execute: () => Promise<unknown> }) => execute()));
vi.mock("@/lib/database/productionExecutionGuard", async (original) => ({ ...(await original<object>()), executeWithProductionSqlGuard: guard }));
vi.mock("@/lib/tabs/tabWindowTransfer", async (original) => ({ ...(await original<object>()), otherTabWindowsMayUseSchema: vi.fn().mockResolvedValue(false) }));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<object>()),
  capturePostgresSchemaRenameTarget: vi.fn().mockResolvedValue("stable-target"),
  listPlugins: vi.fn().mockResolvedValue([]),
  executeQuery: vi.fn().mockResolvedValue({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 }),
  buildDropSchemaSql: vi.fn(async ({ databaseType, name }: { databaseType?: string; name: string }) => (databaseType === "postgres" || databaseType === "dameng" ? `DROP SCHEMA "${name}" CASCADE;` : `DROP SCHEMA "${name}";`)),
  buildDropObjectSql: vi.fn(async ({ objectType, schema, name }: { objectType: string; schema?: string; name: string }) => (schema ? `DROP ${objectType} "${schema}"."${name}";` : `DROP ${objectType} "${name}";`)),
}));

import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { renameObjectName, showDropSchemaConfirm, showRenameObjectDialog } from "../sidebarTreeDialogState";

function findMenuItem(items: ContextMenuItem[], actionId: string): ContextMenuItem | undefined {
  for (const item of items) {
    if (item.sidebarActionId === actionId) return item;
    if (item.children) {
      const nested = findMenuItem(item.children, actionId);
      if (nested) return nested;
    }
  }
  return undefined;
}

describe("sidebar schema rename and drop execution context", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    showRenameObjectDialog.value = false;
    showDropSchemaConfirm.value = false;
    renameObjectName.value = "";
  });

  it("renames a PostgreSQL schema without sending an empty or target schema context", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "pg-1", name: "PG", db_type: "postgres", host: "localhost", port: 5432, username: "postgres", database: "app" } as any];
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    const invalidateMetadataCache = vi.spyOn(store, "invalidateMetadataCache").mockImplementation(() => {});
    const updateSidebarPrefs = vi.spyOn(store, "updateSidebarPreferencesAfterSchemaRename").mockResolvedValue(undefined);
    const loadSchemas = vi.spyOn(store, "loadSchemas").mockResolvedValue(undefined);
    const replacePinned = vi.spyOn(store, "replacePinnedTreeNode").mockImplementation(() => {});

    const host = ref<any>();
    let controller: any;
    const node: TreeNode = { id: "pg-1:app:old_schema", type: "schema", label: "old_schema", connectionId: "pg-1", database: "app", schema: "old_schema" };
    store.treeNodes = [{ id: "pg-1:app", type: "database", label: "app", connectionId: "pg-1", database: "app", children: [node] }];
    const root = defineComponent({
      setup: () => () =>
        h(SidebarTreeRuntimeHost, {
          ref: host,
          node,
          depth: 0,
          onOpenDialogController: (value: unknown) => {
            controller = value;
          },
        }),
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(root).use(pinia).use(i18n);
    try {
      app.mount(container);
      await nextTick();
      const items: ContextMenuItem[] = host.value.buildContextMenu(node);
      const rename = items.find((item) => item.sidebarActionId === "contextMenu.renameSchema");
      expect(rename).toBeDefined();
      rename!.action!();
      renameObjectName.value = "new_schema";
      await nextTick();
      await controller.confirmRenameObject();

      expect(api.executeQuery).toHaveBeenCalledTimes(1);
      expect(api.executeQuery).toHaveBeenCalledWith("pg-1", "app", 'ALTER SCHEMA "old_schema" RENAME TO "new_schema";', undefined, undefined, expect.objectContaining({ timeoutSecs: expect.any(Number) }));
      expect(showRenameObjectDialog.value).toBe(false);
      expect(invalidateMetadataCache).toHaveBeenCalledWith("pg-1", "app", "old_schema");
      expect(updateSidebarPrefs).toHaveBeenCalledWith("pg-1", "app", "old_schema", "new_schema", undefined, { fingerprint: expect.any(String), revision: expect.any(Number), stamp: "stable-target" });
      expect(loadSchemas).toHaveBeenCalledWith("pg-1", "app", { force: true });
      expect(replacePinned).toHaveBeenCalledWith(node, expect.objectContaining({ label: "new_schema", schema: "new_schema" }));
    } finally {
      app.unmount();
      container.remove();
      showRenameObjectDialog.value = false;
    }
  });

  it("drops a PostgreSQL schema without falling back to the dropped schema context", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "pg-drop", name: "PG", db_type: "postgres", host: "localhost", port: 5432, username: "postgres", database: "app" } as any];
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    const loadSchemas = vi.spyOn(store, "loadSchemas").mockResolvedValue(undefined);

    const host = ref<any>();
    let dangerRequest: any;
    const node: TreeNode = { id: "pg-drop:app:temp_schema", type: "schema", label: "temp_schema", connectionId: "pg-drop", database: "app", schema: "temp_schema" };
    const root = defineComponent({
      setup: () => () =>
        h(SidebarTreeRuntimeHost, {
          ref: host,
          node,
          depth: 0,
          onOpenDangerDialog: (value: unknown) => {
            dangerRequest = value;
          },
        }),
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(root).use(pinia).use(i18n);
    try {
      app.mount(container);
      await nextTick();
      const items: ContextMenuItem[] = host.value.buildContextMenu(node);
      const drop = items.find((item) => item.sidebarActionId === "contextMenu.dropSchema");
      expect(drop).toBeDefined();
      drop!.action!();
      await nextTick();
      expect(dangerRequest).toBeDefined();
      await dangerRequest.confirm();

      expect(api.executeQuery).toHaveBeenCalledTimes(1);
      expect(api.executeQuery).toHaveBeenCalledWith("pg-drop", "app", 'DROP SCHEMA "temp_schema" CASCADE;', undefined, undefined, expect.objectContaining({ timeoutSecs: expect.any(Number) }));
      expect(loadSchemas).toHaveBeenCalledWith("pg-drop", "app", { force: true });
    } finally {
      app.unmount();
      container.remove();
      showDropSchemaConfirm.value = false;
    }
  });

  it("keeps the DBA execution schema when dropping a Dameng schema", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "dm-drop", name: "DM", db_type: "dameng", host: "localhost", port: 5236, username: "SYSDBA", database: "DAMENG" } as any];
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    vi.spyOn(store, "loadDatabases").mockResolvedValue(undefined);

    const host = ref<any>();
    let dangerRequest: any;
    const node: TreeNode = { id: "dm-drop:TARGET", type: "schema", label: "TARGET", connectionId: "dm-drop", database: "DAMENG", schema: "TARGET" };
    const root = defineComponent({
      setup: () => () =>
        h(SidebarTreeRuntimeHost, {
          ref: host,
          node,
          depth: 0,
          onOpenDangerDialog: (value: unknown) => {
            dangerRequest = value;
          },
        }),
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(root).use(pinia).use(i18n);
    try {
      app.mount(container);
      await nextTick();
      const items: ContextMenuItem[] = host.value.buildContextMenu(node);
      const drop = items.find((item) => item.sidebarActionId === "contextMenu.dropSchema");
      expect(drop).toBeDefined();
      drop!.action!();
      await nextTick();
      expect(dangerRequest).toBeDefined();
      await dangerRequest.confirm();

      expect(api.executeQuery).toHaveBeenCalledTimes(1);
      expect(api.executeQuery).toHaveBeenCalledWith("dm-drop", "DAMENG", 'DROP SCHEMA "TARGET" CASCADE;', "SYSDBA", undefined, expect.objectContaining({ timeoutSecs: expect.any(Number) }));
    } finally {
      app.unmount();
      container.remove();
      showDropSchemaConfirm.value = false;
    }
  });

  it("preserves a quoted whitespace-only PostgreSQL schema context for object actions", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "pg-space", name: "PG", db_type: "postgres", host: "localhost", port: 5432, username: "postgres", database: "app" } as any];
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    vi.spyOn(store, "refreshObjectListTreeNode").mockResolvedValue(undefined);

    const host = ref<any>();
    let dangerRequest: any;
    const node: TreeNode = { id: "pg-space:app: :v1", type: "view", label: "v1", connectionId: "pg-space", database: "app", schema: " " };
    const root = defineComponent({
      setup: () => () =>
        h(SidebarTreeRuntimeHost, {
          ref: host,
          node,
          depth: 0,
          onOpenDangerDialog: (value: unknown) => {
            dangerRequest = value;
          },
        }),
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(root).use(pinia).use(i18n);
    try {
      app.mount(container);
      await nextTick();
      const items: ContextMenuItem[] = host.value.buildContextMenu(node);
      const drop = findMenuItem(items, "contextMenu.dropView");
      expect(drop).toBeDefined();
      drop!.action!();
      await nextTick();
      expect(dangerRequest).toBeDefined();
      await dangerRequest.confirm();

      expect(api.executeQuery).toHaveBeenCalledTimes(1);
      expect(api.executeQuery).toHaveBeenCalledWith("pg-space", "app", 'DROP VIEW " "."v1";', " ", undefined, expect.objectContaining({ timeoutSecs: expect.any(Number) }));
    } finally {
      app.unmount();
      container.remove();
    }
  });

  it("still omits legacy empty-string schema context and clears schema when dropping a quoted whitespace schema", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "pg-legacy", name: "PG", db_type: "postgres", host: "localhost", port: 5432, username: "postgres", database: "app" } as any];
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    vi.spyOn(store, "refreshObjectListTreeNode").mockResolvedValue(undefined);
    const loadSchemas = vi.spyOn(store, "loadSchemas").mockResolvedValue(undefined);

    const host = ref<any>();
    let dangerRequest: any;
    const emptySchemaViewNode: TreeNode = { id: "pg-legacy:app::v1", type: "view", label: "v1", connectionId: "pg-legacy", database: "app", schema: "" };
    const whitespaceSchemaNode: TreeNode = { id: "pg-legacy:app: ", type: "schema", label: " ", connectionId: "pg-legacy", database: "app", schema: " " };
    const currentNode = ref<TreeNode>(emptySchemaViewNode);
    const root = defineComponent({
      setup: () => () =>
        h(SidebarTreeRuntimeHost, {
          ref: host,
          node: currentNode.value,
          depth: 0,
          onOpenDangerDialog: (value: unknown) => {
            dangerRequest = value;
          },
        }),
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(root).use(pinia).use(i18n);
    try {
      app.mount(container);
      await nextTick();
      const viewItems: ContextMenuItem[] = host.value.buildContextMenu(emptySchemaViewNode);
      const dropView = findMenuItem(viewItems, "contextMenu.dropView");
      expect(dropView).toBeDefined();
      dropView!.action!();
      await nextTick();
      await dangerRequest.confirm();

      expect(api.executeQuery).toHaveBeenNthCalledWith(1, "pg-legacy", "app", 'DROP VIEW "v1";', undefined, undefined, expect.objectContaining({ timeoutSecs: expect.any(Number) }));

      dangerRequest = undefined;
      currentNode.value = whitespaceSchemaNode;
      await nextTick();
      const schemaItems: ContextMenuItem[] = host.value.buildContextMenu(whitespaceSchemaNode);
      const dropSchema = schemaItems.find((item) => item.sidebarActionId === "contextMenu.dropSchema");
      expect(dropSchema).toBeDefined();
      dropSchema!.action!();
      await nextTick();
      await dangerRequest.confirm();

      expect(api.executeQuery).toHaveBeenNthCalledWith(2, "pg-legacy", "app", 'DROP SCHEMA " " CASCADE;', undefined, undefined, expect.objectContaining({ timeoutSecs: expect.any(Number) }));
      expect(loadSchemas).toHaveBeenCalledWith("pg-legacy", "app", { force: true });
    } finally {
      app.unmount();
      container.remove();
      showDropSchemaConfirm.value = false;
    }
  });
});
