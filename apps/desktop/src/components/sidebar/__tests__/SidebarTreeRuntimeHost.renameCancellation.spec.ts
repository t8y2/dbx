// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import type { TreeNode } from "@/types/database";

const guard = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const otherWindowsUseSchema = vi.hoisted(() => vi.fn().mockResolvedValue(false));
vi.mock("@/lib/database/productionExecutionGuard", async (original) => ({ ...(await original<object>()), executeWithProductionSqlGuard: guard }));
vi.mock("@/lib/tabs/tabWindowTransfer", async (original) => ({ ...(await original<object>()), otherTabWindowsMayUseSchema: otherWindowsUseSchema }));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<object>()),
  listPlugins: vi.fn().mockResolvedValue([]),
  getObjectSource: vi.fn().mockResolvedValue({ source: "CREATE PROCEDURE OLD AS BEGIN NULL; END;" }),
  buildRenameObjectSql: vi.fn().mockResolvedValue("ALTER TABLE OLD RENAME TO NEW"),
  buildRoutineRenameObjectSourceStatements: vi.fn().mockResolvedValue(["CREATE PROCEDURE NEW AS BEGIN NULL; END;", "DROP PROCEDURE OLD"]),
  executeQuery: vi.fn(),
  saveConnections: vi.fn().mockResolvedValue(undefined),
  capturePostgresSchemaRenameTarget: vi.fn().mockResolvedValue("stable-target"),
  savePostgresSchemaRenamePreferences: vi.fn(),
}));
vi.mock("@/lib/table/oracleRoutineRename", () => ({
  prepareOracleRoutineRename: vi.fn(async (target: any) => ({
    target,
    canonicalNewName: target.newName,
    root: { name: target.oldName, objectType: target.objectType, objectId: "1", source: "source", signature: "[]", grants: "[]", status: "VALID", errors: "[]" },
    rootDraft: "CREATE OR REPLACE PROCEDURE OWNER.OLD AS BEGIN NULL; END;",
    rootCreateSource: "CREATE PROCEDURE OWNER.NEW AS BEGIN NULL; END;",
    callers: [],
    dependencyEdges: [],
    statements: ["CREATE PROCEDURE NEW AS BEGIN NULL; END;"],
    steps: [],
    issues: [],
    metadataComplete: true,
    executable: true,
  })),
  executeOracleRoutineRename: vi.fn(),
  OracleRoutineRenameFailure: class extends Error {},
}));
import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import { prepareOracleRoutineRename } from "@/lib/table/oracleRoutineRename";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { assertSourceIdentity, captureSourceIdentity } from "@/lib/table/objectSourceIdentity";
import { renameObjectName, showRenameObjectDialog } from "../sidebarTreeDialogState";

describe("sidebar rename production cancellation", () => {
  it("updates Oracle rename capabilities when switching tree object types", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "rename-switch-c", name: "Owner", db_type: "oceanbase-oracle", host: "localhost", port: 2881, username: "SYS" } as any];
    const host = ref<any>();
    let controller: any;
    const table: TreeNode = { id: "rename-switch-table", type: "table", label: "TABLE_OLD", tableName: "TABLE_OLD", connectionId: "rename-switch-c", database: "SYS", schema: "SYS" };
    const procedure: TreeNode = { id: "rename-switch-procedure", type: "procedure", label: "PROC_OLD", objectName: "PROC_OLD", connectionId: "rename-switch-c", database: "SYS", schema: "SYS" };
    const root = defineComponent({
      setup: () => () =>
        h(SidebarTreeRuntimeHost, {
          ref: host,
          node: table,
          depth: 0,
          onOpenDialogController: (value: unknown) => {
            controller = value;
          },
        }),
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(root).use(pinia).use(i18n);
    const openRename = (node: TreeNode) => {
      const items: ContextMenuItem[] = host.value.buildContextMenu(node);
      const rename = items.find((item) => item.label === i18n.global.t("contextMenu.renameObject"));
      expect(rename).toBeDefined();
      rename!.action!();
    };
    try {
      app.mount(container);
      await nextTick();
      openRename(table);
      expect(controller.isOracleTableRename).toBe(true);
      expect(controller.isOracleRoutineRename).toBe(false);
      openRename(procedure);
      expect(controller.isOracleTableRename).toBe(false);
      expect(controller.isOracleRoutineRename).toBe(true);
      expect(controller.routineRenameDrafts).toBeDefined();
      expect(typeof controller.editSidebarRoutineRenameDraft).toBe("function");
      expect(typeof controller.validateSidebarRoutineRenameDrafts).toBe("function");
      expect(controller.packageSaveAsDrafts).toBeDefined();
      expect(controller.packageSaveAsValidating).toBeDefined();
      expect(typeof controller.editPackageSaveAsDraft).toBe("function");
      expect(typeof controller.validatePackageSaveAsDrafts).toBe("function");
      controller.editPackageSaveAsDraft("spec", "PACKAGE P AS END;");
      expect(controller.packageSaveAsDrafts.spec).toBe("PACKAGE P AS END;");
      controller.editSidebarRoutineRenameDraft("PROCEDURE:PROC_OLD", "CREATE OR REPLACE PROCEDURE OWNER.PROC_OLD AS BEGIN NULL; END;");
      expect(controller.routineRenameDrafts["PROCEDURE:PROC_OLD"]).toContain("PROC_OLD");
    } finally {
      app.unmount();
      container.remove();
      showRenameObjectDialog.value = false;
    }
  });

  it("prepares a native Oracle routine through the sidebar dialog host", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "native-routine", name: "Owner", db_type: "oracle", host: "localhost", port: 1521, username: "OWNER" } as any];
    const host = ref<any>();
    let controller: any;
    const procedure: TreeNode = { id: "native-procedure", type: "procedure", label: "PROC_OLD", objectName: "PROC_OLD", connectionId: "native-routine", database: "OWNER", schema: "OWNER" };
    const alternateProcedure: TreeNode = { ...procedure, id: "native-procedure-other", schema: "OTHER" };
    const currentNode = ref<TreeNode>(procedure);
    const root = defineComponent({
      setup: () => () =>
        h(SidebarTreeRuntimeHost, {
          ref: host,
          node: currentNode.value,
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
      const items: ContextMenuItem[] = host.value.buildContextMenu(procedure);
      items.find((item) => item.label === i18n.global.t("contextMenu.renameObject"))!.action!();
      expect(controller.isOracleRoutineRename).toBe(true);
      renameObjectName.value = "PROC_NEW";
      await nextTick();
      await controller.refreshRenameObjectPreviewSql();
      expect(prepareOracleRoutineRename).toHaveBeenCalled();
      expect(prepareOracleRoutineRename).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "oracle" }), expect.anything());
      expect(controller.routineRenamePlan?.executable).toBe(true);
      controller.editSidebarRoutineRenameDraft("PROCEDURE:PROC_OLD", "CREATE OR REPLACE PROCEDURE OWNER.PROC_OLD AS BEGIN NULL; END;");
      controller.showRenameObjectDialog = false;
      await nextTick();
      const reopenSame = host.value.buildContextMenu(procedure).find((item: ContextMenuItem) => item.label === i18n.global.t("contextMenu.renameObject"));
      reopenSame!.action!();
      await nextTick();
      expect(controller.routineRenameDrafts["PROCEDURE:PROC_OLD"]).toContain("PROC_OLD");
      currentNode.value = alternateProcedure;
      await nextTick();
      const openOther = host.value.buildContextMenu(alternateProcedure).find((item: ContextMenuItem) => item.label === i18n.global.t("contextMenu.renameObject"));
      openOther!.action!();
      await nextTick();
      expect(controller.routineRenameDrafts).toEqual({});
    } finally {
      app.unmount();
      container.remove();
      showRenameObjectDialog.value = false;
    }
  });

  it("stops after the first cancelled statement and keeps the old identity", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "rename-c", name: "Owner", db_type: "oracle", host: "localhost", port: 1521, username: "OWNER" } as any];
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    const replacePin = vi.spyOn(store, "replacePinnedTreeNode");
    const host = ref<any>();
    let controller: any;
    const node: TreeNode = { id: "rename-procedure", type: "procedure", label: "OLD", objectName: "OLD", connectionId: "rename-c", database: "OWNER", schema: "OWNER" };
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
      const rename = items.find((item) => item.label === i18n.global.t("contextMenu.renameObject"));
      expect(rename).toBeDefined();
      rename!.action!();
      renameObjectName.value = "NEW";
      await nextTick();
      await controller.refreshRenameObjectPreviewSql();
      await controller.confirmRenameObject();
      expect(guard).toHaveBeenCalledTimes(1);
      expect(replacePin).not.toHaveBeenCalled();
      expect(showRenameObjectDialog.value).toBe(true);
    } finally {
      app.unmount();
      container.remove();
      showRenameObjectDialog.value = false;
    }
  });

  it("migrates PostgreSQL Schema preferences for the target catalog only after successful DDL", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    const node: TreeNode = { id: "pg-schema", type: "schema", label: "original", connectionId: "pg-rename", database: "app", catalog: "active", schema: "original" };
    store.connections = [
      {
        id: "pg-rename",
        name: "PostgreSQL",
        db_type: "postgres",
        host: "test.invalid",
        port: 5432,
        username: "owner",
        password: "",
        database: "app",
        default_schema: "original",
        visible_schemas: { app: ["original"], sibling: ["original"] },
        schema_visibility: { migrate_legacy: true, databases: { app: { original: false }, sibling: { original: true } } },
      },
    ];
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    vi.spyOn(store, "loadSchemas").mockResolvedValue([]);
    const migrate = vi.spyOn(store, "updateSidebarPreferencesAfterSchemaRename");
    const scope = { connectionId: "pg-rename", database: "app", catalog: "active", kind: "schema" } as const;
    store.setRelationalNavigationSelection(scope, { kind: "named", name: "original" });
    store.treeNodes = [
      {
        id: "pg-db",
        type: "database",
        label: "app",
        connectionId: "pg-rename",
        database: "app",
        catalog: "active",
        children: [
          node,
          { ...node, id: "pg-system", label: "pg_catalog", schema: "pg_catalog" },
          { ...node, id: "pg-hidden", label: "hidden", schema: "hidden" },
          { ...node, id: "pg-other-catalog", label: "other_catalog", schema: "other_catalog", catalog: "different" },
          { ...node, id: "pg-other-database", label: "other_db", schema: "other_db", database: "sibling" },
        ],
      },
    ];
    const selector = (selection: NonNullable<TreeNode["relationalNavigationSelection"]>): TreeNode => ({
      id: "pg-scope",
      type: "relational-scope",
      label: "schema",
      connectionId: scope.connectionId,
      relationalNavigationContainer: scope,
      relationalNavigationSelection: selection,
      relationalNavigationOptions: ["original", "pg_catalog", "other_catalog", "other_db"],
    });
    const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
    let controller: Record<string, any> | null;
    const root = defineComponent({
      setup: () => () =>
        h(SidebarTreeRuntimeHost, {
          ref: host,
          node,
          depth: 0,
          onOpenDialogController: (value: Record<string, any> | null) => {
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
      const named = selector({ kind: "named", name: "original" });
      const rename = host.value!.buildContextMenu(named).find((item) => item.sidebarActionId === "contextMenu.renameSchema");
      expect(rename).toBeDefined();
      expect(host.value!.buildContextMenu(selector({ kind: "named", name: "hidden" }))).toEqual([]);
      expect(host.value!.buildContextMenu({ ...named, relationalNavigationContainer: { ...scope, catalog: "different" } })).toEqual([]);
      store.connections[0].read_only = true;
      expect(host.value!.buildContextMenu(named)).toEqual([]);
      store.connections[0].read_only = false;
      const menu = host.value!.buildContextMenu(selector({ kind: "all" }));
      expect(menu[0].children?.map((item) => item.label)).toEqual(["original"]);
      menu[0].children![0].action!();
      expect(renameObjectName.value).toBe("original");
      renameObjectName.value = "renamed";
      await nextTick();

      guard.mockResolvedValueOnce(undefined);
      await controller!.confirmRenameObject();
      expect(migrate).not.toHaveBeenCalled();
      expect(showRenameObjectDialog.value).toBe(true);

      guard.mockRejectedValueOnce(new Error("rename denied"));
      await controller!.confirmRenameObject();
      expect(guard).toHaveBeenLastCalledWith(expect.objectContaining({ sql: 'ALTER SCHEMA "original" RENAME TO "renamed";' }));
      expect(migrate).not.toHaveBeenCalled();
      expect(store.relationalNavigationSelection(scope, ["original"], true)).toEqual({ kind: "named", name: "original" });
      expect(showRenameObjectDialog.value).toBe(true);

      vi.mocked(api.executeQuery).mockResolvedValueOnce({} as Awaited<ReturnType<typeof api.executeQuery>>);
      vi.mocked(api.savePostgresSchemaRenamePreferences).mockResolvedValueOnce({
        defaultSchema: "renamed",
        visibleSchemas: ["renamed"],
        schemaVisibility: { renamed: false },
        migrateLegacy: true,
      });
      guard.mockImplementationOnce(({ execute }: { execute: () => Promise<unknown> }) => execute());
      await controller!.confirmRenameObject();
      expect(api.executeQuery).toHaveBeenLastCalledWith("pg-rename", "app", 'ALTER SCHEMA "original" RENAME TO "renamed";', undefined, undefined, expect.anything());
      expect(migrate).toHaveBeenCalledExactlyOnceWith("pg-rename", "app", "original", "renamed", "active", { fingerprint: expect.any(String), revision: expect.any(Number), stamp: "stable-target" });
      expect(store.relationalNavigationSelection(scope, ["renamed"], true)).toEqual({ kind: "named", name: "renamed" });
      expect(api.savePostgresSchemaRenamePreferences).toHaveBeenLastCalledWith("pg-rename", "app", "original", "renamed", "stable-target");
      expect(store.getConfig("pg-rename")).toMatchObject({
        default_schema: "renamed",
        visible_schemas: { app: ["renamed"], sibling: ["original"] },
        schema_visibility: { migrate_legacy: true, databases: { app: { renamed: false }, sibling: { original: true } } },
      });
      expect(showRenameObjectDialog.value).toBe(false);
    } finally {
      app.unmount();
      container.remove();
      showRenameObjectDialog.value = false;
    }
  });

  it("holds the table source identity during confirmation and releases it when the user cancels", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "rename-table-c", name: "Owner", db_type: "oracle", host: "localhost", port: 1521, username: "OWNER" } as any];
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    const host = ref<any>();
    let controller: any;
    const node: TreeNode = { id: "rename-table", type: "table", label: "OLD", tableName: "OLD", connectionId: "rename-table-c", database: "OWNER", schema: "OWNER" };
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
    const identity = captureSourceIdentity({ connectionId: "rename-table-c", database: "OWNER", schema: "OWNER", objectType: "TABLE", name: "OLD" });
    try {
      app.mount(container);
      await nextTick();
      const items: ContextMenuItem[] = host.value.buildContextMenu(node);
      const rename = items.find((item) => item.label === i18n.global.t("contextMenu.renameObject"));
      expect(rename).toBeDefined();
      rename!.action!();
      renameObjectName.value = "NEW";
      await nextTick();
      guard.mockImplementationOnce(async () => {
        expect(() => assertSourceIdentity(identity)).toThrow();
        return undefined;
      });
      await controller.confirmRenameObject();
      expect(() => assertSourceIdentity(identity)).not.toThrow();
      expect(showRenameObjectDialog.value).toBe(true);
    } finally {
      app.unmount();
      container.remove();
      showRenameObjectDialog.value = false;
    }
  });

  it.each(["", "v integer", "v INOUT integer"])("renames the selected Kingbase overload using its object name (%j)", async (signature) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "rename-kingbase", name: "Kingbase", db_type: "kingbase", host: "localhost", port: 54321, username: "system" } as any];
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    const host = ref<any>();
    let controller: any;
    const node: TreeNode = { id: `rename-kingbase-${signature}`, type: "procedure", label: `run(${signature})`, objectName: "run", signature, connectionId: "rename-kingbase", database: "app", schema: "public" };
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
    vi.mocked(api.getObjectSource).mockClear();
    vi.mocked(api.buildRoutineRenameObjectSourceStatements).mockClear();
    try {
      app.mount(container);
      await nextTick();
      const items: ContextMenuItem[] = host.value.buildContextMenu(node);
      items.find((item) => item.label === i18n.global.t("contextMenu.renameObject"))!.action!();
      expect(renameObjectName.value).toBe("run");
      await controller.confirmRenameObject();
      expect(api.getObjectSource).not.toHaveBeenCalled();
      expect(api.buildRoutineRenameObjectSourceStatements).not.toHaveBeenCalled();
      renameObjectName.value = "run_new";
      await nextTick();
      await controller.confirmRenameObject();
      expect(api.getObjectSource).toHaveBeenCalledWith("rename-kingbase", "app", "public", "run", "PROCEDURE", signature);
      expect(api.buildRoutineRenameObjectSourceStatements).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "kingbase", name: "run", newName: "run_new" }));
    } finally {
      app.unmount();
      container.remove();
      showRenameObjectDialog.value = false;
    }
  });

  it("blocks a schema rename if another window opens a related tab during confirmation", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "rename-pg", name: "Postgres", db_type: "postgres", host: "localhost", port: 5432, username: "postgres" } as any];
    const queryStore = useQueryStore();
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    const node: TreeNode = { id: "rename-schema", type: "schema", label: "public", connectionId: "rename-pg", database: "app", schema: "public" };
    store.treeNodes = [{ id: "rename-pg-db", type: "database", label: "app", connectionId: "rename-pg", database: "app", children: [node] }];
    const host = ref<any>();
    let controller: any;
    const root = defineComponent({
      setup: () => () => h(SidebarTreeRuntimeHost, { ref: host, node, depth: 0, onOpenDialogController: (value: unknown) => (controller = value) }),
    });
    const container = document.createElement("div");
    const app = createApp(root).use(pinia).use(i18n);
    otherWindowsUseSchema.mockClear();
    vi.mocked(api.executeQuery).mockClear();
    try {
      app.mount(container);
      await nextTick();
      const items: ContextMenuItem[] = host.value.buildContextMenu(node);
      items.find((item) => item.label === i18n.global.t("contextMenu.renameSchema"))!.action!();
      renameObjectName.value = "renamed";
      await nextTick();
      const tab = queryStore.createTab("rename-pg", "app", "same-window", "query", "public");
      guard.mockClear();
      await controller.confirmRenameObject();
      expect(guard).not.toHaveBeenCalled();
      expect(controller.renameObjectError).toBe(i18n.global.t("contextMenu.renameSchemaCloseTabs"));
      expect(otherWindowsUseSchema).not.toHaveBeenCalled();
      await queryStore.closeTab(tab, { force: true, skipHistory: true });
      otherWindowsUseSchema.mockResolvedValueOnce(true);
      await controller.confirmRenameObject();
      expect(guard).not.toHaveBeenCalled();
      expect(controller.renameObjectError).toBe(i18n.global.t("contextMenu.renameSchemaCloseTabs"));
      otherWindowsUseSchema.mockClear();
      guard.mockImplementationOnce(async ({ execute }: { execute: () => Promise<unknown> }) => {
        expect(otherWindowsUseSchema).toHaveBeenCalledTimes(1);
        otherWindowsUseSchema.mockResolvedValueOnce(true);
        return execute();
      });

      await controller.confirmRenameObject();

      expect(otherWindowsUseSchema).toHaveBeenCalledTimes(2);
      expect(otherWindowsUseSchema).toHaveBeenLastCalledWith({ connectionId: "rename-pg", database: "app", schema: "public" });
      expect(api.executeQuery).not.toHaveBeenCalled();
      expect(controller.renameObjectError).toBe(i18n.global.t("contextMenu.renameSchemaCloseTabs"));
      expect(showRenameObjectDialog.value).toBe(true);
    } finally {
      app.unmount();
      showRenameObjectDialog.value = false;
    }
  });

  it.each(["host changed", "read-only", "schema removed", "duplicate schema", "host changed during the final window check"] as const)("rejects a stale PostgreSQL target before dispatch: %s", async (change) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    store.connections = [{ id: "stale-pg", name: "Postgres", db_type: "postgres", host: "original.test", port: 5432, username: "owner" }];
    const schema: TreeNode = { id: "stale-schema", type: "schema", label: "original", connectionId: "stale-pg", database: "app", schema: "original" };
    store.treeNodes = [{ id: "stale-pg:app", type: "database", label: "app", connectionId: "stale-pg", database: "app", children: [schema] }];
    const selector: TreeNode = {
      id: "stale-pg-scope",
      type: "relational-scope",
      label: "schema",
      connectionId: "stale-pg",
      relationalNavigationContainer: { connectionId: "stale-pg", kind: "schema", database: "app" },
      relationalNavigationOptions: ["original"],
      relationalNavigationSelection: { kind: "named", name: "original" },
    };
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
    const migrate = vi.spyOn(store, "updateSidebarPreferencesAfterSchemaRename");
    const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
    let controller: Record<string, any> | null;
    const app = createApp(
      defineComponent({
        setup: () => () => h(SidebarTreeRuntimeHost, { ref: host, node: schema, depth: 0, onOpenDialogController: (value: Record<string, any> | null) => (controller = value) }),
      }),
    )
      .use(pinia)
      .use(i18n);
    const container = document.createElement("div");
    const executeQuery = vi.mocked(api.executeQuery);
    executeQuery.mockClear();
    guard.mockClear();
    let releaseConfirmation!: () => void;
    const confirmation = new Promise<void>((resolve) => {
      releaseConfirmation = resolve;
    });
    const changeTarget = () => {
      if (change === "host changed" || change === "host changed during the final window check") store.connections[0] = { ...store.connections[0], host: "replacement.test" };
      if (change === "read-only") store.connections[0].read_only = true;
      if (change === "schema removed") store.treeNodes[0].children = [];
      if (change === "duplicate schema") store.treeNodes[0].children = [schema, { ...schema }];
    };
    try {
      app.mount(container);
      await nextTick();
      const rename = host.value!.buildContextMenu(selector)[0];
      rename.action!();
      renameObjectName.value = "renamed";
      await nextTick();

      guard.mockImplementationOnce(async ({ execute }: { execute: () => Promise<unknown> }) => {
        await confirmation;
        return execute();
      });
      const pending = controller!.confirmRenameObject();
      await vi.waitFor(() => expect(guard).toHaveBeenCalledTimes(1));
      if (change === "host changed during the final window check") {
        otherWindowsUseSchema.mockImplementationOnce(async () => {
          changeTarget();
          return false;
        });
      } else changeTarget();
      releaseConfirmation();
      await pending;

      expect(controller!.renameObjectError).toBe(i18n.global.t("contextMenu.renameSchemaTargetChanged"));
      expect(executeQuery).not.toHaveBeenCalled();
      expect(migrate).not.toHaveBeenCalled();
      showRenameObjectDialog.value = false;
      rename.action!();
      expect(showRenameObjectDialog.value).toBe(false);
    } finally {
      releaseConfirmation();
      app.unmount();
      showRenameObjectDialog.value = false;
    }
  });
});
