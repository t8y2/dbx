// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import TreeItem from "@/components/sidebar/TreeItem.vue";
import { createSidebarTreeRuntime, sidebarTreeRuntimeKey, type SidebarTreeRuntimeHost } from "@/lib/sidebar/sidebarTreeRuntime";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import type { SidebarConnectionIconStyle, SidebarDensity } from "@/stores/settingsStore";

const mockSettings = reactive({
  editorSettings: {
    shortcuts: { openDataInNewTab: "" },
    sidebarActivation: "double",
    sidebarAllowHorizontalScroll: false,
    sidebarHiddenTablePrefixes: [],
    sidebarObjectInfoMode: "none",
    sidebarDensity: "default" as SidebarDensity,
    sidebarConnectionIconStyle: "classic" as SidebarConnectionIconStyle,
    sidebarShowTooltips: false,
    sidebarIndent: 16,
    sidebarTableSearchLocal: true,
    sidebarShowGroupConnectionCounts: false,
  },
});

const connectionStore = {
  activeConnectionId: null as string | null,
  connectedIds: reactive(new Set<string>()),
  connectingIds: new Set<string>(),
  connectionErrors: {},
  connectionMultiSelectActive: false,
  connections: [],
  getConfig: vi.fn<(id: string) => ConnectionConfig | undefined>(() => undefined),
  getSidebarVisibleFilterSummary: () => null,
  clearConnectionError: vi.fn(),
  isDefaultDatabase: () => false,
  isDefaultSchema: () => false,
  isPinnedTreeNodeReorderTarget: () => false,
  isTreeNodeChildrenLoaded: () => false,
  isTreeNodePinned: () => false,
  selectedTreeNodeId: null as string | null,
  selectedTreeNodeIds: [] as string[],
  selectedTreeNodeIdsSet: new Set<string>(),
  sidebarTableSearchQueries: {},
  sidebarLayout: { groups: [], order: [] },
  tableNameFilterForScope: () => undefined,
  treeNodes: [],
  treeSelectionAnchorId: null as string | null,
  refreshSidebarTableSearch: vi.fn(),
};

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => connectionStore,
}));

vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({ openDatabaseKeys: new Set<string>() }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => mockSettings,
}));

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

const mountedApps: App[] = [];

afterEach(() => {
  while (mountedApps.length > 0) mountedApps.pop()?.unmount();
  document.body.innerHTML = "";
});

function createRuntimeHost(): SidebarTreeRuntimeHost {
  return {
    handleRowClick: vi.fn(),
    handleRowDoubleClick: vi.fn(),
    handleRowKeydown: vi.fn(),
    handleToggleExpand: vi.fn(),
    isSelected: () => false,
    isMultiSelected: () => false,
    isAnchor: () => false,
    usesSelectionSetHighlight: () => false,
    isSelectionLead: () => false,
    isDragging: () => false,
    dragVisualState: () => ({
      dragging: false,
      showBefore: false,
      showAfter: false,
      showInside: false,
      dropTargetNodeId: null,
    }),
    tableVGroupDropTargetNodeId: () => null,
    updateTreeDragTarget: vi.fn(),
    clearTreeDragTarget: vi.fn(),
    canDragPinnedOrder: () => false,
    startPinnedOrderDrag: vi.fn(),
    isNodeHighlighted: () => false,
    onRowContextMenu: vi.fn(),
    executeDefaultNodeAction: vi.fn(),
  };
}

function mountGroupRow(initialNode: TreeNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const state = reactive({ node: initialNode });
  const runtime = createSidebarTreeRuntime(createRuntimeHost());

  const app = createApp(
    defineComponent({
      provide: { [sidebarTreeRuntimeKey as symbol]: runtime },
      setup: () => () => h(TreeItem, { node: state.node, depth: 0 }),
    }),
  );
  app.use(i18n);
  app.mount(container);
  mountedApps.push(app);
  return { container, state };
}

describe("TreeItem connection-group icon color and preset rendering", () => {
  it("renders legacy groups with the default folder icon and without custom inline color", async () => {
    const { container } = mountGroupRow({
      id: "group-legacy",
      label: "Legacy Group",
      type: "connection-group",
      isExpanded: false,
      children: [],
    });
    await nextTick();

    const icon = container.querySelector<SVGElement>("[data-connection-group-icon]");
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("data-connection-group-icon")).toBe("folder");
    expect(icon?.getAttribute("data-connection-group-color")).toBeNull();
    expect(icon?.style.color).toBe("");
  });

  it("applies custom color and built-in icon preset and updates reactively when reset", async () => {
    const { container, state } = mountGroupRow({
      id: "group-prod",
      label: "Production",
      type: "connection-group",
      sidebarColor: "#06b6d4",
      sidebarIcon: "cloud",
      isExpanded: true,
      children: [],
    });
    await nextTick();

    const icon = container.querySelector<SVGElement>("[data-connection-group-icon]");
    expect(icon?.getAttribute("data-connection-group-icon")).toBe("cloud");
    expect(icon?.getAttribute("data-connection-group-color")).toBe("#06b6d4");
    expect(icon?.style.color).toBeTruthy();

    state.node = {
      id: "group-prod",
      label: "Production",
      type: "connection-group",
      isExpanded: true,
      children: [],
    };
    await nextTick();

    const resetIcon = container.querySelector<SVGElement>("[data-connection-group-icon]");
    expect(resetIcon?.getAttribute("data-connection-group-icon")).toBe("folder");
    expect(resetIcon?.getAttribute("data-connection-group-color")).toBeNull();
    expect(resetIcon?.style.color).toBe("");
  });

  it("falls back safely to the default folder icon when sidebarIcon is unknown", async () => {
    const { container } = mountGroupRow({
      id: "group-future",
      label: "Future",
      type: "connection-group",
      sidebarIcon: "future-unrecognized-icon",
      sidebarColor: "#a855f7",
      isExpanded: false,
      children: [],
    });
    await nextTick();

    const icon = container.querySelector<SVGElement>("[data-connection-group-icon]");
    expect(icon?.getAttribute("data-connection-group-icon")).toBe("folder");
    expect(icon?.getAttribute("data-connection-group-color")).toBe("#a855f7");
  });
});
