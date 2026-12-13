// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import type { DatabaseType, TreeNode } from "@/types/database";

const routineBackupMocks = vi.hoisted(() => ({
  openBackup: vi.fn(),
  close: vi.fn(),
  confirm: vi.fn(),
  state: { open: false, busy: false, error: "", name: "", initialName: "", sourceLabel: "", objectType: "PROCEDURE", source: undefined, target: undefined },
}));
vi.mock("@/composables/useRoutineBackup", () => ({
  useRoutineBackup: () => ({ state: routineBackupMocks.state, openBackup: routineBackupMocks.openBackup, close: routineBackupMocks.close, confirm: routineBackupMocks.confirm }),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    listPlugins: vi.fn().mockResolvedValue([]),
    executeQuery: vi.fn().mockResolvedValue({ success: true, columns: [], rows: [] }),
  };
});

import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";

const node = (type: TreeNode["type"], label: string, extra?: Partial<TreeNode>): TreeNode => ({
  id: `test-conn:db:${type}:${label}`,
  type,
  label,
  objectName: label,
  connectionId: "test-conn",
  database: "testdb",
  schema: "public",
  ...extra,
});

const mountedApps: App<Element>[] = [];
const labels = (items: ContextMenuItem[]): string[] => items.flatMap((item) => [...(item.label ? [item.label] : []), ...(item.children ? labels(item.children) : [])]);
const tr = (key: string, values?: Record<string, unknown>) => i18n.global.t(key, values ?? {});

async function mountHost(dbType: DatabaseType = "postgres") {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore();
  store.connections = [{ id: "test-conn", name: "TestDB", db_type: dbType, driver_profile: dbType, host: "localhost", port: 5432, username: "postgres", password: "password" }];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined as any);
  vi.spyOn(store, "refreshTreeNode").mockResolvedValue(undefined as any);
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
  const root = defineComponent({ setup: () => () => h(SidebarTreeRuntimeHost, { ref: host, node: node("connection", "TestDB"), depth: 0 }) });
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
  return host.value as any;
}

describe("Procedure and function sidebar context menu", () => {
  beforeEach(() => {
    routineBackupMocks.openBackup.mockClear();
  });
  afterEach(() => {
    for (const app of mountedApps.splice(0)) app.unmount();
    document.body.innerHTML = "";
  });

  it("exposes editObject and viewSource for standalone procedures", async () => {
    const host = await mountHost("postgres");
    const procNode = node("procedure", "calculate_total");
    const menu = host.buildContextMenu(procNode);
    const itemLabels = labels(menu);
    expect(itemLabels).toContain(tr("contextMenu.editObject"));
    expect(itemLabels).toContain(tr("contextMenu.viewSource"));

    const editItem = menu.find((item: ContextMenuItem) => item.sidebarActionId === "contextMenu.editObject");
    expect(editItem).toBeDefined();

    const queryStore = useQueryStore();
    const openSpy = vi.spyOn(queryStore, "openObjectSourceTabPending");
    await editItem?.action?.();
    expect(openSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        initialEditing: true,
        request: expect.objectContaining({ name: "calculate_total", objectType: "PROCEDURE" }),
      }),
    );
  });

  it("exposes editObject and viewSource for standalone functions", async () => {
    const host = await mountHost("postgres");
    const funcNode = node("function", "get_status");
    const menu = host.buildContextMenu(funcNode);
    const itemLabels = labels(menu);
    expect(itemLabels).toContain(tr("contextMenu.editObject"));
    expect(itemLabels).toContain(tr("contextMenu.viewSource"));

    const editItem = menu.find((item: ContextMenuItem) => item.sidebarActionId === "contextMenu.editObject");
    expect(editItem).toBeDefined();

    const queryStore = useQueryStore();
    const openSpy = vi.spyOn(queryStore, "openObjectSourceTabPending");
    await editItem?.action?.();
    expect(openSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        initialEditing: true,
        request: expect.objectContaining({ name: "get_status", objectType: "FUNCTION" }),
      }),
    );
  });

  it("omits editObject for package members", async () => {
    const host = await mountHost("oracle");
    const memberNode = node("procedure", "pkg_member", {
      parentType: "package",
      parentName: "my_package",
    });
    const menu = host.buildContextMenu(memberNode);
    const itemLabels = labels(menu);
    expect(itemLabels).not.toContain(tr("contextMenu.editObject"));
    expect(itemLabels).toContain(tr("contextMenu.viewSource"));
  });

  it("exposes editObject and viewSource for package nodes", async () => {
    const host = await mountHost("oracle");
    const pkgNode = node("package", "user_management");
    const menu = host.buildContextMenu(pkgNode);
    const itemLabels = labels(menu);
    expect(itemLabels).toContain(tr("contextMenu.editObject"));
    expect(itemLabels).toContain(tr("contextMenu.viewSource"));
  });

  it("offers copy and one-step backup for a MySQL procedure and stores the routine clipboard", async () => {
    const host = await mountHost("mysql");
    const procNode = node("procedure", "sync_users");
    const menu = host.buildContextMenu(procNode);
    const itemLabels = labels(menu);
    expect(itemLabels).toContain(tr("contextMenu.copyRoutine", { type: tr("objects.procedure") }));
    expect(itemLabels).toContain(tr("contextMenu.createRoutineBackup"));

    const copyItem = menu.find((item: ContextMenuItem) => item.sidebarActionId === "contextMenu.copyRoutine");
    await copyItem?.action?.();
    const store = useConnectionStore();
    expect(store.treeClipboard).toEqual({
      kind: "routine-copy",
      connectionId: "test-conn",
      database: "testdb",
      schema: "public",
      objectName: "sync_users",
      objectType: "PROCEDURE",
      signature: undefined,
    });
  });

  it("offers paste-as-backup on a database node in both object-display modes when a routine is copied", async () => {
    const host = await mountHost("mysql");
    const store = useConnectionStore();
    store.treeClipboard = { kind: "routine-copy", connectionId: "test-conn", database: "testdb", objectName: "sync_users", objectType: "PROCEDURE" };
    for (const display of ["grouped", "simple"] as const) {
      useSettingsStore().editorSettings.sidebarObjectDisplay = display;
      const menu = host.buildContextMenu(node("database", "testdb"));
      expect(labels(menu)).toContain(tr("contextMenu.pasteRoutine"));
    }
  });

  it("does not offer routine backup for non-MySQL-family connections", async () => {
    const host = await mountHost("postgres");
    const menu = host.buildContextMenu(node("procedure", "calculate_total"));
    expect(labels(menu)).not.toContain(tr("contextMenu.createRoutineBackup"));
  });

  it("pastes into the right-clicked database, not the clipboard source database", async () => {
    const host = await mountHost("mysql");
    const store = useConnectionStore();
    // Clipboard comes from source_db; paste target is a different database node.
    store.treeClipboard = { kind: "routine-copy", connectionId: "test-conn", database: "source_db", objectName: "sync_users", objectType: "PROCEDURE" };
    const pasteNode = node("database", "target_db", { database: "target_db", schema: "target_db" });

    host.requestPaste(pasteNode);

    expect(routineBackupMocks.openBackup).toHaveBeenCalledTimes(1);
    const [src, tgt] = routineBackupMocks.openBackup.mock.calls[0];
    // Source (read side) is the clipboard entry; target (write side) is the right-clicked node.
    expect(src).toMatchObject({ connectionId: "test-conn", database: "source_db", name: "sync_users", objectType: "PROCEDURE" });
    expect(tgt).toMatchObject({ connectionId: "test-conn", database: "target_db" });
  });

  it("resolves the paste target from a different connection", async () => {
    const host = await mountHost("mysql");
    const store = useConnectionStore();
    store.connections = [...store.connections, { id: "other-conn", name: "Other", db_type: "mysql", driver_profile: "mysql", host: "localhost", port: 3306, username: "root", password: "" }] as any;
    store.treeClipboard = { kind: "routine-copy", connectionId: "other-conn", database: "other_db", objectName: "remote_proc", objectType: "PROCEDURE" };
    const targetNode = node("database", "testdb", { connectionId: "test-conn", database: "testdb", schema: "testdb" });

    host.requestPaste(targetNode);

    expect(routineBackupMocks.openBackup).toHaveBeenCalledTimes(1);
    const [src, tgt] = routineBackupMocks.openBackup.mock.calls[0];
    expect(src).toMatchObject({ connectionId: "other-conn", database: "other_db", name: "remote_proc", objectType: "PROCEDURE" });
    expect(tgt).toMatchObject({ connectionId: "test-conn", database: "testdb" });
  });
});
