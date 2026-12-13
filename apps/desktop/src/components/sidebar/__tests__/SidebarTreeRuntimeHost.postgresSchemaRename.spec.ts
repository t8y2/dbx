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
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<object>()),
  listPlugins: vi.fn().mockResolvedValue([]),
  executeQuery: vi.fn().mockResolvedValue({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 }),
  buildDropSchemaSql: vi.fn(async ({ databaseType, name }: { databaseType?: string; name: string }) => (databaseType === "postgres" || databaseType === "dameng" ? `DROP SCHEMA "${name}" CASCADE;` : `DROP SCHEMA "${name}";`)),
  buildDropObjectSql: vi.fn(async ({ objectType, schema, name }: { objectType: string; schema?: string; name: string }) => (schema ? `DROP ${objectType} "${schema}"."${name}";` : `DROP ${objectType} "${name}";`)),
}));

import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { renameObjectError, renameObjectName, renameObjectPreviewSql, showDropSchemaConfirm, showRenameObjectDialog } from "../sidebarTreeDialogState";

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
    renameObjectError.value = "";
    renameObjectPreviewSql.value = "";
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
      expect(updateSidebarPrefs).toHaveBeenCalledWith("pg-1", "app", "old_schema", "new_schema");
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

  it.each([
    { label: "KingbaseES", db_type: "kingbase", driver_profile: "kingbase", port: 54321 },
    { label: "HighGo", db_type: "highgo", driver_profile: "highgo", port: 5866 },
    { label: "openGauss", db_type: "opengauss", driver_profile: "opengauss", port: 5432 },
    { label: "GaussDB", db_type: "gaussdb", driver_profile: "gaussdb", port: 5432 },
    { label: "Vastbase", db_type: "vastbase", driver_profile: "vastbase", port: 5432 },
    { label: "UXDB", db_type: "uxdb", driver_profile: "uxdb", port: 52025 },
    { label: "Redshift", db_type: "redshift", driver_profile: "redshift", port: 5439 },
    { label: "KWDB", db_type: "kwdb", driver_profile: "kwdb", port: 26257 },
    { label: "GBase 8c", db_type: "gbase8c", driver_profile: "gbase8c", port: 5432 },
    { label: "Cloudberry", db_type: "postgres", driver_profile: "cloudberry", port: 5432 },
    { label: "OpenTenBase", db_type: "postgres", driver_profile: "opentenbase", port: 11000 },
    { label: "CockroachDB", db_type: "postgres", driver_profile: "cockroachdb", port: 26257 },
    { label: "Custom Postgres", db_type: "postgres", driver_profile: "custom_postgres", port: 5432 },
    { label: "JDBC PostgreSQL", db_type: "jdbc", driver_profile: "jdbc", port: 5432, connection_string: "jdbc:postgresql://localhost:5432/app" },
  ])("exposes and executes schema rename for $label", async ({ db_type, driver_profile, port, connection_string }) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    const connectionId = `conn-${db_type}-${driver_profile}`;
    store.connections = [{ id: connectionId, name: db_type, db_type, driver_profile, host: "localhost", port, username: "admin", database: "app", connection_string } as any];
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    vi.spyOn(store, "ensureConnectionIdentifierQuote").mockResolvedValue('"');
    vi.spyOn(store, "invalidateMetadataCache").mockImplementation(() => {});
    vi.spyOn(store, "updateSidebarPreferencesAfterSchemaRename").mockResolvedValue(undefined);
    vi.spyOn(store, "loadSchemas").mockResolvedValue(undefined);
    vi.spyOn(store, "replacePinnedTreeNode").mockImplementation(() => false);

    const host = ref<any>();
    let controller: any;
    const node: TreeNode = { id: `${connectionId}:app:sales`, type: "schema", label: "sales", connectionId, database: "app", schema: "sales" };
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
      renameObjectName.value = "sales_v2";
      await nextTick();
      expect(renameObjectPreviewSql.value).toBe('ALTER SCHEMA "sales" RENAME TO "sales_v2";');
      await controller.confirmRenameObject();
      expect(api.executeQuery).toHaveBeenCalledWith(connectionId, "app", 'ALTER SCHEMA "sales" RENAME TO "sales_v2";', undefined, undefined, expect.objectContaining({ timeoutSecs: expect.any(Number) }));
    } finally {
      app.unmount();
      container.remove();
      showRenameObjectDialog.value = false;
    }
  });

  it("uses backtick identifier quotes for MySQL-compatibility PG-family databases", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "gauss-m", name: "GaussDB M", db_type: "gaussdb", driver_profile: "gaussdb-m", host: "localhost", port: 5432, username: "gaussdb", database: "app", external_config: { gaussdbIdentifierQuoteStyle: "backtick" } } as any];
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    vi.spyOn(store, "ensureConnectionIdentifierQuote").mockResolvedValue("`");
    vi.spyOn(store, "invalidateMetadataCache").mockImplementation(() => {});
    vi.spyOn(store, "updateSidebarPreferencesAfterSchemaRename").mockResolvedValue(undefined);
    vi.spyOn(store, "loadSchemas").mockResolvedValue(undefined);
    vi.spyOn(store, "replacePinnedTreeNode").mockImplementation(() => false);

    const host = ref<any>();
    let controller: any;
    const node: TreeNode = { id: "gauss-m:app:orders", type: "schema", label: "orders", connectionId: "gauss-m", database: "app", schema: "orders" };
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
      const rename = host.value.buildContextMenu(node).find((item: ContextMenuItem) => item.sidebarActionId === "contextMenu.renameSchema");
      expect(rename).toBeDefined();
      rename!.action!();
      renameObjectName.value = "orders_archive";
      await nextTick();
      expect(renameObjectPreviewSql.value).toBe("ALTER SCHEMA `orders` RENAME TO `orders_archive`;");
      await controller.confirmRenameObject();
      expect(api.executeQuery).toHaveBeenCalledWith("gauss-m", "app", "ALTER SCHEMA `orders` RENAME TO `orders_archive`;", undefined, undefined, expect.objectContaining({ timeoutSecs: expect.any(Number) }));
    } finally {
      app.unmount();
      container.remove();
      showRenameObjectDialog.value = false;
    }
  });

  it("hides schema rename for system schemas, read-only connections, and unsupported engines", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [
      { id: "kb-sys", name: "KB", db_type: "kingbase", host: "localhost", port: 54321, username: "system", database: "app" } as any,
      { id: "og-sys", name: "OG", db_type: "opengauss", host: "localhost", port: 5432, username: "gaussdb", database: "app" } as any,
      { id: "crdb", name: "CRDB", db_type: "postgres", driver_profile: "cockroachdb", host: "localhost", port: 26257, username: "root", database: "defaultdb" } as any,
      { id: "pg-ro", name: "RO", db_type: "postgres", host: "localhost", port: 5432, username: "postgres", database: "app", read_only: true } as any,
      { id: "ora", name: "Oracle", db_type: "oracle", host: "localhost", port: 1521, username: "system", database: "ORCL" } as any,
    ];

    const cases: TreeNode[] = [
      { id: "kb-sys:app:sys_catalog", type: "schema", label: "sys_catalog", connectionId: "kb-sys", database: "app", schema: "sys_catalog" },
      { id: "og-sys:app:dbe_perf", type: "schema", label: "dbe_perf", connectionId: "og-sys", database: "app", schema: "dbe_perf" },
      { id: "crdb:defaultdb:public", type: "schema", label: "public", connectionId: "crdb", database: "defaultdb", schema: "public" },
      { id: "crdb:defaultdb:crdb_internal", type: "schema", label: "crdb_internal", connectionId: "crdb", database: "defaultdb", schema: "crdb_internal" },
      { id: "pg-ro:app:analytics", type: "schema", label: "analytics", connectionId: "pg-ro", database: "app", schema: "analytics" },
      { id: "ora:ORCL:HR", type: "schema", label: "HR", connectionId: "ora", database: "ORCL", schema: "HR" },
    ];

    for (const node of cases) {
      const host = ref<any>();
      const root = defineComponent({ setup: () => () => h(SidebarTreeRuntimeHost, { ref: host, node, depth: 0 }) });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const app = createApp(root).use(pinia).use(i18n);
      try {
        app.mount(container);
        await nextTick();
        const items: ContextMenuItem[] = host.value.buildContextMenu(node);
        expect(
          items.find((item) => item.sidebarActionId === "contextMenu.renameSchema"),
          node.id,
        ).toBeUndefined();
      } finally {
        app.unmount();
        container.remove();
      }
    }
  });

  it("clears stale schema validation errors and blocks rename while tabs target the schema", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    const queryStore = useQueryStore();
    store.connections = [{ id: "og-1", name: "OG", db_type: "opengauss", host: "localhost", port: 5432, username: "gaussdb", database: "app" } as any];
    queryStore.tabs.push({ id: "tab-1", title: "Query", mode: "query", connectionId: "og-1", database: "app", schema: "sales" } as any);

    const host = ref<any>();
    let controller: any;
    const node: TreeNode = { id: "og-1:app:sales", type: "schema", label: "sales", connectionId: "og-1", database: "app", schema: "sales" };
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
      const rename = host.value.buildContextMenu(node).find((item: ContextMenuItem) => item.sidebarActionId === "contextMenu.renameSchema");
      expect(rename).toBeDefined();
      rename!.action!();

      renameObjectName.value = "pg_reserved";
      await nextTick();
      expect(renameObjectPreviewSql.value).toBe("");
      expect(renameObjectError.value).toBe(i18n.global.t("contextMenu.renameSchemaInvalidName"));

      renameObjectName.value = "sales";
      await nextTick();
      expect(renameObjectError.value).toBe("");

      renameObjectName.value = "sales_new";
      await nextTick();
      await controller.confirmRenameObject();
      expect(api.executeQuery).not.toHaveBeenCalled();
      expect(renameObjectError.value).toBe(i18n.global.t("contextMenu.renameSchemaCloseTabs"));
    } finally {
      app.unmount();
      container.remove();
      showRenameObjectDialog.value = false;
    }
  });
});
