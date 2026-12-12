// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, type App } from "vue";
import { createPinia, getActivePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import type { SidebarDangerDialogRequest } from "@/lib/sidebar/sidebarDangerDialog";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";
import { sidebarTreeContextKey } from "@/lib/sidebar/sidebarTreeContext";
import { useConnectionStore } from "@/stores/connectionStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { useToast } from "@/composables/useToast";

const rpc = vi.hoisted(() => ({
  executeQuery: vi.fn(),
  buildDropObjectSql: vi.fn(),
  checkConnectionHealth: vi.fn(async () => undefined),
  listPlugins: vi.fn(async () => []),
  listInstalledAgents: vi.fn(async () => []),
  loadSchemaCache: vi.fn(async () => null),
  saveSchemaCache: vi.fn(async () => undefined),
  saveOpenTabsState: vi.fn(async () => undefined),
  saveHistory: vi.fn(async () => undefined),
  deleteSchemaCachePrefix: vi.fn(async () => undefined),
}));

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  ...rpc,
}));

const owner = "App.Owner";
const seqOne = 'Seq"One';
const seqTwo = "SEQ_TWO";
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
const dropSequenceSql = (schema: string, name: string) => `DROP SEQUENCE ${quote(schema)}.${quote(name)};`;

const cleanup: Array<() => void> = [];
let dialogRequest: SidebarDangerDialogRequest | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  i18n.global.locale.value = "en";
  useToast().message.value = "";
  dialogRequest = undefined;
  setActivePinia(createPinia());
  rpc.buildDropObjectSql.mockImplementation(async (input) => `DROP ${input.objectType.replaceAll("_", " ")} ${quote(input.schema)}.${quote(input.name)};`);
  rpc.executeQuery.mockResolvedValue({ columns: [], rows: [], affected_rows: 0 });
});

afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  useProductionSafetyStore().cancel();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

async function mountSidebarSequences(options: { dbType?: "oracle" | "oceanbase-oracle"; isProduction?: boolean; selectedCount?: 1 | 2 } = {}) {
  const { dbType = "oracle", isProduction = false, selectedCount = 1 } = options;
  const connection = {
    id: `sidebar-seq-${dbType}`,
    name: "Oracle",
    db_type: dbType,
    database: "ORCL",
    username: owner,
    is_production: isProduction,
  } as ConnectionConfig;
  const store = useConnectionStore();
  store.connections = [connection];
  store.connectedIds.add(connection.id);
  const ensureConnected = vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined as never);
  const refreshTree = vi.spyOn(store, "refreshObjectListTreeNode").mockResolvedValue(undefined);
  const removePinned = vi.spyOn(store, "removePinnedTreeNodes");

  const nodes: TreeNode[] = [seqOne, seqTwo].map((name) => ({
    id: `${connection.id}:ORCL:${owner}:sequence:${name}`,
    type: "sequence",
    label: name,
    objectName: name,
    connectionId: connection.id,
    database: "ORCL",
    schema: owner,
  }));
  const group: TreeNode = {
    id: `${connection.id}:ORCL:${owner}:group-sequences`,
    type: "group-sequences",
    label: "Sequences",
    connectionId: connection.id,
    database: "ORCL",
    schema: owner,
    isExpanded: true,
    children: [...nodes],
  };
  store.treeNodes = [group];
  store.selectedTreeNodeId = nodes[0]!.id;
  store.selectedTreeNodeIds = nodes.slice(0, selectedCount).map((node) => node.id);

  const component = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
  const host = document.createElement("div");
  document.body.append(host);
  const app: App = createApp({
    render: () =>
      h(SidebarTreeRuntimeHost, {
        ref: component,
        node: group,
        depth: 0,
        onOpenDangerDialog: (next: SidebarDangerDialogRequest) => {
          dialogRequest = next;
        },
      }),
  });
  app.use(getActivePinia()!);
  app.use(i18n);
  app.provide(sidebarTreeContextKey, {
    getVisibleNodes: () => [group, ...nodes],
    getVisibleNodeIndex: (id) => [group, ...nodes].findIndex((node) => node.id === id),
    isSearchProjectionActive: () => false,
  });
  app.mount(host);
  cleanup.push(() => {
    app.unmount();
    host.remove();
  });
  await nextTick();
  const runtime = component.value as unknown as {
    buildContextMenu(node: TreeNode): ContextMenuItem[];
    handleRowKeydown(node: TreeNode, event: KeyboardEvent): void;
  };
  return { connection, store, group, nodes, runtime, ensureConnected, refreshTree, removePinned };
}

describe("SidebarTreeRuntimeHost sequence single and batch drop", () => {
  it.each(["oracle", "oceanbase-oracle"] as const)("exposes single sequence drop in the sidebar menu (%s) while excluding Oracle synonyms", async (dbType) => {
    const { connection, nodes, runtime, refreshTree, removePinned } = await mountSidebarSequences({ dbType });
    const seqMenu = runtime.buildContextMenu(nodes[0]!);
    const dropItem = seqMenu.find((item) => item.label === i18n.global.t("contextMenu.dropObject"));
    expect(dropItem).toBeDefined();
    expect(dropItem?.variant).toBe("destructive");

    const synonymNode: TreeNode = {
      id: `${connection.id}:ORCL:${owner}:synonym:MY_SYN`,
      type: "synonym",
      label: "MY_SYN",
      objectName: "MY_SYN",
      connectionId: connection.id,
      database: "ORCL",
      schema: owner,
    };
    const synonymMenu = runtime.buildContextMenu(synonymNode);
    expect(synonymMenu.some((item) => item.variant === "destructive")).toBe(false);

    dropItem!.action!();
    await vi.waitFor(() => expect(dialogRequest).toBeDefined());
    await vi.waitFor(() => expect(dialogRequest!.sql).toBe(dropSequenceSql(owner, seqOne)));
    expect(dialogRequest!.title).toBe(i18n.global.t("contextMenu.confirmDropObjectTitle"));
    expect(dialogRequest!.message).toBe(i18n.global.t("contextMenu.confirmDropObjectMessage", { name: seqOne }));

    await dialogRequest!.confirm();
    expect(rpc.executeQuery).toHaveBeenCalledWith(connection.id, "ORCL", dropSequenceSql(owner, seqOne), owner, undefined, expect.objectContaining({ timeoutSecs: expect.any(Number) }));
    expect(useToast().message.value).toBe(i18n.global.t("contextMenu.dropTableChildObjectSuccess", { name: seqOne }));
    expect(removePinned).toHaveBeenCalledWith([expect.objectContaining({ id: nodes[0]!.id })]);
    expect(refreshTree).toHaveBeenCalledWith(connection.id, "ORCL", owner);
  });

  it("does not toast, unpin, or refresh when production safety guard cancels a single sidebar sequence drop", async () => {
    const { nodes, runtime, refreshTree, removePinned } = await mountSidebarSequences({ isProduction: true });
    const dropItem = runtime.buildContextMenu(nodes[0]!).find((item) => item.label === i18n.global.t("contextMenu.dropObject"))!;
    dropItem.action!();
    await vi.waitFor(() => expect(dialogRequest?.sql).toBe(dropSequenceSql(owner, seqOne)));

    const pendingConfirm = dialogRequest!.confirm();
    const production = useProductionSafetyStore();
    await vi.waitFor(() => expect(production.pending?.sql).toBe(dropSequenceSql(owner, seqOne)));
    production.cancel();
    await pendingConfirm;

    expect(rpc.executeQuery).not.toHaveBeenCalled();
    expect(useToast().message.value).toBe("");
    expect(removePinned).not.toHaveBeenCalled();
    expect(refreshTree).not.toHaveBeenCalled();
  });

  it("supports right-click batch drop for multi-selected Oracle sequence nodes", async () => {
    const { connection, group, nodes, runtime, refreshTree, removePinned } = await mountSidebarSequences({ selectedCount: 2 });
    const menu = runtime.buildContextMenu(nodes[0]!);
    const batchItem = menu.find((item) => item.label === i18n.global.t("contextMenu.batchDrop", { count: 2 }));
    expect(batchItem).toBeDefined();
    expect(batchItem?.variant).toBe("destructive");

    batchItem!.action!();
    await vi.waitFor(() => expect(dialogRequest).toBeDefined());
    await vi.waitFor(() => expect(dialogRequest!.sql).toBe(`${dropSequenceSql(owner, seqOne)}\n${dropSequenceSql(owner, seqTwo)}`));

    await dialogRequest!.confirm();
    expect(rpc.executeQuery).toHaveBeenCalledTimes(2);
    expect(rpc.executeQuery).toHaveBeenNthCalledWith(1, connection.id, "ORCL", dropSequenceSql(owner, seqOne), owner, undefined, expect.objectContaining({ timeoutSecs: expect.any(Number) }));
    expect(rpc.executeQuery).toHaveBeenNthCalledWith(2, connection.id, "ORCL", dropSequenceSql(owner, seqTwo), owner, undefined, expect.objectContaining({ timeoutSecs: expect.any(Number) }));
    expect(group.children).toHaveLength(0);
    expect(removePinned).toHaveBeenCalledTimes(2);
    expect(refreshTree).toHaveBeenCalledTimes(1);
    expect(refreshTree).toHaveBeenCalledWith(connection.id, "ORCL", owner);
    expect(useToast().message.value).toBe(i18n.global.t("contextMenu.batchDropSuccess", { count: 2 }));
  });

  it("triggers single and batch sequence drop from the Delete keyboard shortcut", async () => {
    const single = await mountSidebarSequences({ selectedCount: 1 });
    single.runtime.handleRowKeydown(single.nodes[0]!, new KeyboardEvent("keydown", { key: "Delete", cancelable: true }));
    await vi.waitFor(() => expect(dialogRequest?.sql).toBe(dropSequenceSql(owner, seqOne)));

    dialogRequest = undefined;
    const batch = await mountSidebarSequences({ selectedCount: 2 });
    batch.runtime.handleRowKeydown(batch.nodes[0]!, new KeyboardEvent("keydown", { key: "Delete", cancelable: true }));
    await vi.waitFor(() => expect(dialogRequest?.sql).toBe(`${dropSequenceSql(owner, seqOne)}\n${dropSequenceSql(owner, seqTwo)}`));
  });
});
