// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import TreeItem from "@/components/sidebar/TreeItem.vue";
import { createSidebarTreeRuntime, sidebarTreeRuntimeKey, type SidebarTreeRuntimeHost } from "@/lib/sidebar/sidebarTreeRuntime";
import type { TreeNode } from "@/types/database";

const loadedNodeIds = reactive(new Set<string>());
const sidebarTableSearchQueries = reactive<Record<string, string>>({});

const connectionStore = {
  activeConnectionId: "mysql-1",
  connectedIds: new Set(["mysql-1"]),
  connectingIds: new Set<string>(),
  connectionMultiSelectActive: false,
  connections: [],
  sidebarLayout: { groups: [], order: [] },
  getConfig: vi.fn(() => ({ id: "mysql-1", db_type: "mysql", name: "MySQL" })),
  isDefaultDatabase: () => false,
  isDefaultSchema: () => false,
  isPinnedTreeNodeReorderTarget: () => false,
  isTreeNodeChildrenLoaded: (id: string) => loadedNodeIds.has(id),
  isTreeNodePinned: () => false,
  selectedTreeNodeId: null as string | null,
  selectedTreeNodeIds: [] as string[],
  selectedTreeNodeIdsSet: new Set<string>(),
  sidebarTableSearchQueries,
  tableNameFilterForScope: () => null,
  treeNodes: [] as TreeNode[],
  treeSelectionAnchorId: null as string | null,
};

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => connectionStore }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ openDatabaseKeys: new Set<string>() }) }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      shortcuts: { openDataInNewTab: "" },
      sidebarActivation: "double",
      sidebarAllowHorizontalScroll: false,
      sidebarHiddenTablePrefixes: [],
      sidebarObjectInfoMode: "none",
      sidebarShowGroupConnectionCounts: false,
    },
  }),
}));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const mountedApps: App[] = [];

function runtimeHost(): SidebarTreeRuntimeHost {
  return {
    buildContextMenu: vi.fn(() => []),
    handleRowClick: vi.fn(),
    handleRowDoubleClick: vi.fn(),
    handleRowKeydown: vi.fn(),
    openPrimaryVisibleFilter: vi.fn(),
    openDataInNewTab: vi.fn(),
    requestPaste: vi.fn(() => false),
    toggleNode: vi.fn(),
  };
}

async function mountTreeItem(node: TreeNode, depth = 0) {
  const container = document.createElement("div");
  document.body.append(container);
  const runtime = createSidebarTreeRuntime();
  runtime.bindHost(runtimeHost());
  const app = createApp(defineComponent({ setup: () => () => h(TreeItem, { node, depth }) }));
  mountedApps.push(app);
  app.use(i18n);
  app.provide(sidebarTreeRuntimeKey, runtime);
  app.mount(container);
  await nextTick();
  return container;
}

function expanderButton(container: HTMLElement): HTMLButtonElement | null {
  const row = container.querySelector<HTMLElement>("[data-node-id]");
  const firstChild = row?.firstElementChild;
  return firstChild?.tagName === "BUTTON" ? (firstChild as HTMLButtonElement) : null;
}

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.replaceChildren();
  loadedNodeIds.clear();
  for (const key of Object.keys(sidebarTableSearchQueries)) delete sidebarTableSearchQueries[key];
});

describe("TreeItem expander visibility for empty groups and loaded empty nodes", () => {
  it("hides the expand chevron on an empty connection-group and shows it once the group has children", async () => {
    const emptyGroup: TreeNode = {
      id: "group-empty",
      label: "Empty Group",
      type: "connection-group",
      isExpanded: true,
      children: [],
    };
    const emptyContainer = await mountTreeItem(emptyGroup, 0);
    expect(expanderButton(emptyContainer)).toBeNull();

    const populatedGroup: TreeNode = {
      id: "group-full",
      label: "Prod Group",
      type: "connection-group",
      isExpanded: false,
      children: [{ id: "conn-1", label: "MySQL", type: "connection", connectionId: "conn-1", children: [] }],
    };
    const populatedContainer = await mountTreeItem(populatedGroup, 0);
    expect(expanderButton(populatedContainer)).not.toBeNull();
  });

  it("hides the expand chevron when a lazy node has finished loading with zero children, but keeps it before loading", async () => {
    const viewsGroup = reactive<TreeNode>({
      id: "mysql-1:app:__views",
      label: "tree.views",
      type: "group-views",
      connectionId: "mysql-1",
      database: "app",
      isExpanded: false,
      children: [],
    });

    const container = await mountTreeItem(viewsGroup, 2);
    // Before loading: expander must remain visible so user can expand and fetch.
    expect(expanderButton(container)).not.toBeNull();

    // After loading with 0 children: expander disappears reactively.
    loadedNodeIds.add(viewsGroup.id);
    await nextTick();
    expect(expanderButton(container)).toBeNull();

    // While refreshing (isLoading): expander slot reappears to render the spinner.
    viewsGroup.isLoading = true;
    await nextTick();
    expect(expanderButton(container)).not.toBeNull();
    viewsGroup.isLoading = false;
    await nextTick();
    expect(expanderButton(container)).toBeNull();

    // When a child search query filters a loaded group down to 0 matches, keep the expander so it can be collapsed.
    sidebarTableSearchQueries[viewsGroup.id] = "missing";
    await nextTick();
    expect(expanderButton(container)).not.toBeNull();
  });
});
